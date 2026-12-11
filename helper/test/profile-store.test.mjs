// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { profileStore } from '../src/profile-store.mjs';
import { privateDirectory, createPrivateJson, isRecord, secret } from '../src/security.mjs';
import { packageClient } from '../src/package-client.mjs';

/** @param {import('node:test').TestContext} t */
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'pac-profiles-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'profiles'), store = profileStore('chrome', directory);
  return { root, directory, store };
}
test('keeps all approved profiles across restarts, isolated by browser and client', async t => {
  const f = await fixture(t);
  for (const client of ['chatgpt', 'claude', 'claude-code']) {
    const directory = join(f.root, client, 'profiles');
    for (const browser of ['chrome', 'firefox']) {
      const store = profileStore(browser, directory), a = await store.stage(randomUUID());
      assert.deepEqual((await store.read()).credentials, []);
      await store.activate(a, null);
      const previous = await store.read(), b = await store.stage(randomUUID());
      assert.deepEqual((await profileStore(browser, directory).read()).credentials, [a]);
      await store.activate(b, previous.revision);
      assert.deepEqual((await profileStore(browser, directory).read()).credentials, [a, b]);
      assert.equal((await lstat(join(directory, browser, 'active.json'))).mode & 0o777, 0o600);
    }
  }
});
test('legacy fallback is read-only and retained when another profile is approved', async t => {
  const { directory, store } = await fixture(t); await privateDirectory(directory);
  const legacy = { protocol: 1, browser: 'chrome', instanceId: randomUUID(), credentialId: randomUUID(), secret: secret() };
  await createPrivateJson(join(directory, 'chrome.json'), legacy);
  const previous = await store.read(); assert.deepEqual(previous.credentials, [legacy]);
  const candidate = await store.stage(randomUUID()); await store.activate(candidate, previous.revision);
  assert.deepEqual((await store.read()).credentials, [legacy, candidate]);
  await writeFile(join(directory, 'chrome/active.json'), '{}');
  await assert.rejects(store.read(), /invalid-profile/u);
});
test('version 1 index migration ignores historical and pending credentials', async t => {
  const { directory, store } = await fixture(t);
  const active = await store.stage(randomUUID());
  await store.stage(randomUUID()); // A historical credential is on disk without an index entry.
  const path = join(directory, 'chrome/active.json');
  const revision = randomUUID();
  await createPrivateJson(path, { version: 1, revision, instanceId: active.instanceId, credentialId: active.credentialId });
  const next = await store.stage(randomUUID());
  assert.deepEqual(await store.read(), { revision, credentials: [active] });
  await store.activate(next, revision);
  assert.deepEqual((await store.read()).credentials, [active, next]);
});
test('stale revision and aborted activation preserve selection; pending credentials can be removed', async t => {
  const { store } = await fixture(t), a = await store.stage(randomUUID()), b = await store.stage(randomUUID());
  await store.activate(a, null); const active = await store.read();
  await assert.rejects(store.activate(b, null), /profile-changed/u);
  const abort = new AbortController(); abort.abort();
  await assert.rejects(store.activate(b, active.revision, abort.signal));
  assert.deepEqual(await store.read(), active); await store.discard(b); await store.discard(a);
  assert.deepEqual(await store.read(), active);
});
test('rejects symlink directories and files without falling back to another identity', async t => {
  const f = await fixture(t); await privateDirectory(f.directory);
  const foreign = await privateDirectory(join(f.root, 'foreign'));
  await symlink(foreign, join(f.directory, 'chrome'));
  await assert.rejects(f.store.read(), /unsafe-directory/u);
  const other = join(f.root, 'other'); await privateDirectory(other);
  await symlink(join(f.root, 'missing'), join(other, 'chrome.json'));
  await assert.rejects(profileStore('chrome', other).read());
});
test('live package client discovers both profiles and pins each operation to its original credential', async t => {
  const { directory, store } = await fixture(t), a = await store.stage(randomUUID()); await store.activate(a, null);
  const tab = { tabRef: randomUUID(), windowRef: randomUUID(), connectionId: randomUUID(), activeInWindow: true, lastFocusedTab: true };
  /** @type {[string, import('../src/client.mjs').BridgeRequest['tool'], import('../src/client.mjs').BridgeRequest['arguments']][]} */
  const calls = [];
  /** @type {{ closed: boolean }[]} */
  const bridges = [];
  const offline = new Set(), revoked = new Set(), malformed = new Set();
  const writeStarted = Promise.withResolvers(), pendingWrite = Promise.withResolvers();
  /** @type {NonNullable<Parameters<typeof packageClient>[3]>} */
  const options = {
    configuration: async () => ({ protocol: 1, directory, socket: join(directory, 'broker.sock'), installationId: randomUUID(), hostSecret: secret(), callers: [] }),
    managedClient(_config, credential) {
      const bridge = {
        closed: false,
        onToolsChanged: () => () => {},
        /** @param {import('../src/client.mjs').BridgeRequest} request */
        async request(request) {
          calls.push([credential.instanceId, request.tool, request.arguments]);
          if (offline.has(credential.instanceId)) throw new Error('not-connected');
          if (request.tool === 'list_shared_tabs' || request.tool === 'resolve_shared_tab') {
            if (request.tool === 'resolve_shared_tab') assert.deepEqual(request.arguments, { tabRef: tab.tabRef });
            const tabs = revoked.has(credential.instanceId) ? [] : [{ ...tab, mode: credential.instanceId === a.instanceId ? 'read-write' : 'read-only' }];
            if (malformed.has(credential.instanceId)) return { tabs: [{ ...tab, connectionId: null }] };
            return { tabs };
          }
          assert.equal(request.arguments?.connectionId, tab.connectionId);
          if (revoked.has(credential.instanceId)) return { error: 'not-connected' };
          if (request.tool === 'fill_element') {
            writeStarted.resolve(undefined);
            return pendingWrite.promise;
          }
          return { connectionId: tab.connectionId, context: credential.instanceId };
        },
        close() { this.closed = true; },
      };
      bridges.push(bridge); return bridge;
    },
  };
  const client = packageClient('chrome', '/unused', directory, options);
  t.after(() => client.close());
  let notifications = 0; client.onToolsChanged(() => notifications++);
  const list = () => client.request({ tool: 'list_shared_tabs' });
  const listTabs = async () => {
    const result = await list();
    assert.ok(isRecord(result) && Array.isArray(result.tabs));
    return result.tabs.map((/** @type {unknown} */ returned) => {
      assert.ok(isRecord(returned));
      const { connectionId, tabRef, windowRef, instanceId, mode } = returned;
      assert.ok(typeof connectionId === 'string' && typeof tabRef === 'string' && typeof windowRef === 'string');
      assert.ok(typeof instanceId === 'string' && (mode === 'read-only' || mode === 'read-write'));
      return { ...returned, connectionId, tabRef, windowRef, instanceId, mode };
    });
  };
  /** @param {Record<string, unknown>} args */
  const resolve = args => client.request({ tool: 'resolve_shared_tab', arguments: args });
  const [firstTab] = await listTabs();
  assert.ok(firstTab);
  const operationId = randomUUID();
  const write = client.request({ tool: 'fill_element', arguments: { connectionId: firstTab.connectionId, operationId } });
  const rejected = assert.rejects(write, /capture-timeout/u);
  await writeStarted.promise;
  const previous = await store.read(), b = await store.stage(randomUUID());
  assert.deepEqual(await listTabs(), [firstTab]);
  await store.activate(b, previous.revision);
  const [sameTab, secondTab] = await listTabs();
  assert.ok(sameTab && secondTab);
  assert.deepEqual(sameTab, firstTab);
  assert.deepEqual([sameTab.instanceId, secondTab.instanceId], [a.instanceId, b.instanceId]);
  assert.deepEqual([sameTab.mode, secondTab.mode], ['read-write', 'read-only']);
  for (const field of /** @type {const} */ (['tabRef', 'windowRef', 'connectionId'])) assert.notEqual(firstTab[field], secondTab[field]);
  const [firstBridge] = bridges;
  assert.ok(firstBridge);
  assert.equal(firstBridge.closed, false); assert.equal(notifications, 2);
  assert.deepEqual(await resolve({ selector: 'only' }), { error: 'ambiguous-tab', tabs: [firstTab, secondTab] });
  assert.deepEqual(await resolve({ selector: 'last-focused' }), { error: 'ambiguous-tab', tabs: [firstTab, secondTab] });
  assert.deepEqual(await resolve({ selector: 'active-per-window' }), { tabs: [firstTab, secondTab] });
  assert.deepEqual(await resolve({ tabRef: secondTab.tabRef }), { tabs: [secondTab] });
  malformed.add(a.instanceId);
  assert.deepEqual(await list(), { tabs: [secondTab], partial: true, unavailableProfiles: [a.instanceId] });
  malformed.delete(a.instanceId);

  /** @param {string} connectionId */
  const read = (connectionId, bridge = client) => bridge.request({ tool: 'read_page_context', arguments: { connectionId } });
  const restarted = packageClient('chrome', '/unused', directory, options);
  t.after(() => restarted.close());
  assert.deepEqual(await read(secondTab.connectionId, restarted), { connectionId: secondTab.connectionId, context: b.instanceId });
  pendingWrite.reject(new Error('capture-timeout'));
  await rejected;
  assert.deepEqual(calls.filter(([, tool]) => tool === 'fill_element'), [[a.instanceId, 'fill_element', { connectionId: tab.connectionId, operationId }]]);

  offline.add(a.instanceId);
  assert.deepEqual(await list(), { tabs: [secondTab], partial: true, unavailableProfiles: [a.instanceId] });
  await assert.rejects(read(firstTab.connectionId), /not-connected/u);
  offline.delete(a.instanceId);
  revoked.add(b.instanceId);
  assert.deepEqual(await listTabs(), [firstTab]);
  assert.deepEqual(await read(secondTab.connectionId), { error: 'not-connected' });

  const renewed = await store.stage(a.instanceId);
  await store.activate(renewed, (await store.read()).revision);
  const result = await client.request({ tool: 'fill_element', arguments: { connectionId: firstTab.connectionId, operationId } });
  assert.ok(isRecord(result));
  assert.equal(result.status, 'rejected');
  assert.equal(calls.filter(([, tool]) => tool === 'fill_element').length, 1);
  assert.equal(firstBridge.closed, true);
  assert.deepEqual((await store.read()).credentials, [b, renewed]);
});
