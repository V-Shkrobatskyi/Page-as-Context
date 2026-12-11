// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdtemp, chmod, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { encode, readFrames, resultChunks, createAssembly, MAX_FRAME, writeFrame } from '../src/framing.mjs';
import { startBroker, connectSocket } from '../src/broker.mjs';
import { bridgeClient } from '../src/client.mjs';
import { nativeHost } from '../src/native.mjs';
import { secret, PROTOCOL, privateJson, createPrivateJson, isRecord } from '../src/security.mjs';
import { install, uninstall } from '../src/install.mjs';
import { brokerReady } from '../src/startup.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { toolCatalog } from '../src/catalog.mjs';
import { browserSetup } from '../src/browser-setup.mjs';
import { packageClient } from '../src/package-client.mjs';
import { profileStore } from '../src/profile-store.mjs';
import { checkMultiProfile, syntheticSharedTab } from '../../scripts/mcp/check-multi-profile.mjs';

const caller = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/';
const instanceId = 'synthetic_instance_001';
const credentialId = 'synthetic_credential_001';
const credentialSecret = secret();
/**
 * @param {import('node:test').TestContext} t
 * @param {Parameters<typeof startBroker>[1]} [options]
 * @param {string[]} [callers]
 */
async function fixture(t, options, callers = [caller]) {
  const directory = await mkdtemp(join(tmpdir(), 'pac-mcp-')); await chmod(directory, 0o700);
  const config = { protocol: PROTOCOL, directory, socket: join(directory, 'broker.sock'), installationId: secret(), hostSecret: secret(), callers };
  await createPrivateJson(join(directory, 'config.json'), config);
  const broker = await startBroker(config, options);
  t.after(async () => { await broker.close(); await rm(directory, { recursive: true, force: true }); });
  return config;
}
/** @typedef {{ id: string, credentialId: unknown, credentialSecret: unknown, request: { tool: unknown, arguments: Record<string, unknown> } }} NativeRequest */
/**
 * @param {import('node:test').TestContext} t
 * @param {import('../src/security.mjs').NativeConfiguration} config
 * @param {string} [instance]
 * @param {{ browser?: string, nativeCaller?: string, answer?: false | ((request: NativeRequest, socket: import('node:net').Socket) => void) }} [options]
 */
async function endpoint(t, config, instance = instanceId, { browser = 'chrome', nativeCaller = caller, answer } = {}) {
  const socket = await connectSocket(config.socket);
  const { promise: ready, resolve, reject } = Promise.withResolvers();
  const stop = readFrames(socket, message => {
    assert.ok(isRecord(message));
    if (message.type === 'ready') return resolve(undefined);
    if (message.type !== 'request') return;
    if (answer === false) return;
    const { id, credentialId: clientId, credentialSecret: clientSecret, request } = message;
    assert.ok(typeof id === 'string' && isRecord(request) && isRecord(request.arguments));
    if (answer) return answer({ id, credentialId: clientId, credentialSecret: clientSecret,
      request: { ...request, tool: request.tool, arguments: request.arguments } }, socket);
    const allowed = clientId === credentialId && clientSecret === credentialSecret;
    const result = allowed ? { ok: true, nonce: request.arguments.nonce, instanceId: instance, browser } : { ok: false };
    for (const chunk of resultChunks(id, result)) writeFrame(socket, chunk);
  }, error => { reject(error); socket.destroy(); });
  t.after(() => { stop(); socket.destroy(); });
  writeFrame(socket, { type: 'hello', protocol: PROTOCOL, role: 'native', instanceId: instance, browser, caller: nativeCaller, secret: config.hostSecret });
  await ready; return socket;
}
const credential = (instance = instanceId) => ({ protocol: PROTOCOL, instanceId: instance, browser: 'chrome', credentialId, secret: credentialSecret });

/** @param {unknown} result */
function jsonToolResult(result) {
  assert.ok(isRecord(result) && Array.isArray(result.content) && result.content.length === 1);
  const item = /** @type {unknown} */ (result.content[0]);
  assert.ok(isRecord(item) && item.type === 'text' && typeof item.text === 'string');
  const json = /** @type {unknown} */ (JSON.parse(item.text));
  assert.ok(isRecord(json));
  return json;
}

test('framing handles fragmented UTF-8 and coalesced messages', () => {
  const stream = new PassThrough();
  /** @type {unknown[]} */
  const values = [];
  const stop = readFrames(stream, value => values.push(value), () => assert.fail('frame error'));
  const payload = Buffer.concat([encode({ text: 'Hello 🌍' }), encode({ ok: true })]);
  for (const byte of payload) stream.write(Buffer.from([byte]));
  assert.deepEqual(values, [{ text: 'Hello 🌍' }, { ok: true }]); stop();
});
test('framing rejects oversized headers before buffering body and truncated input', () => {
  for (const bytes of [encode({ text: 'x' }).subarray(0, 6), Buffer.from([0xff, 0xff, 0xff, 0x7f])]) {
    const stream = new PassThrough(); let failed = false;
    readFrames(stream, () => assert.fail(), () => { failed = true; });
    stream.end(bytes); stream.emit('end'); assert.equal(failed, true);
  }
  assert.throws(() => encode({ text: 'x'.repeat(MAX_FRAME) }), /frame-limit/u);
});
test('chunk assembly preserves multi-byte values and rejects ordering and size attacks', () => {
  const value = { text: 'é'.repeat(180000) }; const chunks = resultChunks('a', value); const assemble = createAssembly();
  let result; for (const chunk of chunks) result = assemble(chunk);
  assert.deepEqual(result, value);
  assert.throws(() => createAssembly()(chunks[1]), /invalid-chunk/u);
  assert.throws(() => createAssembly()({ index: 0, total: 10000, data: '' }), /invalid-chunk/u);
  assert.throws(() => createAssembly()(null), /invalid-chunk/u);
  assert.throws(() => resultChunks('a', { text: 'x'.repeat(4 * 1024 * 1024) }), /response-limit/u);
});
test('broker round trip isolates instance routes, rejects credentials at the browser endpoint', async t => {
  const config = await fixture(t); await endpoint(t, config);
  const client = await bridgeClient(config, credential()); t.after(() => client.close());
  const result = await client.request({ arguments: { nonce: 'synthetic_nonce_001' } });
  assert.ok(isRecord(result));
  assert.equal(result.nonce, 'synthetic_nonce_001');
  const other = await bridgeClient(config, credential('synthetic_instance_002')); t.after(() => other.close());
  await assert.rejects(other.request({ arguments: { nonce: 'synthetic_nonce_002' } }), /not-connected/u);
  const invalid = await bridgeClient(config, { ...credential(), secret: secret() }); t.after(() => invalid.close());
  assert.deepEqual(await invalid.request({ arguments: { nonce: 'synthetic_nonce_003' } }), { ok: false });
});
test('broker closes a client connection that sends an array as the request', { timeout: 5000 }, async t => {
  const config = await fixture(t);
  const socket = await connectSocket(config.socket);
  t.after(() => socket.destroy());
  const { promise: ready, resolve: registered, reject } = Promise.withResolvers();
  const stop = readFrames(socket, frame => {
    if (frame.type === 'ready') registered(undefined);
  }, reject);
  t.after(stop);
  const closed = new Promise(resolve => socket.once('close', resolve));
  writeFrame(socket, { type: 'hello', role: 'client', ...credential() });
  await ready;
  writeFrame(socket, { type: 'request', id: randomUUID(), request: [] });
  await closed;
});
for (const browser of ['chrome', 'firefox']) test(`plugin helper adds a second ${browser} profile through the native broker`, async t => {
  const extensionId = browser === 'chrome' ? 'a'.repeat(32) : 'page-as-context@example.test';
  const nativeCaller = browser === 'chrome' ? caller : extensionId;
  const config = await fixture(t, undefined, [nativeCaller]);
  const profileDirectory = join(config.directory, 'client/profiles');
  const profiles = profileStore(browser, profileDirectory);
  const original = await profiles.stage(randomUUID());
  await profiles.activate(original, null);
  await endpoint(t, config, original.instanceId, {
    browser, nativeCaller,
    answer(message, socket) {
      const { tool, arguments: args } = message.request;
      const tab = syntheticSharedTab();
      const allowed = message.credentialId === original.credentialId && message.credentialSecret === original.secret;
      const result = allowed && tool === 'list_shared_tabs' ? { tabs: [tab] }
        : allowed && tool === 'read_page_context' && args.connectionId === tab.connectionId ? { context: 'Original profile' }
          : { error: 'request-rejected' };
      for (const chunk of resultChunks(message.id, result)) writeFrame(socket, chunk);
    },
  });
  const bridge = packageClient(browser, config.directory, profileDirectory);
  const setup = browserSetup({ browser, directory: config.directory, profileDirectory, clientName: 'Synthetic client',
    licensePath: fileURLToPath(new URL('../LICENSE', import.meta.url)),
    onActivated: () => bridge.refresh(), dependencies: { inspectNative: async () => ({ config }) } });
  try {
    /**
     * @param {string} tool
     * @param {Record<string, unknown>} args
     */
    const call = (tool, args) => setup.tools.some(item => item.name === tool) ? setup.call(tool, args) : bridge.request({ tool, arguments: args });
    await checkMultiProfile({ call, config, browser, extensionId, profiles, connectSocket, readFrames, writeFrame, resultChunks, protocol: PROTOCOL });
    const result = await bridge.request({ tool: 'list_shared_tabs' });
    assert.ok(isRecord(result) && Array.isArray(result.tabs) && Array.isArray(result.unavailableProfiles));
    assert.deepEqual(result.tabs.map(tab => tab.instanceId), [original.instanceId]);
    assert.equal(result.unavailableProfiles.length, 1);
  } finally { await setup.close(); bridge.close(); }
});
test('disconnect drops pending requests and timeout cancels a stalled endpoint', async t => {
  const config = await fixture(t, { requestTimeout: 50 }); const native = await endpoint(t, config, instanceId, { answer: false });
  const client = await bridgeClient(config, credential()); t.after(() => client.close());
  await assert.rejects(client.request({ arguments: {} }), /capture-timeout/u);
  const pending = client.request({ arguments: {} }); native.destroy();
  await assert.rejects(pending, /not-connected/u);
});
test('tool-list changes are routed only to the selected instance and credential', async t => {
  const config = await fixture(t), native = await endpoint(t, config);
  const client = await bridgeClient(config, credential()); t.after(() => client.close());
  const other = await bridgeClient(config, { ...credential(), credentialId: 'other_credential_002' }); t.after(() => other.close());
  let changes = 0; other.onToolsChanged(() => { changes++; });
  const { promise: event, resolve: received } = Promise.withResolvers();
  client.onToolsChanged(() => received(undefined));
  writeFrame(native, { type: 'tools-changed', credentialId });
  await event; assert.equal(changes, 0);
});
test('unknown native caller and duplicate instance never replace a live endpoint', async t => {
  const config = await fixture(t); await endpoint(t, config);
  await assert.rejects(nativeHost(config, 'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/'), /unknown-caller/u);
  const socket = await connectSocket(config.socket);
  const closed = new Promise(resolve => socket.once('close', resolve));
  writeFrame(socket, { type: 'hello', protocol: PROTOCOL, role: 'native', instanceId, browser: 'chrome', caller, secret: secret() });
  socket.resume(); await closed;
  const client = await bridgeClient(config, credential()); t.after(() => client.close());
  const result = await client.request({ arguments: { nonce: 'synthetic_nonce_004' } });
  assert.ok(isRecord(result));
  assert.equal(result.ok, true);
  await assert.rejects(startBroker(config), { code: 'EADDRINUSE' });
});
test('native host translates browser framing through IPC without page content', async t => {
  const config = await fixture(t); const input = new PassThrough(), output = new PassThrough();
  const { promise: ready, resolve: readyResolve } = Promise.withResolvers();
  const stopOutput = readFrames(output, message => {
    if (message.type === 'ready') return readyResolve(undefined);
    if (message.type === 'request') for (const chunk of resultChunks(message.id, { ok: true })) input.write(encode(chunk));
  }, () => assert.fail('native framing failed'));
  const stop = await nativeHost(config, caller, input, output); t.after(() => { stop(); stopOutput(); });
  input.write(encode({ type: 'register', protocol: PROTOCOL, browser: 'chrome', instanceId })); await ready;
  const client = await bridgeClient(config, credential()); t.after(() => client.close());
  assert.deepEqual(await client.request({ tool: 'transport_probe', arguments: {} }), { ok: true });
});
test('SDK client launches actual stdio helper, negotiates supported protocol and calls through broker', async t => {
  const config = await fixture(t); await endpoint(t, config);
  const path = join(config.directory, 'client.json'); await createPrivateJson(path, credential());
  const transport = new StdioClientTransport({ command: process.execPath, args: [new URL('../src/cli.mjs', import.meta.url).pathname, 'spike-stdio', '--directory', config.directory, '--credential', path], stderr: 'pipe' });
  const client = new Client({ name: 'synthetic-sdk-client', version: '1' }); t.after(() => client.close());
  await client.connect(transport);
  assert.equal(client.getServerVersion()?.name, 'page-as-context-transport-spike');
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['transport_probe']);
  const result = await client.callTool({ name: 'transport_probe', arguments: { nonce: 'synthetic_nonce_005' } });
  assert.equal(jsonToolResult(result).nonce, 'synthetic_nonce_005');
  await assert.rejects(client.callTool({ name: 'transport_probe', arguments: { nonce: 'synthetic_nonce_005', tabId: 1 } }));
});
test('production catalog stays stable through tab grants while writes use current authorization', async t => {
  const config = await fixture(t);
  /** @type {string[]} */
  let allowedTools = [];
  let writeAllowed = false;
  await endpoint(t, config, instanceId, { answer: (message, socket) => {
    const { tool, arguments: args } = message.request;
    const result = tool === 'list-tools' ? { tools: allowedTools }
      : writeAllowed ? { status: 'applied', operationId: args.operationId } : { error: 'read-only' };
    for (const chunk of resultChunks(message.id, result)) writeFrame(socket, chunk);
  } });
  const path = join(config.directory, 'client.json'); await createPrivateJson(path, credential());
  const client = new Client({ name: 'stable-catalog-test', version: '1' }); t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [new URL('../src/cli.mjs', import.meta.url).pathname, 'stdio', '--directory', config.directory, '--credential', path], stderr: 'pipe' }));
  const discovered = (await client.listTools()).tools.map(tool => tool.name);
  assert.deepEqual(discovered, toolCatalog().map(tool => tool.name));
  const write = () => client.callTool({ name: 'click_element', arguments: { connectionId: randomUUID(), snapshotId: randomUUID(), elementRef: randomUUID(), operationId: randomUUID() } });
  const result = await write();
  assert.equal(result.isError, true);
  assert.deepEqual(jsonToolResult(result), { error: 'read-only' });
  allowedTools = ['get_connection_status', 'read_page_context'];
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), discovered);
  allowedTools = discovered; writeAllowed = true;
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), discovered);
  assert.equal(jsonToolResult(await write()).status, 'applied');
  allowedTools = []; writeAllowed = false;
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), discovered);
  assert.deepEqual(jsonToolResult(await write()), { error: 'read-only' });
});
test('production discovery includes writes with no browser endpoint and calls remain unavailable', async t => {
  const config = await fixture(t);
  const path = join(config.directory, 'client.json'); await createPrivateJson(path, credential());
  const client = new Client({ name: 'offline-catalog-test', version: '1' }); t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [new URL('../src/cli.mjs', import.meta.url).pathname, 'stdio', '--directory', config.directory, '--credential', path], stderr: 'pipe' }));
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), toolCatalog().map(tool => tool.name));
  const result = await client.callTool({ name: 'read_page_context', arguments: { connectionId: randomUUID() } });
  assert.equal(result.isError, true);
  assert.equal(jsonToolResult(result).error, 'not-connected');
});
for (const name of ['click_element', 'write_elements']) test(`SDK ${name} reports unknown outcome when the native endpoint loses its reply`, async t => {
  const config = await fixture(t);
  let received = 0;
  await endpoint(t, config, instanceId, { answer: (_message, socket) => { received++; socket.destroy(); } });
  const path = join(config.directory, 'client.json'); await createPrivateJson(path, credential());
  const transport = new StdioClientTransport({ command: process.execPath, args: [new URL('../src/cli.mjs', import.meta.url).pathname, 'stdio', '--directory', config.directory, '--credential', path], stderr: 'pipe' });
  const client = new Client({ name: 'synthetic-write-client', version: '1' }); t.after(() => client.close());
  await client.connect(transport);
  const operationId = randomUUID();
  const result = await client.callTool({ name, arguments: { connectionId: randomUUID(), snapshotId: randomUUID(), operationId,
    ...(name === 'write_elements' ? { actions: [{ action: 'fill', elementRef: randomUUID(), text: 'Synthetic' }] } : { elementRef: randomUUID() }) } });
  assert.equal(result.isError, true);
  assert.deepEqual(jsonToolResult(result), { operationId, status: 'outcome-unknown', error: 'outcome-unknown' });
  assert.equal(received, 1);
});
test('installer uses exact caller IDs and private files; uninstall preserves unrelated data', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pac-install-')); t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'private');
  const result = await install({ directory, chromeId: 'a'.repeat(32), firefoxId: 'spike@example.test', manifestHome: root, platform: 'darwin' });
  const [chromePath, firefoxPath] = result.manifests;
  assert.ok(chromePath && firefoxPath);
  const manifests = await Promise.all([privateJson(chromePath), privateJson(firefoxPath)]);
  assert.deepEqual(manifests[0].allowed_origins, [caller]);
  assert.deepEqual(manifests[1].allowed_extensions, ['spike@example.test']);
  await createPrivateJson(join(directory, 'keep.json'), { retained: true });
  await assert.rejects(install({ directory, chromeId: 'a'.repeat(32), manifestHome: root, platform: 'darwin' }), /installation-already-exists/u);
  await uninstall(directory);
  assert.deepEqual(await privateJson(join(directory, 'keep.json')), { retained: true });
  await assert.rejects(readFile(chromePath), { code: 'ENOENT' });
  await chmod(join(directory, 'keep.json'), 0o644);
  await assert.rejects(privateJson(join(directory, 'keep.json')), /unsafe-file/u);
});

test('installed executable starts the broker automatically with spaces and quotes in its path', async t => {
  const root = await mkdtemp(join(tmpdir(), "pac ' -")); t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'private');
  await install({ directory, chromeId: 'a'.repeat(32), chromeUserData: join(root, 'profile') });
  const { configuration } = await import('../src/security.mjs');
  const config = await configuration(directory);
  const child = spawn(join(directory, 'native-host.mjs'), [caller], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  const ready = new Promise((resolve, reject) => {
    // Allow cold Node startup while the extension build/tests occupy the machine.
    const timer = setTimeout(() => reject(new Error('launcher-timeout')), 10000);
    readFrames(child.stdout, message => { clearTimeout(timer); resolve(message); }, reject);
    child.once('exit', () => { clearTimeout(timer); reject(new Error('launcher-exited')); });
  });
  child.stdin.write(encode({ type: 'register', protocol: PROTOCOL, instanceId, browser: 'chrome' }));
  assert.deepEqual(await ready, { type: 'ready', protocol: PROTOCOL });
  const info = await brokerReady(config);
  t.after(() => { try { process.kill(info.pid, 'SIGTERM'); } catch { /* The broker may already be stopped. */ } });
  assert.ok((await readFile(join(directory, 'native-host.mjs'), 'utf8')).startsWith('#!/bin/sh\nexec '));
  assert.deepEqual(await readFile(join(directory, 'runtime/node')), await readFile(process.execPath));
});

test('shared-tab discovery uses the authenticated bridge and validates selectors without granting access', async t => {
  const config = await fixture(t);
  /** @type {NativeRequest['request'][]} */
  const received = [];
  await endpoint(t, config, instanceId, { answer(message, socket) {
    received.push(message.request);
    const result = message.request.tool === 'list-tools' ? { tools: ['list_shared_tabs', 'resolve_shared_tab'] } : { tabs: [{ connectionId: 'synthetic_connection_001', mode: 'read-only' }] };
    for (const chunk of resultChunks(message.id, result)) writeFrame(socket, chunk);
  } });
  const path = join(config.directory, 'client.json'); await createPrivateJson(path, credential());
  const client = new Client({ name: 'discovery-check', version: '1' }); t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [new URL('../src/cli.mjs', import.meta.url).pathname, 'stdio', '--directory', config.directory, '--credential', path], stderr: 'pipe' }));
  const names = (await client.listTools()).tools.map(tool => tool.name);
  assert.ok(names.includes('list_shared_tabs')); assert.ok(names.includes('resolve_shared_tab'));
  const result = await client.callTool({ name: 'resolve_shared_tab', arguments: { selector: 'last-focused' } });
  const { tabs } = jsonToolResult(result);
  assert.ok(Array.isArray(tabs) && isRecord(tabs[0]));
  assert.equal(tabs[0].connectionId, 'synthetic_connection_001');
  const count = received.length;
  await assert.rejects(client.callTool({ name: 'list_shared_tabs', arguments: { tabId: 7 } }));
  await assert.rejects(client.callTool({ name: 'resolve_shared_tab', arguments: { selector: 'only', tabRef: randomUUID() } }));
  assert.equal(received.length, count);
  assert.deepEqual(received.at(-1), { tool: 'resolve_shared_tab', arguments: { selector: 'last-focused' } });
});
