// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
/** Live production read path. Only temporary browser profiles and synthetic content. */
import assert from 'node:assert/strict';
import { cp, mkdtemp, mkdir, readFile, writeFile, rm, chmod } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { StreamableHTTPClientTransport } from '../../helper/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js';
import { install, uninstall } from '../../helper/src/install.mjs';
import { configuration, secret, createPrivateJson, PROTOCOL } from '../../helper/src/security.mjs';
import { startBroker } from '../../helper/src/broker.mjs';
import { bridgeClient } from '../../helper/src/client.mjs';
import { Client } from '../../helper/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../../helper/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';
import { ToolListChangedNotificationSchema } from '../../helper/node_modules/@modelcontextprotocol/sdk/dist/esm/types.js';
import { listenOnLoopback } from '../browser-probe-fixture.mjs';
import { jsonObject, requireObject } from '../browser-check-data.mjs';
import { evaluationValue, expectText, targetInfos } from '../chrome-check-data.mjs';
import { registerFirefoxProbeHost } from './firefox-native-fixture.mjs';
import { launch } from './browser-protocol.mjs';

const { values } = parseArgs({ options: { report: { type: 'string' }, targets: { type: 'string', default: 'chrome,firefox' }, 'build-dir': { type: 'string', default: '.output' }, write: { type: 'boolean', default: false }, 'hfs-binary': { type: 'string' }, 'capture-metrics': { type: 'boolean', default: false }, 'external-forms': { type: 'boolean', default: false } } });
const reports = [];
const toolNames = ['list_shared_tabs', 'resolve_shared_tab', 'get_connection_status', 'read_target_context', 'read_page_context',
  'click_element', 'fill_element', 'select_option', 'set_checked', 'write_elements'];

/**
 * @param {unknown} response
 * @param {string} tool
 */
function toolPayload(response, tool) {
  const { content } = requireObject(response, `${tool} response`);
  assert.ok(Array.isArray(content) && content.length === 1, `Expected one content item from ${tool}`);
  const item = requireObject(content[0], `${tool} content item`);
  assert.ok(item.type === 'text' && typeof item.text === 'string', `Expected text content from ${tool}`);
  return jsonObject(item.text, `${tool} payload`);
}

/** @param {unknown} value */
function pageSnapshot(value) {
  const snapshot = requireObject(value, 'MCP page snapshot');
  const { context, snapshotId, scope } = snapshot;
  assert.ok(typeof context === 'string' && typeof snapshotId === 'string', 'Expected snapshot context and ID');
  return { context, snapshotId, scope: scope === undefined ? undefined : requireObject(scope, 'MCP snapshot scope') };
}

/**
 * @param {(expression: string) => Promise<unknown>} evaluate
 * @param {string} expression
 */
async function evaluateJson(evaluate, expression) {
  return JSON.parse(expectText(await evaluate(expression), 'JSON from browser evaluation'));
}

/** @param {import('node:child_process').ChildProcess} child */
async function stopHfsFixture(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  const deadline = new AbortController();
  child.kill('SIGTERM');
  try {
    await Promise.race([exited, delay(3000, undefined, { signal: deadline.signal }).then(() => child.kill('SIGKILL'))]);
    await exited;
  } finally {
    deadline.abort();
  }
}

const hfsBinary = values['hfs-binary'];
if (hfsBinary) {
  const metadata = JSON.parse(await readFile(new URL('../../integrations/hfs/compatibility.json', import.meta.url), 'utf8'));
  assert.equal(createHash('sha256').update(await readFile(hfsBinary)).digest('hex'), metadata.hfsMacArm64BinarySha256, 'Unexpected HFS executable');
}

// Serialize ordinary JavaScript so editors can validate handlers without parsing escaped HTML.
function initializeSyntheticForm() {
  /** @param {string} id */
  function requireElement(id) {
    const element = document.getElementById(id);
    if (!element) throw new Error(`Synthetic form is missing #${id}`);
    return element;
  }

  requireElement('replaceable').addEventListener('input', function replaceOnInput() {
    const replacement = this.cloneNode(true);
    replacement.addEventListener('input', replaceOnInput);
    this.replaceWith(replacement);
  });
  const dependents = requireElement('dependents');
  requireElement('rebuild').addEventListener('input', () => {
    dependents.innerHTML = '<input aria-label="Dependent">';
  });
  let clickCount = 0;
  const count = requireElement('count');
  requireElement('counter').addEventListener('click', () => {
    clickCount += 1;
    Object.assign(window, { clickCount });
    count.textContent = String(clickCount);
  });
  const root = requireElement('shadow-host').attachShadow({ mode: 'open' });
  root.innerHTML = '<button>Shadow action</button>';
  const shadowButton = root.querySelector('button');
  if (!shadowButton) throw new Error('Synthetic form is missing its shadow button');
  let shadowClicks = 0;
  shadowButton.addEventListener('click', () => {
    shadowClicks += 1;
    Object.assign(window, { shadowClicks });
  });
  const controlled = requireElement('controlled');
  if (!(controlled instanceof HTMLInputElement)) throw new Error('Synthetic form requires an input at #controlled');
  const { get, set } = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value') ?? {};
  if (!get || !set) throw new Error('Synthetic form requires the native input value accessors');
  const fillStatus = requireElement('fill-status');
  let tracked = '';
  Object.defineProperty(controlled, 'value', {
    get() { return get.call(controlled); },
    set(value) { tracked = value; set.call(controlled, value); },
  });
  controlled.addEventListener('input', () => {
    if (tracked !== controlled.value) {
      Object.assign(window, { appValue: controlled.value });
      tracked = controlled.value;
      setTimeout(() => {
        fillStatus.textContent = 'Validation: updated';
      }, 50);
    }
  });
  controlled.addEventListener('blur', () => { Object.assign(window, { controlledBlurred: true }); });
}

const http = createServer((_request, response) => {
  response.setHeader('Content-Type', 'text/html;charset=utf-8');
  if (_request.url === '/child') { response.end('<!doctype html><title>Synthetic child</title><input id="unnamed"><button onclick="window.frameClicks=(window.frameClicks||0)+1">Frame action</button>'); return; }
  response.end(`<!doctype html><title>Synthetic MCP form</title><main><h1>MCP_READ_SENTINEL_4242</h1><label>Email<input value="synthetic@example.test"></label><label>Password<input type="password" value="NEVER_RETURN_PASSWORD_9911"></label><button disabled>Submit</button><label>Notes<textarea id="notes"></textarea></label><label>Controlled<input id="controlled"></label><p role="status" id="fill-status">Ready</p><label>Replaceable<input id="replaceable"></label><label>Rebuild<input id="rebuild"></label><div id="dependents"></div><input id="large" aria-label="Large parent"><label>Nickname<input id="nickname"></label><label>First Name<input id="personal-name"></label><input id="hint-name" placeholder="Last Name"><label>Enabled<input id="enabled" type="checkbox"></label><label>Color<select size="2" id="color"><option>Blue</option><option>Green</option></select></label><button id="counter">Count action</button><p id="count">0</p><button>Duplicate</button><button>Duplicate</button><iframe src="/child" title="Synthetic action frame"></iframe><div id="shadow-host"></div></main><script>(${initializeSyntheticForm.toString()})();</script>`);
});
const sourceUrl = `${await listenOnLoopback(http)}/`;
try {
  for (const browser of values.targets.split(',')) {
    assert.ok(['chrome', 'firefox'].includes(browser));
    const root = await mkdtemp(join(tmpdir(), 'pac-read-'));
    const profile = join(root, 'profile'), extension = join(root, 'extension'), directory = join(root, 'bridge');
    let installed = false;
    let stage = 'prepare-profile';
    /** @type {Awaited<ReturnType<typeof launch>> | undefined} */
    let runtime;
    /** @type {Awaited<ReturnType<typeof startBroker>> | undefined} */
    let broker;
    /** @type {string | undefined} */
    let testManifest;
    /** @type {Client | undefined} */
    let activeClient;
    /** @type {import('node:child_process').ChildProcess | undefined} */
    let hfs;
    let probeFailed = false;
    /** @type {unknown[]} */
    const cleanupErrors = [];
    try {
      await chmod(root, 0o700);
      await mkdir(profile); await cp(resolve(values['build-dir'], `${browser}-mv3`), extension, { recursive: true });
      const manifestPath = join(extension, 'manifest.json');
      const manifest = jsonObject(await readFile(manifestPath, 'utf8'), 'probe extension manifest');
      // Synthetic automation fixture pregrants only the permissions under test. User-gesture prompts are a separate check.
      const { permissions, optional_permissions: optionalPermissions } = manifest;
      assert.ok(Array.isArray(permissions) && Array.isArray(optionalPermissions), 'Expected manifest permission arrays');
      manifest.permissions = [...permissions, 'nativeMessaging'];
      manifest.optional_permissions = optionalPermissions.filter(item => item !== 'nativeMessaging');
      manifest.host_permissions = ['http://127.0.0.1/*', ...(values['external-forms'] ? ['https://www.selenium.dev/*','https://demoqa.com/*','https://docs.google.com/*'] : [])];
      const uuid = '397907a1-a530-440a-bcd5-91425c048ddd';
      if (browser === 'firefox') {
        const settings = requireObject(manifest.browser_specific_settings, 'Firefox browser settings');
        const gecko = requireObject(settings.gecko, 'Gecko settings');
        assert.ok(typeof gecko.id === 'string', 'Expected a Firefox extension ID');
        gecko.data_collection_permissions = { required: ['websiteContent', 'browsingActivity', 'personalCommunications', ...(values.write ? ['websiteActivity'] : [])] };
        await writeFile(join(profile, 'user.js'), `user_pref("extensions.webextensions.uuids", ${JSON.stringify(JSON.stringify({ [gecko.id]: uuid }))});\nuser_pref("app.update.enabled", false);\n`);
      }
      await writeFile(manifestPath, JSON.stringify(manifest));
      let hfsEndpoint;
      if (hfsBinary) {
        const port = createServer();
        hfsEndpoint = await listenOnLoopback(port);
        await new Promise(resolve => port.close(resolve));
      }
      // A unique test host cannot overwrite the user's installed Firefox helper.
      const testHost = `com.page_as_context.s10_${randomUUID().replaceAll('-', '')}`;
      if (browser === 'firefox' && !hfsBinary) {
        const background = join(extension, 'background.js');
        const { HOST_NAME } = await import('../../helper/src/security.mjs');
        const bytes = await readFile(background, 'utf8'); assert.ok(bytes.includes(HOST_NAME));
        await writeFile(background, bytes.replaceAll(HOST_NAME, testHost));
      }

      stage = 'launch';
      runtime = await launch(browser, profile, undefined, { detailedErrors: true });
      const protocol = runtime.protocol;
      let extensionId, version;
      /** @param {string} url */
      const tab = async (url, reuse = false) => {
        if (browser === 'chrome') {
          const target = reuse ? targetInfos(requireObject(await protocol.send('Target.getTargets'), 'CDP target list')).find(target => target.url === url)
            : requireObject(await protocol.send('Target.createTarget', { url }), 'new CDP target');
          assert.ok(target, 'Chrome tab to reuse was not found');
          const targetId = expectText(target.targetId, 'CDP target ID');
          const attached = requireObject(await protocol.send('Target.attachToTarget', { targetId, flatten: true }), 'CDP attachment');
          const sessionId = expectText(attached.sessionId, 'CDP session ID');
          /** @param {string} expression */
          const evaluate = async expression => evaluationValue(requireObject(
            await protocol.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }, sessionId),
            'CDP evaluation reply',
          ));
          let loaded = false;
          for (let attempt = 0; attempt < 100; attempt++) {
            try { loaded = await evaluate(`location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`) === true; } catch { /* Navigation replaces the initial about:blank realm. */ }
            if (loaded) break; await new Promise(resolve => setTimeout(resolve, 50));
          }
          assert.ok(loaded, 'Chrome extension or synthetic page did not finish navigation');
          return evaluate;
        }
        let context;
        if (reuse) {
          const tree = requireObject(await protocol.send('browsingContext.getTree'), 'BiDi context tree');
          assert.ok(Array.isArray(tree.contexts), 'Expected a BiDi context list');
          const entry = tree.contexts.find((/** @type {unknown} */ value) => requireObject(value, 'BiDi context').url === url);
          assert.ok(entry, 'Firefox tab to reuse was not found');
          context = expectText(requireObject(entry, 'BiDi context').context, 'BiDi context ID');
        } else {
          const created = requireObject(await protocol.send('browsingContext.create', { type: 'tab' }), 'new BiDi context');
          context = expectText(created.context, 'BiDi context ID');
          await protocol.send('browsingContext.navigate', { context, url, wait: 'complete' });
        }
        return async (/** @type {string} */ expression) => {
          const reply = requireObject(await protocol.send('script.evaluate', { expression, target: { context }, awaitPromise: true, userActivation: true }), 'BiDi evaluation reply');
          assert.equal(reply.type, 'success', 'Firefox evaluation failed');
          return requireObject(reply.result, 'BiDi evaluation result').value;
        };
      };
      if (browser === 'chrome') { version = (await protocol.send('Browser.getVersion')).product; ({ id: extensionId } = await protocol.send('Extensions.loadUnpacked', { path: extension })); }
      else { version = (await protocol.send('session.new', { capabilities: { alwaysMatch: {} } })).capabilities.browserVersion; ({ extension: extensionId } = await protocol.send('webExtension.install', { extensionData: { type: 'path', path: extension } })); }
      let config;
      if (!hfsBinary) {
        const installation = await install({ directory, ...(browser === 'chrome' ? { chromeId: extensionId, chromeUserData: profile } : { firefoxId: extensionId, manifestHome: root }) }); installed = true;
        if (browser === 'firefox') testManifest = await registerFirefoxProbeHost(installation.manifests, testHost);
        config = await configuration(directory); broker = await startBroker(config);
      }

      const extensionUrl = browser === 'chrome' ? `chrome-extension://${extensionId}` : `moz-extension://${uuid}`;
      stage = 'open-source';
      const source = await tab(sourceUrl);
      await source('new Promise(resolve => document.readyState === "complete" ? resolve(true) : addEventListener("load", () => resolve(true), {once:true}))');
      stage = 'open-popup';
      let popup = await tab(extensionUrl + '/popup.html');
      let ready;
      for (let attempt = 0; attempt < 100; attempt++) { ready = await popup('!!document.getElementById("mcp-connect")'); if (ready) break; await new Promise(resolve => setTimeout(resolve, 50)); }
      assert.ok(ready);
      stage = 'select-source';
      const selected = await evaluateJson(popup, `(async () => {
        const api = globalThis.browser ?? chrome;
        await api.storage.local.set({'mcp-settings-v1':{version:1, enabled:true, mode:${JSON.stringify(values.write ? 'read-write' : 'read-only')}, inherit:true,${hfsBinary ? `nativeEnabled:false,hfs:{enabled:true,endpoint:${JSON.stringify(hfsEndpoint)}}` : ''}}});
        const target = (await api.tabs.query({})).find(tab => tab.url === ${JSON.stringify(sourceUrl)});
        await api.tabs.update(target.id, {active:true});
        await api.windows.update(target.windowId, {focused:true});
        return JSON.stringify(await api.runtime.sendMessage({type:'mcp-ui-v1',action:'source'}));
      })()`);
      assert.equal(selected.ok, true, `${selected.code}: ${selected.error}`);
      const settings = await tab(extensionUrl + '/mcp.html#' + selected.sourceId);
      /** @param {string} action */
      const ui = (action, fields = {}) => evaluateJson(settings, `(async()=>JSON.stringify(await (globalThis.browser ?? chrome).runtime.sendMessage(${JSON.stringify({ type: 'mcp-ui-v1', action, ...fields })})))()`);
      stage = 'settings-read';
      const state = await ui('read'); assert.equal(state.ok, true);
      let hfsClient;
      if (hfsBinary) {
        const generated = await ui('hfs-generate', { endpoint: hfsEndpoint }); assert.equal(generated.ok, true);
        const serverDirectory = join(root, 'hfs'); await mkdir(serverDirectory);
        await writeFile(join(serverDirectory, 'config.yaml'), generated.content, { mode: 0o600 });
        hfs = spawn(hfsBinary, ['--cwd', serverDirectory, '--no-central'], { stdio: 'ignore' });
        await once(hfs, 'spawn');
        let healthy = false;
        for (let attempt = 0; attempt < 100; attempt++) {
          try { const health = await (await fetch(hfsEndpoint + '/pac/v1/health')).json(); if (health.relayProtocol === 1) { healthy = true; break; } } catch { /* Retry while the relay starts. */ }
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        assert.ok(healthy, 'HFS health unavailable');
        hfsClient = await ui('hfs-add-client', { name: 'Synthetic scoped HFS test', endpoint: hfsEndpoint }); assert.equal(hfsClient.ok, true);
      }
      assert.equal((await ui('start')).ok, true);
      let connected;
      for (let attempt = 0; attempt < 100; attempt++) { connected = await ui('read'); if (connected.transport === 'ready') break; await new Promise(resolve => setTimeout(resolve, 100)); }
      assert.equal(connected.transport, 'ready');
      stage = 'pairing';
      let credential, transport;
      /** @type {{ ok?: boolean, connectionId?: string, code?: string }} */
      let grant;
      if (hfsBinary) {
        credential = { credentialId: hfsClient.clientId };
        grant = await ui('connect', { sourceId: selected.sourceId, clientId: credential.credentialId, allowWrite: values.write }); assert.equal(grant.ok, true);
        const url = (await ui('hfs-client-value', { clientId: credential.credentialId, field: 'url' })).value;
        const authorization = (await ui('hfs-client-value', { clientId: credential.credentialId, field: 'authorization' })).value;
        transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: authorization } } });
      } else {
        credential = { protocol: PROTOCOL, browser, instanceId: state.instanceId, credentialId: randomUUID(), secret: secret() };
        assert.ok(config, 'Native mode requires a configured broker.');
        const bridge = await bridgeClient(config, credential);
        let pair; try { pair = await bridge.request({ tool: 'pair', arguments: {} }); } finally { bridge.close(); }
        assert.equal(pair.status, 'pending'); assert.equal((await ui('approve', { clientId: credential.credentialId, code: pair.code })).ok, true);
        grant = await ui('connect', { sourceId: selected.sourceId, clientId: credential.credentialId, allowWrite: values.write }); assert.equal(grant.ok, true);
        const credentialPath = join(directory, 'client.json'); await createPrivateJson(credentialPath, credential);
        transport = new StdioClientTransport({ command: process.execPath, args: [resolve('helper/src/cli.mjs'), 'stdio', '--directory', directory, '--credential', credentialPath], stderr: 'pipe' });
      }
      const client = new Client({ name: 'synthetic-production-read-client', version: '1' });
      activeClient = client;
      let toolListChanges = 0;
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => { toolListChanges++; });
      await client.connect(transport);
      const toolList = await client.listTools();
      assert.deepEqual(toolList.tools.map(tool => tool.name), toolNames);
      stage = 'read-page';
      const result = await client.callTool({ name: 'read_page_context', arguments: { connectionId: grant.connectionId } });
      assert.notEqual(result.isError, true);
      const readPayload = toolPayload(result, 'read_page_context');
      const payload = pageSnapshot(readPayload);
      assert.ok(payload.context.includes('MCP_READ_SENTINEL_4242')); assert.ok(!payload.context.includes('NEVER_RETURN_PASSWORD_9911'));
      assert.equal(readPayload.mode, values.write ? 'read-write' : 'read-only');
      stage = 'local-preview';
      const preview = await ui('test', { sourceId: selected.sourceId }); assert.equal(preview.ok, true); assert.equal(preview.result.context.replace(/[a-f0-9-]{36}/g, 'REF'), payload.context.replace(/[a-f0-9-]{36}/g, 'REF'));
      await assert.rejects(client.callTool({ name: 'click_element', arguments: { connectionId: grant.connectionId } }));
      /** @type {number[]} */
      const actionCharacters = [];
      /** @type {Record<string, unknown>} */
      const measurementSamples = {};
      /** @type {{ site: string, status: string, code?: string, field?: string, scope?: unknown, fallbackReason?: unknown, restored?: boolean, restoreUnavailable?: string }[]} */
      const externalForms = [];
      let activeWriteSourceUrl = sourceUrl;
      if (values.write) {
        const readSnapshot = async () => pageSnapshot(toolPayload(
          await client.callTool({ name: 'read_page_context', arguments: { connectionId: grant.connectionId } }),
          'read_page_context',
        ));

        /**
         * @param {{ context: string }} snapshot
         * @param {string | RegExp | null} label
         */
        const ref = (snapshot, label) => {
          const matches = snapshot.context.split('\n').filter(line => (label === null ? line.trimStart().startsWith('textbox [') && !line.includes('placeholder=') : label instanceof RegExp ? label.test(line) : line.includes('"' + label + '"')) && line.includes('ref='));
          // Placeholder-only fields are identified hints, not the anonymous
          // iframe fixture. Never pick an anonymous control just by its order.
          if (label === null) assert.equal(matches.length, 1, 'Anonymous iframe target must be unique');
          const line = matches[0];
          const id = line?.match(/ref="([a-f0-9-]{36})"/)?.[1];
          assert.ok(id, 'Missing issued reference for ' + label);
          return id;
        };
        const duplicateRefs = payload.context.split('\n').filter(line => line.includes('"Duplicate"') && line.includes('ref='))
          .map(line => {
            const id = line.match(/ref="([a-f0-9-]{36})"/)?.[1];
            assert.ok(id, 'Invalid issued reference for a duplicate button');
            return id;
          });
        assert.equal(new Set(duplicateRefs).size, 2);
        /**
         * @param {boolean} allow
         * @param {() => unknown} completed
         */
        const approve = async (allow, completed) => {
          let approval;
          for (let attempt = 0; attempt < 150; attempt++) {
            const outcome = completed();
            if (outcome) throw new Error('Write finished before approval: ' + JSON.stringify(outcome));
            const found = await evaluateJson(settings, `(async()=>JSON.stringify((await (globalThis.browser??chrome).tabs.query({})).filter(tab=>tab.url?.startsWith(${JSON.stringify(extensionUrl + '/mcp-approval.html#')})).map(tab=>tab.url)))()`);
            if (found.length) { approval = found[0]; break; } await new Promise(resolve=>setTimeout(resolve,50));
          }
          assert.ok(approval, 'No browser approval page');
          const page = await tab(approval, true);
          const result = await evaluateJson(page, `(async()=>JSON.stringify(await (globalThis.browser??chrome).runtime.sendMessage({type:'mcp-ui-v1',action:'approval-read'})))()`);
          assert.equal(result.ok, true);
          await page(`(()=>{void (globalThis.browser??chrome).runtime.sendMessage({type:'mcp-ui-v1',action:'approval-answer',allow:${allow}}).catch(()=>{});return true})()`).catch(()=>{});
        };
        /**
         * @param {string} tool
         * @param {ReturnType<typeof pageSnapshot>} snapshot
         * @param {string | RegExp | null} label
         * @param {Record<string, unknown>} [extra]
         * @param {boolean} [allow]
         */
        const write = async (tool, snapshot, label, extra = {}, allow = true) => {
          stage = tool;
          /** @type {Record<string, unknown>} */
          const args = { connectionId: grant.connectionId, snapshotId: snapshot.snapshotId, elementRef: ref(snapshot,label), operationId: randomUUID(), ...extra };
          /** @type {{ wire: unknown } | { error: unknown } | undefined} */
          let completed;
          const pending = client.callTool({ name: tool, arguments: args }).then(
            wire => { const outcome = { wire }; completed = outcome; return outcome; },
            error => { const outcome = { error }; completed = outcome; return outcome; },
          );
          await approve(allow, () => completed);
          // Keep the synthetic source foregrounded so the async fixture is not
          // subject to background-tab timer throttling after its approval closes.
          await settings(`(async()=>{const api=globalThis.browser??chrome;const target=(await api.tabs.query({})).find(tab=>tab.url===${JSON.stringify(activeWriteSourceUrl)});await api.tabs.update(target.id,{active:true});return true})()`);
          const outcome = await pending;
          if ('error' in outcome) throw outcome.error;
          const { wire } = outcome;
          actionCharacters.push(JSON.stringify(wire).length);
          return { result: toolPayload(wire, tool), args, wire };
        };
        const denied = await write('click_element', payload, 'Count action', {}, false); assert.equal(denied.result.status,'rejected');
        assert.equal(await source('window.clickCount||0'),0);
        let current = await readSnapshot();
        const filled = await write('fill_element', current, 'Nickname', {text:'Synthetic replacement',responseMode:'full'}); assert.equal(filled.result.status,'applied',JSON.stringify(filled.result));
        const filledSnapshot = pageSnapshot(filled.result.snapshot);
        assert.equal(await source('document.getElementById("nickname").value'),'Synthetic replacement'); current = filledSnapshot;
        const scoped = await write('fill_element', current, 'Nickname', {text:'Synthetic replacement'});
        const scopedSnapshot = pageSnapshot(scoped.result.snapshot);
        assert.equal(scoped.args.responseMode, undefined);
        assert.equal(filledSnapshot.scope, undefined);
        assert.equal(scoped.result.status, 'applied', JSON.stringify(scoped.result));
        assert.equal(scopedSnapshot.scope?.kind, 'scoped', JSON.stringify(scopedSnapshot.scope));
        assert.ok(!scopedSnapshot.context.includes('Count action'));
        assert.equal(await source('document.getElementById("nickname").value'), 'Synthetic replacement');
        if (values['capture-metrics']) { measurementSamples.inputFull = filled.wire; measurementSamples.inputScoped = scoped.wire; }
        const scopedClear = await write('fill_element', scopedSnapshot, 'Nickname', {text:'', responseMode:'scoped'});
        const scopedClearSnapshot = pageSnapshot(scopedClear.result.snapshot);
        assert.equal(scopedClearSnapshot.scope?.kind, 'scoped', JSON.stringify(scopedClear.result));
        assert.equal(await source('document.getElementById("nickname").value'), '');
        const scopedReplay = toolPayload(await client.callTool({name:'fill_element', arguments:scopedClear.args}), 'fill_element');
        assert.equal(scopedReplay.status, 'applied'); assert.equal(scopedReplay.snapshot, undefined);
        const restored = await write('fill_element', scopedClearSnapshot, 'Nickname', {text:'Synthetic replacement', responseMode:'scoped'});
        assert.equal(restored.result.status, 'applied');
        // A placeholder is only visible while the field is empty. Filling that
        // field changes its captured semantics and requires a full response.
        for (const { label, elementId } of [{ label: 'First Name', elementId: 'personal-name' }, { label: 'Last Name', elementId: 'hint-name' }]) {
          const beforePersonal = await readSnapshot();
          const personal = await write('fill_element', beforePersonal, label, {text:'SyntheticExample'});
          const personalSnapshot = pageSnapshot(personal.result.snapshot);
          assert.equal(personal.result.status, 'applied', JSON.stringify(personal.result));
          const scope = personalSnapshot.scope;
          assert.equal(scope?.kind, elementId === 'hint-name' ? 'full' : 'scoped', `${label}: ${JSON.stringify(scope)}`);
          if (elementId === 'hint-name') assert.equal(scope?.fallbackReason, 'changes-outside-supported-scope');
          assert.ok(!personalSnapshot.context.includes('SyntheticExample'));
          assert.equal(await source(`document.getElementById(${JSON.stringify(elementId)}).value`), 'SyntheticExample');
          const clearPersonal = await write('fill_element', personalSnapshot, label, {text:''});
          assert.equal(clearPersonal.result.status, 'applied');
          assert.equal(await source(`document.getElementById(${JSON.stringify(elementId)}).value`), '');
          assert.ok(pageSnapshot(clearPersonal.result.snapshot).context.includes('value=""'));
        }
        const recovery = await client.callTool({name:'read_page_context',arguments:{connectionId:grant.connectionId}});
        current = pageSnapshot(toolPayload(recovery, 'read_page_context'));
        if (values['capture-metrics']) measurementSamples.recoveryRead = recovery;
        const notes = 'First line 🌻\nSecond line\nThird line';
        const notesFull = await write('fill_element', current, 'Notes', {text:notes,responseMode:'full'});
        assert.equal(notesFull.result.status, 'applied'); assert.equal(await source('document.getElementById("notes").value'), notes);
        const clearedNotes = await write('fill_element', pageSnapshot(notesFull.result.snapshot), 'Notes', {text:''});
        const notesScoped = await write('fill_element', pageSnapshot(clearedNotes.result.snapshot), 'Notes', {text:notes, responseMode:'scoped'});
        assert.equal(pageSnapshot(notesScoped.result.snapshot).scope?.kind, 'scoped', JSON.stringify(notesScoped.result));
        if (values['capture-metrics']) { measurementSamples.notesFull = notesFull.wire; measurementSamples.notesScoped = notesScoped.wire; }
        current = await readSnapshot();
        const controlled = await write('fill_element', current, 'Controlled', {text:'Controlled field 🌻', responseMode:'scoped'});
        const controlledSnapshot = pageSnapshot(controlled.result.snapshot);
        assert.equal(controlledSnapshot.scope?.kind, 'scoped', JSON.stringify(controlled.result));
        assert.equal(await source('window.appValue'), 'Controlled field 🌻');
        assert.ok(controlledSnapshot.context.includes('Validation: updated'), JSON.stringify({ snapshot: controlledSnapshot, status: await source('document.getElementById("fill-status").textContent') }));
        current = await readSnapshot();
        const replaced = await write('fill_element', current, 'Replaceable', {text:'Replacement node', responseMode:'scoped'});
        const replacedSnapshot = pageSnapshot(replaced.result.snapshot);
        assert.equal(replaced.result.status, 'applied'); assert.equal(replacedSnapshot.scope?.kind, 'full');
        assert.equal(replacedSnapshot.scope?.fallbackReason, 'target-replaced-or-filtered');
        assert.equal(await source('window.controlledBlurred'), true);
        const rebuild = await write('fill_element', replacedSnapshot, 'Rebuild', {text:'New dependency', responseMode:'scoped'});
        const rebuildSnapshot = pageSnapshot(rebuild.result.snapshot);
        assert.equal(rebuildSnapshot.scope?.kind, 'full'); assert.ok(rebuildSnapshot.context.includes('Dependent'));
        const large = await write('fill_element', rebuildSnapshot, 'Large parent', {text:'Bounded parent', responseMode:'scoped'});
        const largeSnapshot = pageSnapshot(large.result.snapshot);
        assert.equal(largeSnapshot.scope?.kind, 'scoped'); assert.equal(largeSnapshot.scope?.parentTag, 'main');
        assert.ok(!largeSnapshot.context.includes('Nickname'));
        assert.ok(Buffer.byteLength(JSON.stringify(large.wire)) <= 16384);
        current = await readSnapshot();
        const checked = await write('set_checked', current, 'Enabled', {checked:true}); assert.equal(checked.result.status,'applied',JSON.stringify(checked.result));
        assert.equal(await source('document.getElementById("enabled").checked'),true); current = pageSnapshot(checked.result.snapshot);
        const selected = await write('select_option',current,'Color',{optionRef:ref(current,'Green')}); assert.equal(selected.result.status,'applied',JSON.stringify(selected.result));
        assert.equal(await source('document.getElementById("color").selectedIndex'),1); current = pageSnapshot(selected.result.snapshot);
        const clicked = await write('click_element',current,'Count action'); assert.equal(clicked.result.status,'applied',JSON.stringify(clicked.result));
        assert.equal(await source('window.clickCount'),1);
        const frameAction = await write('click_element',pageSnapshot(clicked.result.snapshot),'Frame action'); assert.equal(frameAction.result.status,'applied',JSON.stringify(frameAction.result));
        assert.equal(await source('document.querySelector("iframe").contentWindow.frameClicks'),1);
        const unnamed = await write('fill_element', pageSnapshot(frameAction.result.snapshot), null, { text: 'Unnamed iframe replacement' });
        assert.equal(unnamed.result.status, 'applied', JSON.stringify(unnamed.result));
        assert.equal(await source('document.querySelector("iframe").contentDocument.getElementById("unnamed").value'), 'Unnamed iframe replacement');
        current = await readSnapshot();
        const shadowAction = await write('click_element',current,'Shadow action'); assert.equal(shadowAction.result.status,'applied',JSON.stringify(shadowAction.result));
        assert.equal(await source('window.shadowClicks'),1);
        const replay = toolPayload(await client.callTool({name:'click_element',arguments:clicked.args}), 'click_element'); assert.equal(replay.status,'applied'); assert.equal(await source('window.clickCount'),1);
        const stale = toolPayload(await client.callTool({name:'click_element',arguments:{...clicked.args,operationId:randomUUID()}}), 'click_element'); assert.equal(stale.status,'rejected');
        if (values['external-forms']) {
          const originalGrant = grant;
          const specs = [
            { site: 'Selenium', url: 'https://www.selenium.dev/selenium/web/web-form.html', fields: [
              { label: 'Text input', expression: 'document.querySelector("[name=my-text]")?.value', text: 'Page as Context S10 🌻' },
              { label: 'Textarea', expression: 'document.querySelector("[name=my-textarea]")?.value', text: 'First line\nSecond line 🌻' },
            ] },
            { site: 'DemoQA', url: 'https://demoqa.com/automation-practice-form', fields: [
              { label: 'First Name', expression: 'document.getElementById("firstName")?.value', text: 'Synthetic' },
              { label: 'Current Address', expression: 'document.getElementById("currentAddress")?.value', text: 'Synthetic test address\nNo submission' },
            ] },
            { site: 'Google Forms', url: 'https://docs.google.com/forms/d/e/1FAIpQLSciCcNILfeSdgUavm_GYuCFE_G8InD1YVkIWAiTU_B3-l9AkA/viewform', fields: [
              { label: /textbox "Your first name/, expression: 'Array.from(document.querySelectorAll("input")).find(input=>(input.getAttribute("aria-labelledby")??"").split(" ").some(id=>document.getElementById(id)?.textContent.includes("Your first name")))?.value', text: 'Synthetic S10' },
              { label: /textbox "Describe the perfect holiday destination/, expression: 'document.querySelectorAll("textarea").length===1?document.querySelector("textarea").value:undefined', text: 'Synthetic test paragraph with more than fifty characters. Ukraine 🌻' },
            ] },
          ];
          try {
            for (const spec of specs) {
              stage = 'external-open-' + spec.site;
              let externalSource;
              try { externalSource = await tab(spec.url); }
              catch { externalForms.push({ site: spec.site, status: 'navigation-unavailable' }); continue; }
              activeWriteSourceUrl = spec.url;
              // Navigation completion can precede the extension's onUpdated
              // delivery. Let that invalidation settle before issuing a source token.
              await new Promise(resolve => setTimeout(resolve, 500));
              await settings(`(async()=>{const api=globalThis.browser??chrome;const target=(await api.tabs.query({})).find(tab=>tab.url===${JSON.stringify(spec.url)});await api.tabs.update(target.id,{active:true});return true})()`);
              let chosen = await evaluateJson(popup, `(async()=>JSON.stringify(await (globalThis.browser??chrome).runtime.sendMessage({type:'mcp-ui-v1',action:'source'})))()`);
              assert.equal(chosen.ok, true);
              for (let attempt = 0; attempt < 3; attempt++) {
                grant = await ui('connect', { sourceId: chosen.sourceId, clientId: credential.credentialId, allowWrite: true });
                if (grant.ok || grant.code !== 'source-required') break;
                // A late public-page load can invalidate the source token before any write.
                await new Promise(resolve => setTimeout(resolve, 500));
                // source opens a settings tab. Re-select the public test tab
                // before retrying source discovery, never that settings tab.
                await settings(`(async()=>{const api=globalThis.browser??chrome;const target=(await api.tabs.query({})).find(tab=>tab.url===${JSON.stringify(spec.url)});await api.tabs.update(target.id,{active:true});return true})()`);
                chosen = await evaluateJson(popup, `(async()=>JSON.stringify(await (globalThis.browser??chrome).runtime.sendMessage({type:'mcp-ui-v1',action:'source'})))()`);
                if (!chosen.ok) break;
              }
              if (!grant.ok) { externalForms.push({site:spec.site,status:'connection-unavailable',code:grant.code}); continue; }
              for (const field of spec.fields) {
                stage = 'external-fill-' + spec.site + '-' + String(field.label);
                let current = await readSnapshot();
                const original = await externalSource(field.expression);
                let issued;
                try { issued = ref(current, field.label); } catch { /* The field has no unambiguous reference in this snapshot. */ }
                if (!issued || typeof original !== 'string') { externalForms.push({site: spec.site, field: String(field.label), status:'no-unambiguous-exported-text-target'}); continue; }
                let applied = false;
                try {
                  const filled = await write('fill_element', current, field.label, {text:field.text,responseMode:'scoped'});
                  assert.equal(filled.result.status, 'applied'); applied = true;
                  assert.equal(await externalSource(field.expression), field.text);
                  const scope = filled.result.snapshot === undefined ? undefined : pageSnapshot(filled.result.snapshot).scope;
                  externalForms.push({site:spec.site,field:String(field.label),status:'passed',scope:scope?.kind,fallbackReason:scope?.fallbackReason,restored:false});
                } finally {
                  if (applied) {
                    current = await readSnapshot();
                    let restorable; try { restorable = ref(current,field.label); } catch { /* The field is unavailable in this snapshot. */ }
                    const last = externalForms.at(-1);
                    if (restorable) {
                      const restored = await write('fill_element',current,field.label,{text:original,responseMode:'scoped'});
                      assert.equal(restored.result.status,'applied'); assert.equal(await externalSource(field.expression),original);
                      if (last?.status==='passed') last.restored=true;
                    } else {
                      // A fully hidden or otherwise filtered target remains inaccessible.
                      // Never bypass privacy or substitute a direct DOM setter.
                      assert.ok(!current.context.includes(field.text), 'Missing restore reference without privacy filtering');
                      if (last?.status==='passed') last.restoreUnavailable='target-not-exported-after-privacy-filtering; disposable-profile-only';
                    }
                  }
                }
              }
              // Source tokens can expire during the two fill/restore cycles.
              // Refresh discovery for teardown; never replay the completed writes.
              stage = 'external-downgrade-' + spec.site;
              console.log(JSON.stringify({ browser, externalForms }));
              const teardownSource = await evaluateJson(popup, `(async()=>JSON.stringify(await (globalThis.browser??chrome).runtime.sendMessage({type:'mcp-ui-v1',action:'source'})))()`);
              assert.equal(teardownSource.ok, true);
              const downgrade = await ui('connect', {sourceId:teardownSource.sourceId,clientId:credential.credentialId,allowWrite:false});
              assert.equal(downgrade.ok,true, JSON.stringify(downgrade));
            }
          } finally { grant = originalGrant; activeWriteSourceUrl = sourceUrl; }
        }

      }
      stage = 'tool-list-change';
      const changesBeforeDowngrade = toolListChanges;
      const downgraded = await ui('connect', { sourceId: selected.sourceId, clientId: credential.credentialId, allowWrite: false });
      assert.equal(downgraded.ok, true);
      if (!hfsBinary) {
        for (let attempt = 0; attempt < 100 && toolListChanges === changesBeforeDowngrade; attempt++) await new Promise(resolve => setTimeout(resolve, 20));
        assert.ok(toolListChanges > changesBeforeDowngrade, 'Missing SDK tools/list_changed notification after the grant change');
      }
      assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), toolNames);
      const status = await client.callTool({ name: 'get_connection_status', arguments: { connectionId: downgraded.connectionId } });
      assert.equal(toolPayload(status, 'get_connection_status').mode, 'read-only');
      if (values.write) {
        const forbidden = await client.callTool({ name: 'click_element', arguments: { connectionId: downgraded.connectionId, snapshotId: payload.snapshotId, elementRef: randomUUID(), operationId: randomUUID() } });
        assert.equal(toolPayload(forbidden, 'click_element').error, 'read-only');
      }
      stage = 'stop';
      await ui('stop');
      if (hfsBinary) { await assert.rejects(client.callTool({ name: 'read_page_context', arguments: { connectionId: downgraded.connectionId } })); }
      else { const stopped = await client.callTool({ name: 'read_page_context', arguments: { connectionId: downgraded.connectionId } }); assert.equal(stopped.isError, true); }
      reports.push({ browser, version, transport: hfsBinary ? 'hfs' : 'native', read: true, pairing: true, localMatchesExternal: true, passwordAbsent: true, writeRejected: true, writeActions: values.write ? ['click','fill','select-option','set-checked'] : [], retryDeduplicated: values.write, stopRejected: true,
        toolListChanged: !hfsBinary, hfsStableCatalog: !!hfsBinary, sameOriginFrame: values.write, unnamedIframeFill: values.write, openShadowRoot: values.write, scopedFill: values.write, defaultScopedFill: values.write, explicitFullFill: values.write, scopedClear: values.write,
        wireCharacters: JSON.stringify(result).length, toolListCharacters: JSON.stringify(toolList).length, actionCharacters, externalForms, ...(values['capture-metrics'] ? { measurementSamples } : {}), controlledFill: values.write, asyncValidation: values.write, textareaUnicode: values.write, replacedTargetFallback: values.write, rebuiltFormFallback: values.write, largeParentBounded: values.write, limitations: ['Synthetic permission pregrants, programmatic pairing approval; real permission/consent prompts and a model application require manual checks.'] });
      console.log(`${browser}: production pairing, explicit read${values.write ? ", four approved writes, denial and retry protection" : ""}, privacy and Stop passed`);
    } catch (error) {
      probeFailed = true;
      console.error(`${browser} read-only probe failed at ${stage}: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    } finally {
      for (const cleanup of [
        () => activeClient?.close(),
        () => runtime?.protocol.close(),
        () => runtime?.stop(),
        () => broker?.close(),
        () => hfs && stopHfsFixture(hfs),
        () => testManifest && unlink(testManifest),
        () => installed && uninstall(directory),
        () => rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 }),
      ]) {
        try { await cleanup(); } catch (error) { cleanupErrors.push(error); }
      }
      if (probeFailed && cleanupErrors.length) {
        console.error(new AggregateError(cleanupErrors, `${browser} probe cleanup failed`));
      }
    }
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, `${browser} probe cleanup failed`);
  }
} finally {
  await new Promise(resolve => http.close(resolve));
  // Preserve completed browser evidence even if another browser cannot start.
  if (values.report) { await mkdir(resolve(values.report, '..'), { recursive: true }); await writeFile(values.report, JSON.stringify({ generatedAt: new Date().toISOString(), node: process.version, sdk: '1.32.2', platform: process.platform, reports }, null, 2) + '\n'); }
}
