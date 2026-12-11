// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import { checkMultiProfile, syntheticSharedTab } from './check-multi-profile.mjs';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { toolCatalog } from '../../helper/src/catalog.mjs';
import { isFileError, isRecord } from '../../helper/src/security.mjs';
import { approveFixturePairing, callObject, fixtureNativeHello, fixturePairingCode, readObject, waitBroker } from './package-check-io.mjs';

/** @typedef {import('../../helper/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js').Client} McpClient */

/**
 * @param {string} root
 * @param {string} path
 */
const from = (root, path) => import(pathToFileURL(join(root, path)).href);

/** @param {string} path */
const readOptionalDirectory = path => readdir(path).catch(error => { if (isFileError(error, 'ENOENT')) return []; throw error; });

const source = resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw new Error('Pass the built marketplace folder. Run this check with its bundled runtime/node.');
const clientKind = process.argv[3] ?? 'chatgpt', browser = process.argv[4] ?? 'chrome';
assert.ok(['chatgpt', 'claude-code', 'antigravity', 'github-copilot-app'].includes(clientKind)); assert.ok(['chrome', 'firefox'].includes(browser));
const extensionId = browser === 'chrome' ? 'a'.repeat(32) : 'page-as-context@synthetic.test';
const originalPlugin = join(source, 'plugins/page-as-context');
const { verifyPackage, stagePackage } = /** @type {typeof import('../../helper/src/desktop-package.mjs')} */ (
  await from(originalPlugin, 'helper/src/desktop-package.mjs'));
const release = await verifyPackage(source);
assert.ok(Object.keys(release.files).every(path => !/(?:^|\/)(?:setup-service\.mjs|legacy-runtime-hashes\.json|[^/]+\.swift)$|\.app\//u.test(path)), 'Plugin inventory must not contain the removed desktop setup application.');
assert.equal(process.version, 'v24.10.0');
assert.ok(process.execPath.endsWith('/runtime/node'), 'Use the bundled runtime, not a global Node.');
const root = await mkdtemp(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'pac-installed-'));
/** @type {Awaited<ReturnType<typeof waitBroker>> | undefined} */
let broker;
/** @type {McpClient | undefined} */
let client, second;
/** @type {import('node:net').Socket | undefined} */
let native;
try {
  const { target } = await stagePackage(source, join(root, 'private installation'));
  const plugin = join(target, 'plugins/page-as-context');
  /** @param {string} value */
  const expand = value => value.replaceAll('${PLUGIN_ROOT}', plugin);
  /** @type {{ command: string, args: string[], cwd: string } | undefined} */
  let selectedEntry;
  if (clientKind === 'antigravity') {
    const manifest = await readObject(join(plugin, 'plugin.json'));
    assert.equal(manifest.$schema, 'https://antigravity.google/schemas/v1/plugin.json');
    assert.equal(manifest.version, release.version);
    assert.equal(manifest.displayName, 'Page as Context');
    const { mcpServers } = await readObject(join(plugin, 'mcp_config.json'));
    assert.ok(isRecord(mcpServers));
    assert.deepEqual(Object.keys(mcpServers).sort(), ['browser-chrome', 'browser-firefox']);
    for (const browserName of ['chrome', 'firefox']) {
      /** @type {unknown} */
      const entry = mcpServers[`browser-${browserName}`];
      const launcher = '${PLUGIN_ROOT}/server.mjs';
      assert.deepEqual(entry, { command: './runtime/node', args: [launcher, browserName], cwd: '${PLUGIN_ROOT}' });
      if (browserName === browser) selectedEntry = entry;
      // Emulate the documented path expansion without assuming a global Node.
      const rejected = spawnSync(join(expand(entry.cwd), entry.command), [expand(launcher), 'invalid-browser'], { cwd: expand(entry.cwd), env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 5000 });
      if (rejected.error) throw rejected.error;
      assert.equal(rejected.status, 1);
      assert.match(rejected.stderr, /Select exactly chrome or firefox/);
    }
    assert.equal((await readFile(join(plugin, 'skills/browser-setup/SKILL.md'), 'utf8')).includes('Never approve pairing'), true);
  }
  if (clientKind === 'claude-code') {
    const pluginManifest = await readObject(join(plugin, '.claude-plugin/plugin.json'));
    const desktopManifest = await readObject(join(plugin, 'manifest.json'));
    const { mcpServers } = await readObject(join(plugin, '.mcp.json'));
    assert.ok(isRecord(mcpServers));
    assert.equal(pluginManifest.version, desktopManifest.version); assert.equal(pluginManifest.version, release.version);
    for (const browserName of ['chrome', 'firefox']) {
      /** @type {unknown} */
      const entry = mcpServers[`browser-${browserName}`];
      assert.ok(isRecord(entry) && Array.isArray(entry.args));
      assert.deepEqual(entry.args.slice(-2), ['--client', 'code']);
    }
  }
  // Every runtime import below comes from the installed copy, never helper/node_modules.
  const { Client } = /** @type {typeof import('../../helper/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js')} */ (
    await from(plugin, 'helper/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js'));
  const { StdioClientTransport } = /** @type {typeof import('../../helper/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js')} */ (
    await from(plugin, 'helper/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js'));
  const { uninstall } = await from(plugin, 'helper/src/install.mjs');
  const { createPrivateJson, privateDirectory, configuration, PROTOCOL, privateJson } = /** @type {typeof import('../../helper/src/security.mjs')} */ (
    await from(plugin, 'helper/src/security.mjs'));
  const { brokerReady } = /** @type {typeof import('../../helper/src/startup.mjs')} */ (await from(plugin, 'helper/src/startup.mjs'));
  const { connectSocket } = /** @type {typeof import('../../helper/src/broker.mjs')} */ (await from(plugin, 'helper/src/broker.mjs'));
  const { readFrames, writeFrame, resultChunks } = /** @type {typeof import('../../helper/src/framing.mjs')} */ (await from(plugin, 'helper/src/framing.mjs'));
  const { disconnectClient } = await from(plugin, 'helper/src/admin-client.mjs');
  const state = join(root, 'browser state'), instanceId = randomUUID();
  const foreignProfiles = [];
  const connect = async () => {
    const value = new Client({ name: 'installed-package-check', version: '1' });
    let command = join(plugin, 'runtime/node'), args = [join(plugin, 'server.mjs'), browser, ...(clientKind === 'claude-code' ? ['--client', 'code'] : [])], cwd = tmpdir();
    if (clientKind === 'antigravity') {
      assert.ok(selectedEntry, 'Expected the selected Antigravity server configuration.');
      cwd = expand(selectedEntry.cwd); command = resolve(cwd, selectedEntry.command); args = selectedEntry.args.map(expand);
    }
    await value.connect(new StdioClientTransport({ command, args: [...args, '--directory', state, '--manifest-home', join(root, 'isolated browser home')], cwd, env: { PATH: '/usr/bin:/bin' }, stderr: 'pipe' }));
    return value;
  };
  client = await connect();
  assert.equal(client.getServerVersion()?.version, release.version);
  const initialTools = (await client.listTools()).tools;
  assert.equal(initialTools.length, toolCatalog().length + 5);
  assert.ok(initialTools.some(tool => tool.name === 'write_elements'), 'Writes must be discoverable before browser setup.');
  const call = callObject.bind(null, client);
  const setupStatus = await call('setup_status', {});
  assert.equal(setupStatus.nativeInstalled, false);
  assert.equal((await client.callTool({ name: 'read_page_context', arguments: { connectionId: 'synthetic_connection_001' } })).isError, true);
  assert.deepEqual(await readOptionalDirectory(state), []);
  const plan = await call('prepare_browser_setup', { instanceId, extensionId });
  assert.ok(typeof plan.requestId === 'string');
  assert.equal(plan.confirmationRequired, true);
  assert.deepEqual(await readOptionalDirectory(state), []);
  assert.equal((await call('confirm_browser_setup', { requestId: plan.requestId, confirmed: false })).error, 'setup-confirmation-required');
  if (['antigravity', 'github-copilot-app'].includes(clientKind)) {
    for (const other of ['chatgpt', 'claude', 'claude-code']) {
      const directory = await privateDirectory(join(state, other, 'profiles'));
      const path = join(directory, 'unrelated-profile.json');
      await createPrivateJson(path, { fixture: other, unchanged: true });
      foreignProfiles.push({ path, bytes: await readFile(path) });
    }
  }
  const started = await call('confirm_browser_setup', { requestId: plan.requestId, confirmed: true });
  assert.equal(started.error, undefined);
  const pendingDirectory = join(state, `${clientKind}/profiles/${browser}/instances/${instanceId}`);
  const [pendingFile] = await readdir(pendingDirectory);
  assert.ok(pendingFile, 'Expected a staged profile credential.');
  const credential = /** @type {unknown} */ (await privateJson(join(pendingDirectory, pendingFile)));
  assert.ok(isRecord(credential) && credential.instanceId === instanceId && credential.browser === browser);
  await client.listTools();
  const config = await configuration(state); broker = await waitBroker(config, brokerReady);
  const socket = native = await connectSocket(config.socket);
  let granted = true, pairingApproved = false;
  const { promise: nativeReady, resolve: ready, reject } = Promise.withResolvers();
  socket.once('close', () => reject(new Error('Synthetic browser disconnected before registration.')));
  const stop = readFrames(socket, (/** @type {unknown} */ message) => {
    assert.ok(isRecord(message));
    if (message.type === 'ready') return ready(undefined);
    if (message.type === 'client-disconnected') { granted = false; return; }
    if (message.type !== 'request') return;
    const { id, request } = message;
    assert.ok(typeof id === 'string' && isRecord(request));
    let result;
    if (request.tool === 'pair') result = pairingApproved ? { status: 'approved' } : { status: 'pending', code: fixturePairingCode };
    else if (request.tool === 'list-tools') result = { tools: ['get_connection_status', 'read_page_context', 'read_target_context', 'write_elements'] };
    else if (!granted) result = { error: 'request-rejected' };
    else if (request.tool === 'list_shared_tabs') result = { tabs: [syntheticSharedTab()] };
    else if (request.tool === 'read_target_context') result = { target: { outcome: 'found' }, context: 'Synthetic targeted context' };
    else if (request.tool === 'read_page_context') result = { connectionId: 'synthetic_connection_001', context: 'Synthetic installed-package context', warnings: [], partial: false };
    else result = { status: 'rejected', error: 'approval-denied' };
    for (const chunk of resultChunks(id, result)) writeFrame(socket, chunk);
  }, error => { reject(error); socket.destroy(); });
  writeFrame(socket, fixtureNativeHello(config, browser, extensionId, instanceId));
  await approveFixturePairing(call, plan.requestId, nativeReady, () => { pairingApproved = true; });
  // Simulate a separate user tab grant after the pairing transport has closed.
  await client.listTools(); granted = true;
  const installedCatalog = /** @type {typeof import('../../helper/src/catalog.mjs')} */ (await from(plugin, 'helper/src/catalog.mjs'));
  const packageTools = installedCatalog.toolCatalog();
  const hasBatch = packageTools.some(tool => tool.name === 'write_elements');
  assert.ok(packageTools.some(tool => tool.name === 'read_target_context'));
  const { tabs } = await call('list_shared_tabs', {});
  assert.ok(Array.isArray(tabs));
  const firstTab = /** @type {unknown} */ (tabs[0]);
  assert.ok(isRecord(firstTab) && typeof firstTab.connectionId === 'string');
  const { connectionId } = firstTab;
  const { target: returnedTarget } = await call('read_target_context', { connectionId, target: { role: 'button', name: 'Next' }, group: { role: 'form', name: 'Profile' }, context: 'group' });
  assert.ok(isRecord(returnedTarget));
  assert.equal(returnedTarget.outcome, 'found');
  if (hasBatch) {
    assert.ok((await client.listTools()).tools.some(tool => tool.name === 'write_elements'), 'The packaged server must advertise the grouped write tool.');
    const denied = await call('write_elements', {
      connectionId, snapshotId: randomUUID(), operationId: randomUUID(),
      actions: [{ action: 'fill', elementRef: randomUUID(), text: 'Synthetic package check' }],
    });
    assert.equal(denied.error, 'approval-denied');
  }
  /** @param {McpClient} value */
  const read = value => value.callTool({ name: 'read_page_context', arguments: { connectionId } });
  assert.equal((await call('read_page_context', { connectionId })).context, 'Synthetic installed-package context');
  second = await connect(); await second.listTools();
  await client.close(); client = undefined;
  const callFromSecond = callObject.bind(null, second);
  assert.equal((await callFromSecond('read_page_context', { connectionId })).context, 'Synthetic installed-package context');
  const rejected = await callFromSecond('click_element', { connectionId, snapshotId: randomUUID(), elementRef: randomUUID(), operationId: randomUUID() });
  assert.equal(rejected.error, 'approval-denied');
  await disconnectClient(config, credential);
  const revoked = await read(second);
  assert.equal(revoked.isError, true);
  granted = true;
  const { profileStore } = await from(plugin, 'helper/src/profile-store.mjs');
  await checkMultiProfile({ call: callFromSecond, config, browser, extensionId, profiles: profileStore(browser, join(state, `${clientKind}/profiles`)), connectSocket, readFrames, writeFrame, resultChunks, protocol: PROTOCOL });
  await second.close(); second = undefined; stop(); socket.destroy(); native = undefined;
  // Stop only this authenticated synthetic broker before uninstalling this isolated fixture.
  process.kill((await brokerReady(config)).pid, 'SIGTERM');
  broker = undefined;
  await new Promise(resolve => setTimeout(resolve, 100));
  await uninstall(state);
  for (const { path, bytes } of foreignProfiles) assert.deepEqual(await readFile(path), bytes, 'Other client profiles must remain byte-for-byte unchanged.');
  assert.ok((await readdir(state)).includes(clientKind), 'Credentials remain until explicit cleanup.');
  console.log(JSON.stringify({ passed: true, client: clientKind, browser, version: release.version, packageFiles: Object.keys(release.files).length,
    installedCopy: true, globalNodeRequired: false, setupAppRequired: false, tools: packageTools.length + 5, setupStatusWithoutInstallation: true,
    groupedWriteDiscovery: hasBatch, groupedWriteDenied: hasBatch,
    explicitSetupConfirmation: true, cleanInstallViaMcp: true, syntheticPairingCodeAndApproval: true, unconfiguredReadRejected: true, syntheticRead: true,
    sharedSessionPreserved: true, multiProfileAndCancellation: true, syntheticWriteDenied: true, scopedDisconnect: true, isolatedUninstall: true,
    limitation: 'SDK and synthetic native endpoint only; actual AI-client/plugin browser approval acceptance is separate.' }, null, 2));
} finally {
  await client?.close().catch(() => {}); await second?.close().catch(() => {}); native?.destroy();
  if (broker) { try { process.kill(broker.pid, 'SIGTERM'); } catch { /* The broker may already be stopped. */ } }
  await rm(root, { recursive: true, force: true });
}
