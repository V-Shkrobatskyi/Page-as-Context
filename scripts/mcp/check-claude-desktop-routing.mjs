// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
// Exercise the packaged router over MCP without browser registrations or grants.
import assert from 'node:assert/strict';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { toolResponse as decode } from './package-check-io.mjs';

const plugin = resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw new Error('Pass the unpacked MCPB bundle.');
/** @param {string} rel */
const from = rel => import(pathToFileURL(join(plugin, rel)).href);
const { Client } = /** @type {typeof import('../../helper/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js')} */ (
  await from('helper/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js'));
const { StdioClientTransport } = /** @type {typeof import('../../helper/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js')} */ (
  await from('helper/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js'));
const { InMemoryTransport } = /** @type {typeof import('../../helper/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js')} */ (
  await from('helper/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js'));
const { ToolListChangedNotificationSchema, ErrorCode } = /** @type {typeof import('../../helper/node_modules/@modelcontextprotocol/sdk/dist/esm/types.js')} */ (
  await from('helper/node_modules/@modelcontextprotocol/sdk/dist/esm/types.js'));
const { createDesktopServer } = /** @type {typeof import('../../integrations/claude/package/desktop-server.mjs')} */ (await from('desktop-server.mjs'));
const { toolCatalog } = /** @type {typeof import('../../helper/src/catalog.mjs')} */ (await from('helper/src/catalog.mjs'));
const catalog = toolCatalog();
const names = catalog.map(tool => tool.name);
/** @typedef {import('../../helper/src/client.mjs').BridgeRequest} BridgeRequest */

/** @param {'chrome' | 'firefox'} browser */
function fixtureRoute(browser) {
  /** @type {(BridgeRequest | { setup: string, args: Record<string, unknown> })[]} */
  const calls = [];
  /** @type {Set<() => void>} */
  const listeners = new Set();
  const model = { calls, listeners, connected: browser === 'chrome', writeAllowed: false, fail: false, closed: false, setupClosed: false };
  /** @type {import('../../helper/src/claude-desktop-server.mjs').DesktopRoute} */
  const route = {
    bridge: {
      async request(request) {
        model.calls.push(request);
        if (!model.connected || model.fail) throw new Error('not-connected');
        if (request.tool === 'list-tools') return { tools: catalog.filter(tool => model.writeAllowed || tool.annotations.readOnlyHint).map(tool => tool.name) };
        if (request.tool === 'read_page_context' || request.tool === 'read_target_context') {
          assert.ok(typeof request.arguments?.connectionId === 'string', 'Expected the original connection ID.');
          return { context: browser, connectionId: request.arguments.connectionId };
        }
        if (!model.writeAllowed) return { error: 'read-only' };
        assert.ok(typeof request.arguments?.operationId === 'string', 'Expected the original operation ID.');
        return { status: 'applied', operationId: request.arguments.operationId };
      },
      onToolsChanged(listener) { model.listeners.add(listener); return () => model.listeners.delete(listener); },
      close() { model.closed = true; },
    },
    setup: {
      tools: [{ name: 'setup_status', description: 'Fixture setup status.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true } }],
      /**
       * @param {string} name
       * @param {Record<string, unknown>} args
       */
      async call(name, args) { model.calls.push({ setup: name, args }); return { browser, status: 'pending' }; },
      async close() { model.setupClosed = true; },
    },
  };
  return { model, route };
}

const chrome = fixtureRoute('chrome'), firefox = fixtureRoute('firefox');
const models = { chrome: chrome.model, firefox: firefox.model };
const routes = { chrome: chrome.route, firefox: firefox.route };
const session = createDesktopServer({ routes, version: '1.2.4' });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: 'dual-browser-routing-check', version: '1' });
try {
  await session.server.connect(serverTransport); await client.connect(clientTransport);
  const initial = (await client.listTools()).tools;
  assert.deepEqual(initial.map(tool => tool.name), ['chrome', 'firefox'].flatMap(browser => [...names, 'setup_status'].map(name => `${browser}_${name}`)));
  /**
   * @param {string} name
   * @param {Record<string, unknown>} [args]
   */
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  const connectionId = 'same_connection_00001';
  const fillArgs = () => ({ connectionId, snapshotId: randomUUID(), elementRef: randomUUID(), operationId: randomUUID(), text: 'Fixture' });
  const chromeBeforeOffline = models.chrome.calls.length;
  const offlineWrite = await call('firefox_fill_element', fillArgs());
  assert.equal(offlineWrite.isError, true);
  assert.equal(decode(offlineWrite).status, 'outcome-unknown');
  assert.equal(models.chrome.calls.length, chromeBeforeOffline, 'An unavailable browser never falls back to the other route.');
  const { promise: notification, resolve: notifyClient } = Promise.withResolvers();
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => notifyClient(undefined));
  models.firefox.connected = true;
  for (const notify of models.firefox.listeners) notify();
  const timeout = new AbortController();
  try {
    await Promise.race([notification, delay(1000, undefined, { signal: timeout.signal }).then(() => assert.fail('Expected a tool list change notification.'))]);
  } finally { timeout.abort(); }
  assert.deepEqual((await client.listTools()).tools, initial);
  for (const browser of ['chrome', 'firefox']) {
    const denied = await call(`${browser}_fill_element`, fillArgs());
    assert.equal(denied.isError, true); assert.equal(decode(denied).error, 'read-only');
  }
  models.chrome.writeAllowed = true;
  assert.equal(decode(await call('chrome_fill_element', fillArgs())).status, 'applied');
  assert.equal(decode(await call('firefox_fill_element', fillArgs())).error, 'read-only', 'Chrome access never grants Firefox access.');
  assert.deepEqual((await client.listTools()).tools, initial);
  models.chrome.writeAllowed = false;
  assert.equal(decode(await call('chrome_fill_element', fillArgs())).error, 'read-only');
  for (const browser of ['chrome', 'firefox']) {
    const result = decode(await call(`${browser}_read_page_context`, { connectionId }));
    assert.equal(result.context, browser);
    assert.equal(result.connectionId, connectionId);
  }
  for (const browser of ['chrome', 'firefox']) assert.equal(decode(await call(`${browser}_read_target_context`, { connectionId, target: { role: 'button', name: 'Next' } })).context, browser);
  const otherCalls = models.firefox.calls.length;
  models.chrome.fail = true;
  assert.equal(decode(await call('chrome_read_page_context', { connectionId })).error, 'not-connected');
  const operationId = randomUUID(), before = models.chrome.calls.length;
  const write = decode(await call('chrome_fill_element', { connectionId, snapshotId: randomUUID(), elementRef: randomUUID(), operationId, text: 'Fixture' }));
  assert.equal(write.status, 'outcome-unknown'); assert.equal(write.operationId, operationId);
  assert.equal(models.chrome.calls.length, before + 1, 'Never replay an uncertain write.');
  assert.equal(models.firefox.calls.length, otherCalls, 'No read or write fallback to the other browser.');
  assert.deepEqual((await client.listTools()).tools, initial);
  await assert.rejects(call('read_page_context', { connectionId }), { code: ErrorCode.InvalidParams });
  await assert.rejects(call('firefox_read_page_context', { connectionId, browser: 'chrome' }), { code: ErrorCode.InvalidParams });
  const pending = await call('firefox_setup_status');
  assert.equal(pending.isError, undefined, 'Pending setup is not a failed write.');
  assert.equal(decode(pending).browser, 'firefox');
} finally {
  try { await session.close(); } finally { await client.close(); }
}
for (const model of Object.values(models)) {
  assert.equal(model.listeners.size, 0); assert.equal(model.closed, true); assert.equal(model.setupClosed, true);
}
// Existing Claude Code routes remain unprefixed and browser-specific.
const root = await mkdtemp('/private/tmp/pac-claude-code-regression-');
try {
  const code = new Client({ name: 'claude-code-entry-check', version: '1' });
  try {
    await code.connect(new StdioClientTransport({ command: join(plugin, 'runtime/node'),
      args: [join(plugin, 'server.mjs'), 'chrome', '--client', 'code', '--directory', root, '--manifest-home', join(root, 'home')], stderr: 'pipe' }));
    const tools = (await code.listTools()).tools;
    assert.equal(tools.length, names.length + 5); assert.ok(tools.some(tool => tool.name === 'setup_status'));
    assert.ok(tools.some(tool => tool.name === 'write_elements'), 'Claude Code must advertise writes before setup.');
    assert.ok(tools.every(tool => !tool.name.startsWith('chrome_') && !tool.name.startsWith('firefox_')));
  } finally { await code.close(); }
} finally { await rm(root, { recursive: true, force: true }); }
console.log(JSON.stringify({ passed: true, concurrentBrowserRoutes: true, perBrowserWriteGating: true,
  stableCatalogBeforeSetupAndAcrossGrants: true,
  noCrossBrowserFallbackOrReplay: true, identicalConnectionIdsIsolated: true, toolListChangeNotification: true,
  pendingSetupNotError: true, invalidRoutesAndArgumentsRejected: true, bothRoutesClosed: true, claudeCodeUnchanged: true }));
