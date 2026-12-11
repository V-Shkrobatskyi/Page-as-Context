// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import { checkMultiProfile, syntheticSharedTab } from './check-multi-profile.mjs';
import { mkdtemp, readFile, readdir, lstat, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { unpackExtension, VERSIONED_MANIFEST_SCHEMAS } from '../../integrations/claude/node_modules/@anthropic-ai/mcpb/dist/index.js';
import { toolCatalog } from '../../helper/src/catalog.mjs';
import { isRecord } from '../../helper/src/security.mjs';
import { packageInventory, sha256 } from './package-build-io.mjs';
import { approveFixturePairing, callObject, fixtureNativeHello, fixturePairingCode, readObject, waitBroker } from './package-check-io.mjs';

if (!process.argv[2]) throw new Error('Pass the built .mcpb archive. This check never installs it into Claude.');
const archive = resolve(process.argv[2]);
const root = await mkdtemp('/private/tmp/pac-claude-check-');
const installed = join(root, 'installed copy with spaces');
/** @param {string} path */
const from = path => import(pathToFileURL(join(installed, path)).href);
try {
  assert.equal(await unpackExtension({ mcpbPath: archive, outputDir: installed, silent: true }), true);
  const index = await readObject(join(installed, 'PACKAGE.json'));
  assert.equal(index.format, 1); assert.equal(index.client, 'claude');
  assert.equal(index.platform, 'darwin'); assert.equal(index.arch, 'arm64');
  const { files } = index;
  assert.ok(isRecord(files), 'Expected an archive file inventory.');
  const extracted = await packageInventory(installed);
  delete extracted['PACKAGE.json'];
  assert.deepEqual({ ...extracted }, files, 'Exact extracted inventory and hashes must match.');
  const manifest = VERSIONED_MANIFEST_SCHEMAS['0.3'].parse(await readObject(join(installed, 'manifest.json')));
  assert.equal(manifest.version, index.version);
  assert.equal(manifest.server.type, 'binary');
  assert.equal(manifest.server.entry_point, 'runtime/node');
  assert.equal(manifest.server.mcp_config.command, '${__dirname}/runtime/node');
  assert.deepEqual(manifest.server.mcp_config.args, ['${__dirname}/server.mjs']);
  assert.equal(manifest.user_config, undefined, 'Installation must not ask for a browser.');
  const topLevel = new Set(['manifest.json', 'server.mjs', 'desktop-server.mjs', 'README.md', 'LICENSE', 'PACKAGE.json', 'DEPENDENCIES.json', 'DEPENDENCY-LOCK.json', 'helper', 'runtime', '.claude-plugin', '.mcp.json', 'plugin.json', 'skills', 'assets']);
  for (const name of await readdir(installed)) assert.ok(topLevel.has(name), `Unexpected root entry: ${name}`);
  const codeManifest = await readObject(join(installed, '.claude-plugin/plugin.json'));
  const { mcpServers: codeServers } = await readObject(join(installed, '.mcp.json'));
  assert.ok(isRecord(codeServers));
  assert.equal(codeManifest.name, manifest.name); assert.equal(codeManifest.version, manifest.version);
  assert.deepEqual(await readdir(join(installed, '.claude-plugin')), ['plugin.json']);
  for (const browser of ['chrome', 'firefox']) {
    /** @type {unknown} */
    const entry = codeServers[`browser-${browser}`];
    assert.ok(isRecord(entry) && Array.isArray(entry.args));
    assert.deepEqual(entry.args.slice(-2), ['--client', 'code']);
  }
  assert.deepEqual((await readdir(join(installed, 'runtime'))).sort(), ['LICENSE', 'node']);
  assert.ok((await lstat(join(installed, 'runtime/node'))).mode & 0o100, 'The archive must retain an executable runtime.');
  for (const name of Object.keys(files)) assert.ok(!/(?:^|\/)(?:\.env[^/]*|profiles|config\.json|setup-service\.mjs|[^/]+\.swift)$|\.app\//u.test(name), 'Exclude local data and the removed setup app.');
  const runtime = join(installed, 'runtime/node');
  const version = spawnSync(runtime, ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (version.error) throw version.error;
  assert.equal(version.status, 0); assert.equal(version.stdout.trim(), 'v24.10.0');
  const invalid = spawnSync(runtime, [join(installed, 'server.mjs'), 'safari'], { encoding: 'utf8', timeout: 5000, env: { PATH: '/usr/bin:/bin' } });
  if (invalid.error) throw invalid.error;
  assert.notEqual(invalid.status, 0); assert.match(invalid.stderr, /set Browser to exactly chrome or firefox/u);
  const { Client } = /** @type {typeof import('../../helper/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js')} */ (
    await from('helper/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js'));
  const { StdioClientTransport } = /** @type {typeof import('../../helper/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js')} */ (
    await from('helper/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js'));
  const { privateDirectory, createPrivateJson, privateJson, configuration, secret, PROTOCOL } = /** @type {typeof import('../../helper/src/security.mjs')} */ (
    await from('helper/src/security.mjs'));
  const { connectSocket } = /** @type {typeof import('../../helper/src/broker.mjs')} */ (await from('helper/src/broker.mjs'));
  const { brokerReady } = /** @type {typeof import('../../helper/src/startup.mjs')} */ (await from('helper/src/startup.mjs'));
  const { readFrames, writeFrame, resultChunks } = /** @type {typeof import('../../helper/src/framing.mjs')} */ (await from('helper/src/framing.mjs'));
  const { stopOwnedBroker } = /** @type {typeof import('../../helper/src/runtime-lifecycle.mjs')} */ (await from('helper/src/runtime-lifecycle.mjs'));
  const results = [];
  for (const browser of ['chrome', 'firefox']) {
    const state = await privateDirectory(join(root, `${browser} state`));
    const chatgpt = await privateDirectory(join(state, 'chatgpt/profiles'));
    const instanceId = randomUUID(), extensionId = browser === 'chrome' ? 'a'.repeat(32) : '{00000000-0000-4000-8000-000000000001}';
    const decoy = { protocol: PROTOCOL, browser, instanceId, credentialId: randomUUID(), secret: secret() };
    await createPrivateJson(join(chatgpt, `${browser}.json`), decoy);
    const decoyBytes = await readFile(join(chatgpt, `${browser}.json`));
    const client = new Client({ name: 'claude-installed-copy-check', version: '1' });
    /** @type {import('node:net').Socket | undefined} */
    let native;
    /** @type {import('../../helper/src/security.mjs').NativeConfiguration | undefined} */
    let config;
    try {
      await client.connect(new StdioClientTransport({ command: runtime,
        args: [join(installed, 'server.mjs'), '--directory', state, '--manifest-home', join(root, `${browser} isolated manifests`)],
        cwd: root, env: { PATH: '/usr/bin:/bin' }, stderr: 'pipe' }));
      assert.equal(client.getServerVersion()?.version, manifest.version);
      const instructions = client.getInstructions();
      assert.ok(instructions);
      assert.match(instructions, /supports Chrome and Firefox together/u);
      assert.match(instructions, /explicit user approval before confirm_browser_setup/u);
      const initialTools = (await client.listTools()).tools;
      assert.equal(initialTools.length, 2 * (toolCatalog().length + 5));
      for (const route of ['chrome', 'firefox']) assert.ok(initialTools.some(tool => tool.name === `${route}_write_elements`));
      assert.ok(initialTools.some(tool => tool.name === 'chrome_setup_status'));
      assert.ok(initialTools.some(tool => tool.name === 'firefox_setup_status'));
      /**
       * @param {string} name
       * @param {Record<string, unknown>} [args]
       */
      const call = (name, args = {}) => callObject(client, `${browser}_${name}`, args);
      const initial = await call('setup_status');
      const otherBrowser = browser === 'chrome' ? 'firefox' : 'chrome';
      const peerStatus = await callObject(client, `${otherBrowser}_setup_status`, {});
      assert.equal(peerStatus.profileConfigured, false);
      assert.equal(initial.nativeInstalled, false); assert.equal(initial.profileConfigured, false, 'Never adopt ChatGPT credentials.');
      assert.equal(initial.clientName, `Claude Desktop — ${browser === 'chrome' ? 'Chrome' : 'Firefox'}`);
      assert.equal((await client.callTool({ name: `${browser}_read_page_context`, arguments: { connectionId: 'synthetic_connection_001' } })).isError, true);
      const plan = await call('prepare_browser_setup', { instanceId, extensionId });
      assert.equal(plan.confirmationRequired, true);
      assert.ok(typeof plan.requestId === 'string');
      const wrongRoute = await callObject(client, `${otherBrowser}_confirm_browser_setup`, { requestId: plan.requestId, confirmed: true });
      assert.equal(wrongRoute.error, 'setup-confirmation-required');
      assert.deepEqual(await readdir(state), ['chatgpt']);
      assert.equal((await call('confirm_browser_setup', { requestId: plan.requestId, confirmed: false })).error, 'setup-confirmation-required');
      assert.equal((await call('confirm_browser_setup', { requestId: plan.requestId, confirmed: true })).error, undefined);
      const pendingDirectory = join(state, `claude/profiles/${browser}/instances/${instanceId}`);
      const [pendingFile] = await readdir(pendingDirectory);
      assert.ok(pendingFile, 'Expected a staged Claude profile credential.');
      const credential = /** @type {unknown} */ (await privateJson(join(pendingDirectory, pendingFile)));
      assert.ok(isRecord(credential) && credential.instanceId === instanceId && credential.browser === browser &&
        typeof credential.credentialId === 'string' && typeof credential.secret === 'string');
      assert.notEqual(credential.credentialId, decoy.credentialId); assert.notEqual(credential.secret, decoy.secret);
      assert.deepEqual(await readFile(join(chatgpt, `${browser}.json`)), decoyBytes);
      await client.listTools(); config = await configuration(state); await waitBroker(config, brokerReady);
      const socket = native = await connectSocket(config.socket);
      let approved = false;
      const { promise: nativeReady, resolve: ready, reject } = Promise.withResolvers();
      socket.once('close', () => reject(new Error('Synthetic browser disconnected before registration.')));
      readFrames(socket, (/** @type {unknown} */ message) => {
        assert.ok(isRecord(message));
        if (message.type === 'ready') return ready(undefined);
        if (message.type !== 'request') return;
        const { id, request } = message;
        assert.ok(typeof id === 'string' && isRecord(request));
        /** @type {Record<string, unknown>} */
        let result = { error: 'request-rejected' };
        if (message.credentialId === credential.credentialId) {
          if (request.tool === 'pair') result = approved ? { status: 'approved' } : { status: 'pending', code: fixturePairingCode };
          else if (request.tool === 'list-tools') result = { tools: ['read_page_context', 'read_target_context'] };
          else if (approved && request.tool === 'list_shared_tabs') result = { tabs: [syntheticSharedTab()] };
          else if (approved && (request.tool === 'read_page_context' || request.tool === 'read_target_context')) result = { context: `Synthetic ${browser} installed-copy context` };
          else if (approved) result = { status: 'rejected', error: 'approval-denied' };
        }
        for (const chunk of resultChunks(id, result)) writeFrame(socket, chunk);
      }, error => { reject(error); socket.destroy(); });
      writeFrame(socket, fixtureNativeHello(config, browser, extensionId, instanceId));
      await approveFixturePairing(call, plan.requestId, nativeReady, () => { approved = true; });
      const { tabs } = await call('list_shared_tabs');
      assert.ok(Array.isArray(tabs));
      const firstTab = /** @type {unknown} */ (tabs[0]);
      assert.ok(isRecord(firstTab) && typeof firstTab.connectionId === 'string');
      const { connectionId } = firstTab;
      assert.equal((await call('read_page_context', { connectionId })).context, `Synthetic ${browser} installed-copy context`);
      assert.equal((await call('read_target_context', { connectionId, target: { role: 'button', name: 'Next' } })).context, `Synthetic ${browser} installed-copy context`);
      const rejection = await call('click_element', { connectionId, snapshotId: randomUUID(), elementRef: randomUUID(), operationId: randomUUID() });
      assert.equal(rejection.error, 'approval-denied');
      const { profileStore } = await from('helper/src/profile-store.mjs');
      await checkMultiProfile({ call, config, browser, extensionId, profiles: profileStore(browser, join(state, 'claude/profiles')), connectSocket, readFrames, writeFrame, resultChunks, protocol: PROTOCOL });
      results.push({ browser, browserPrefixedTools: true, cleanIsolatedSetup: true, multiProfileAndCancellation: true, chatgptProfileUntouched: true, syntheticPairingReadWriteDenial: true });
    } finally {
      await client.close().catch(() => {}); native?.destroy();
      if (config) await stopOwnedBroker(config);
    }
  }
  console.log(JSON.stringify({ passed: true, version: manifest.version, schema: manifest.manifest_version,
    archiveSha256: sha256(await readFile(archive)), files: Object.keys(files).length + 1,
    installedCopy: true, globalNodeRequired: false, installationBrowserRequired: false, dualBrowserTools: true, results,
    limitation: 'SDK and synthetic endpoint only. Actual Claude UI installation, permissions and browser acceptance remain separate.' }, null, 2));
} finally { await rm(root, { recursive: true, force: true }); }
