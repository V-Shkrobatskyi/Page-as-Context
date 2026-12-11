// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only

/** Opt-in native CDP probe. Uses isolated synthetic pages, not the user's browser profile. */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, mkdir, readdir } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createServer } from 'vite';
import { launch } from './mcp/browser-protocol.mjs';
import { isObject, requireObject } from './browser-check-data.mjs';
import { evaluationValue, expectText, findDomNode, targetInfos } from './chrome-check-data.mjs';

/** @typedef {import('../src/adapters/chrome/capture.ts').ChromeDebuggerClient} ChromeDebuggerClient */
/** @typedef {import('../src/core/model.ts').SemanticNode} SemanticNode */

const { values } = parseArgs({ options: { 'chrome-binary': { type: 'string' }, extension: { type: 'boolean', default: false }, selection: { type: 'boolean', default: false } } });
const binary = values['chrome-binary'] ?? process.env.CHROME_BINARY;
const fixture = await readFile('tests/manual/chrome-iframe-quality.html', 'utf8');
const source = await createServer({ configFile: false, server: { middlewareMode: true, ws: false, hmr: false }, optimizeDeps: { noDiscovery: true, include: [] } });
const { createFrameCapturer } = /** @type {typeof import('../src/adapters/chrome/capture-frames.ts')} */ (
  await source.ssrLoadModule('/src/adapters/chrome/capture-frames.ts'));
const { prepareExport, COMPRESSION_LEVELS } = /** @type {typeof import('../src/core/index.ts')} */ (
  await source.ssrLoadModule('/src/core/index.ts'));
let sameOrigin = '', crossOrigin = '';
const http = httpServer((request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (request.url === '/child') response.end(`<title>Embedded form</title><h2>Child content</h2><input aria-label="Email" value="synthetic@example.test"><input type="password" value="synthetic-password-never-export"><iframe title="Nested document" src="${sameOrigin}/leaf"></iframe>`);
  else if (request.url === '/leaf') response.end('<title>Leaf</title><h3>Leaf content</h3><a href="/resource">Resource</a>');
  else if (request.url === '/technical') response.end('<h3>Technical content must not be captured</h3>');
  else response.end(fixture.replaceAll('__SAME_ORIGIN__', sameOrigin).replaceAll('__CROSS_ORIGIN__', crossOrigin));
});
let profile;
/** @type {Awaited<ReturnType<typeof launch>> | undefined} */
let runtime;
try {
  await new Promise((done, reject) => { http.once('error', reject); http.listen(0, '127.0.0.1', () => done(undefined)); });
  const address = http.address();
  assert.ok(address && typeof address === 'object', 'Fixture server did not bind to a TCP port');
  sameOrigin = `http://127.0.0.1:${address.port}`;
  crossOrigin = `http://localhost:${address.port}`;
  profile = await mkdtemp(resolve(tmpdir(), 'page-as-context-iframe-'));
  runtime = await launch('chrome', profile, binary, { detailedErrors: true, sitePerProcess: true, chromeExtensionDebugging: values.extension });
  const { protocol } = runtime;
  /** @type {Set<Parameters<ChromeDebuggerClient['onEvent']>[0]>} */
  const listeners = new Set();
  /** @type {Set<Parameters<ChromeDebuggerClient['onDetach']>[0]>} */
  const detachers = new Set();
  /** @type {string | undefined} */
  let rootSession;
  let oopifs = 0;
  protocol.onEvent((method, params, sessionId) => {
    if (!sessionId) return;
    if (method === 'Target.attachedToTarget' && isObject(params) && isObject(params.targetInfo) && params.targetInfo.type === 'iframe') oopifs++;
    for (const listener of listeners) listener({ tabId: 42, ...(sessionId !== rootSession ? { sessionId } : {}) }, method, params);
  });
  /**
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @param {string} [sessionId]
   */
  const command = async (method, params, sessionId) => requireObject(await protocol.send(method, params, sessionId), `${method} result`);
  /** @param {string} targetId */
  const attach = async targetId => expectText((await command('Target.attachToTarget', { targetId, flatten: true })).sessionId, 'CDP session ID');
  /** @param {Record<string, unknown>} [filter] */
  const targetsFor = async filter => targetInfos(await command('Target.getTargets', filter));
  const version = (await command('Browser.getVersion')).product;
  const targetId = expectText((await command('Target.createTarget', { url: sameOrigin })).targetId, 'fixture target ID');
  const loadingSession = await attach(targetId);
  let fixtureReady = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    const state = await command('Runtime.evaluate', { expression: 'document.readyState + location.href', returnByValue: true }, loadingSession);
    if (evaluationValue(state) === `complete${sameOrigin}/`) { fixtureReady = true; break; }
    await new Promise(done => setTimeout(done, 100));
  }
  await command('Target.detachFromTarget', { sessionId: loadingSession });
  assert.ok(fixtureReady, 'Chrome did not finish loading the iframe fixture');
  /** @type {ChromeDebuggerClient} */
  const client = {
    attach(_target, _version, done) {
      attach(targetId).then(sessionId => { rootSession = sessionId; done(); }, error => done(error.message));
    },
    sendCommand(target, method, done, params) {
      command(method, params, target.sessionId ?? rootSession).then(result => done(result), error => done(undefined, error.message));
    },
    detach(_target, done) { command('Target.detachFromTarget', { sessionId: rootSession }).then(() => done(), error => done(error.message)); },
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    onDetach(listener) { detachers.add(listener); return () => detachers.delete(listener); },
  };
  const capture = createFrameCapturer(client);
  if (values.selection) {
    const token = '11111111-2222-4333-8444-555555555555';
    const attribute = `data-cac-selection-${token}`;
    /** @param {string} expression */
    const seed = async expression => {
      const session = await attach(targetId);
      try {
        const response = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, session);
        assert.ok(!response.exceptionDetails, JSON.stringify(response.exceptionDetails));
      } finally { await command('Target.detachFromTarget', { sessionId: session }); }
    };
    await seed(`(() => {
      const block = document.createElement('div'); block.id = 'selection-fixture';
      block.innerHTML = '<h2>Selected heading</h2><p>Selected prose</p><input aria-label="Selected input" value="selected value"><input type="password" value="selection-password-never-export"><div id="selection-shadow"></div><iframe title="Selected frame" src="${sameOrigin}/leaf"></iframe>';
      document.body.append(block); block.setAttribute('${attribute}', '');
      const shadow = block.querySelector('#selection-shadow').attachShadow({mode:'open'});
      shadow.innerHTML = '<p>Selected shadow text</p><slot></slot>';
      const slot = document.createElement('b'); slot.textContent = 'Selected slot text'; block.querySelector('#selection-shadow').append(slot);
      return new Promise(resolve => block.querySelector('iframe').addEventListener('load', resolve, {once:true}));
    })()`);
    for (const style of ['', 'display:contents']) {
      await seed(`document.querySelector('#selection-fixture').style.cssText = ${JSON.stringify(style)}`);
      const result = await capture(42, token);
      assert.ok(result.ok, JSON.stringify(result));
      const json = JSON.stringify(result);
      for (const text of ['Selected heading', 'Selected prose', 'Selected input', 'selected value', 'Selected shadow text', 'Selected slot text', 'Leaf content']) assert.ok(json.includes(text), `Missing ${text}: ${json}`);
      for (const text of ['Parent text', 'Child content', 'Technical content', 'selection-password-never-export', 'backendDOMNodeId']) assert.ok(!json.includes(text), `Outside/private content: ${text}`);
      assert.equal(result.warnings, undefined, JSON.stringify(result));
    }
    await seed(`document.querySelector('#selection-fixture').removeAttribute('${attribute}'); document.querySelector('#selection-fixture iframe').setAttribute('${attribute}', '')`);
    const frameSelection = await capture(42, token);
    assert.equal(frameSelection.ok, true, JSON.stringify(frameSelection));
    assert.ok(JSON.stringify(frameSelection).includes('Leaf content'));
    assert.ok(!JSON.stringify(frameSelection).includes('Selected prose'));
    await seed(`document.querySelector('#selection-fixture').remove()`);
    const missing = await capture(42, token);
    assert.equal(missing.ok, false);
    console.log('Selected block: ignored wrapper, display:contents, shadow, slot, iframe, password omission, missing target passed');
  }
  let expected;
  for (let run = 0; run < 3; run++) {
    const result = await capture(42);
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(result.warnings, undefined, JSON.stringify(result));
    /** @type {SemanticNode[]} */
    const nodes = [];
    /** @param {SemanticNode} node */
    const visit = node => { nodes.push(node); node.children.forEach(visit); };
    visit(result.tree.root);
    assert.equal(nodes.filter(node => node.role === 'embedded-document').length, 6);
    assert.ok(nodes.some(node => node.name === 'Child content'));
    assert.ok(nodes.some(node => node.name === 'Leaf content'));
    const json = JSON.stringify(result);
    assert.ok(!json.includes('Technical content must not be captured'));
    assert.ok(!json.includes('synthetic-password-never-export'));
    assert.ok(!json.includes('backendDOMNodeId'));
    for (const level of COMPRESSION_LEVELS) {
      for (const format of /** @type {const} */ (['semantic-text', 'markdown'])) {
        /** @type {string} */
        const content = prepareExport(result.tree, level, format, false).serialized.content;
        assert.ok(content.includes('Child content'));
        assert.ok(!content.includes('synthetic-password-never-export'));
        assert.ok(!content.includes('Technical content must not be captured'));
      }
    }
    if (expected) assert.deepEqual(result.tree, expected, 'Repeated capture changed its contents');
    expected = result.tree;
    assert.equal(listeners.size, 0); assert.equal(detachers.size, 0);
  }
  assert.ok(oopifs >= 2, 'No nested out-of-process targets were observed');
  if (values.extension) {
    const extensionId = expectText((await command('Extensions.loadUnpacked', { path: resolve('.output/chrome-mv3') })).id, 'Chrome extension ID');
    await command('Target.activateTarget', { targetId });
    const tabs = await targetsFor({ filter: [{ type: 'tab', exclude: false }, { exclude: true }] });
    const tabTarget = tabs.find(info => info.url === `${sameOrigin}/`);
    assert.ok(tabTarget, 'No tab target for the fixture');
    await command('Extensions.triggerAction', { id: extensionId, targetId: tabTarget.targetId });
    let popupTarget;
    for (let attempt = 0; attempt < 100; attempt++) {
      const targets = await targetsFor();
      popupTarget = targets.find(info => info.url === `chrome-extension://${extensionId}/popup.html`)?.targetId;
      if (popupTarget) break;
      await new Promise(done => setTimeout(done, 100));
    }
    assert.ok(popupTarget, 'The extension action did not create a popup');
    const popupSession = await attach(popupTarget);
    for (let attempt = 0; attempt < 100; attempt++) {
      const state = await command('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }, popupSession);
      if (evaluationValue(state) === 'complete') break;
      await new Promise(done => setTimeout(done, 100));
    }
    for (const format of ['semantic-text', 'markdown']) {
      const response = await command('Runtime.evaluate', {
        expression: `chrome.runtime.sendMessage(${JSON.stringify({ type: 'capture-active-tab', compression: 'compact', format, redactSensitiveData: false })})`,
        awaitPromise: true, returnByValue: true,
      }, popupSession);
      assert.ok(!response.exceptionDetails, JSON.stringify(response.exceptionDetails));
      const result = requireObject(evaluationValue(response), 'capture response');
      assert.ok(result.ok, JSON.stringify(result));
      assert.equal(result.warnings, undefined, JSON.stringify(result));
      const exported = requireObject(result.export, 'capture export');
      const content = expectText(requireObject(exported.serialized, 'serialized export').content, 'export content');
      assert.ok(content.includes('Child content'));
      assert.ok(!content.includes('Technical content must not be captured'));
      assert.ok(!content.includes('synthetic-password-never-export'));
      assert.equal(exported.characterCount, content.length);
    }
    if (values.selection) {
      const interaction = await attach(targetId);
      await command('Runtime.evaluate', { expression: `(() => { const block = document.createElement('article'); block.id = 'picker-workflow'; block.tabIndex = 0; block.style.padding = '16px'; block.innerHTML = '<h2>WORKFLOW_SELECTED</h2><p>WORKFLOW_PROSE</p><input type="password" value="WORKFLOW_SECRET">'; document.body.prepend(block); })()` }, interaction);
      await command('Target.detachFromTarget', { sessionId: interaction });
      const start = await command('Runtime.evaluate', { expression: `chrome.runtime.sendMessage({type:'element-picker-start-v1',compression:'compact',format:'semantic-text',redactSensitiveData:true})`, awaitPromise: true, returnByValue: true }, popupSession);
      assert.equal(requireObject(evaluationValue(start), 'picker start response').ok, true);
      await command('Runtime.evaluate', { expression: 'window.close()' }, popupSession).catch(() => {});
      const picking = await attach(targetId);
      const point = await command('Runtime.evaluate', { expression: `(() => { const rect = document.querySelector('#picker-workflow').getBoundingClientRect(); return {x:rect.left+4,y:rect.top+4}; })()`, returnByValue: true }, picking);
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await command('Input.dispatchMouseEvent', { type, ...requireObject(evaluationValue(point), 'pointer coordinates'), button: 'left', clickCount: 1 }, picking);
      const document = await command('DOM.getDocument', { depth: -1, pierce: true }, picking);
      const preview = findDomNode(document.root, 'preview');
      assert.ok(preview, 'Picker panel missing after popup closure');
      assert.ok(Array.isArray(preview.attributes) && !preview.attributes.includes('disabled'), 'Pointer selection did not enable Preview');
      const object = await command('DOM.resolveNode', { backendNodeId: preview.backendNodeId }, picking);
      await command('Runtime.callFunctionOn', { objectId: expectText(requireObject(object.object, 'resolved DOM object').objectId, 'DOM object ID'), functionDeclaration: 'function() { setTimeout(() => this.click(), 200); }' }, picking);
      await command('Target.detachFromTarget', { sessionId: picking });
      let editor;
      for (let attempt = 0; attempt < 100; attempt++) {
        const targets = await targetsFor();
        editor = targets.find(info => info.url.startsWith(`chrome-extension://${extensionId}/preview.html#`));
        if (editor) break;
        await new Promise(done => setTimeout(done, 100));
      }
      assert.ok(editor, 'No selected-block Preview tab was opened');
      const editing = await attach(editor.targetId);
      let content;
      for (let attempt = 0; attempt < 80; attempt++) {
        const result = await command('Runtime.evaluate', { expression: `({heading:document.querySelector('h1')?.textContent,content:document.querySelector('#context')?.value})`, returnByValue: true }, editing);
        content = requireObject(evaluationValue(result), 'Preview contents');
        if (content?.content) break;
        await new Promise(done => setTimeout(done, 100));
      }
      assert.ok(content, 'Preview did not return contents');
      assert.equal(content.heading, 'Selected element context');
      const selectedText = expectText(content.content, 'selected text');
      for (const text of ['WORKFLOW_SELECTED', 'WORKFLOW_PROSE']) assert.ok(selectedText.includes(text));
      for (const text of ['WORKFLOW_SECRET', 'Child content', 'Select parent', 'Preparing selection']) assert.ok(!selectedText.includes(text));
      await command('Target.detachFromTarget', { sessionId: editing });
      await command('Target.closeTarget', { targetId: editor.targetId });
      const downloadDirectory = resolve(profile, 'downloads');
      await mkdir(downloadDirectory);
      await command('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDirectory });
      await command('Browser.grantPermissions', { origin: sameOrigin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
      for (const action of ['copy', 'save']) {
        await command('Target.activateTarget', { targetId });
        await command('Extensions.triggerAction', { id: extensionId, targetId: tabTarget.targetId });
        let actionPopup;
        for (let attempt = 0; attempt < 80; attempt++) {
          actionPopup = (await targetsFor()).find(info => info.url === `chrome-extension://${extensionId}/popup.html`);
          if (actionPopup) break;
          await new Promise(done => setTimeout(done, 100));
        }
        assert.ok(actionPopup, 'Picker action popup missing');
        const launching = await attach(actionPopup.targetId);
        const started = await command('Runtime.evaluate', { expression: `chrome.runtime.sendMessage({type:'element-picker-start-v1',compression:'compact',format:'semantic-text',redactSensitiveData:true})`, awaitPromise: true, returnByValue: true }, launching);
        assert.equal(requireObject(evaluationValue(started), 'picker start response').ok, true);
        await command('Runtime.evaluate', { expression: 'window.close()' }, launching).catch(() => {});
        const selecting = await attach(targetId);
        await command('Runtime.evaluate', { expression: `document.querySelector('#picker-workflow').focus()` }, selecting);
        await command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'F2', code: 'F2', windowsVirtualKeyCode: 113 }, selecting);
        const tree = await command('DOM.getDocument', { depth: -1, pierce: true }, selecting);
        const selectedAction = findDomNode(tree.root, action);
        assert.ok(selectedAction, `Missing ${action} button`);
        assert.ok(Array.isArray(selectedAction.attributes) && !selectedAction.attributes.includes('disabled'));
        const resolved = await command('DOM.resolveNode', { backendNodeId: selectedAction.backendNodeId }, selecting);
        await command('Runtime.callFunctionOn', { objectId: expectText(requireObject(resolved.object, 'resolved DOM object').objectId, 'DOM object ID'), functionDeclaration: 'function() { setTimeout(() => this.click(), 200); }' }, selecting);
        await command('Target.detachFromTarget', { sessionId: selecting });
        let actual;
        if (action === 'copy') {
          await new Promise(done => setTimeout(done, 500));
          const reading = await attach(targetId);
          for (let attempt = 0; attempt < 80; attempt++) {
            const response = await command('Runtime.evaluate', { expression: 'navigator.clipboard.readText()', awaitPromise: true, returnByValue: true }, reading);
            actual = evaluationValue(response);
            if (typeof actual === 'string' && actual.includes('WORKFLOW_SELECTED')) break;
            await new Promise(done => setTimeout(done, 100));
          }
          await command('Target.detachFromTarget', { sessionId: reading });
          assert.ok(typeof actual === 'string' && actual.startsWith('<web_page>\n'), 'Clipboard boundaries missing');
        } else {
          for (let attempt = 0; attempt < 100; attempt++) {
            const files = (await readdir(downloadDirectory)).filter(name => name.endsWith('.txt'));
            const [file] = files;
            if (file) { actual = await readFile(resolve(downloadDirectory, file), 'utf8'); break; }
            await new Promise(done => setTimeout(done, 100));
          }
          assert.ok(actual && !actual.includes('<web_page>'), 'Saved file missing or contains clipboard boundaries');
        }
        assert.ok(typeof actual === 'string' && actual.includes('WORKFLOW_SELECTED') && actual.includes('WORKFLOW_PROSE'), `Missing selected content in ${action}`);
        assert.ok(!actual.includes('WORKFLOW_SECRET') && !actual.includes('Child content'), `Outside/private content in ${action}`);
      }
      console.log('Built picker direct actions: clipboard contents and saved UTF-8 file verified without opening an editor');
      console.log('Built picker workflow: action gesture → popup closure → pointer block selection → background AX capture → authenticated Preview passed');
    } else await command('Target.detachFromTarget', { sessionId: popupSession });
    console.log('Built extension: chrome.debugger → background → popup response passed for both formats');
  }
  console.log(JSON.stringify({ version, captures: 3, embeddedDocumentsPerCapture: 6, oopifSessionsObserved: oopifs, assertions: 'passed', transport: 'native CDP (not chrome.debugger extension API)' }, null, 2));
} finally {
  runtime?.protocol.close();
  try {
    await runtime?.stop();
  } finally {
    try { if (profile) await rm(profile, { recursive: true, force: true }); }
    finally {
      try { await new Promise(done => http.close(done)); } finally { await source.close(); }
    }
  }
}
