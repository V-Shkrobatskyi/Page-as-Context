// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
// Opt-in browser probe: production capture code, synthetic local page and extension.
import assert from 'node:assert/strict';
import { writeFile, cp, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'vite';
import { jsonObject, requireObject } from './browser-check-data.mjs';
import { evaluationValue, expectText, findDomNode, poll, targetInfos } from './chrome-check-data.mjs';
import { withChromeFixture } from './browser-probe-fixture.mjs';

const liveW3Schools = process.argv.includes('--w3schools');
const html = '<!doctype html><title>Picker regression</title><main><article><section><p id="chosen">CHOSEN_CONTENT</p></section></article><p id="outside">OUTSIDE_CONTENT</p></main>';

await withChromeFixture(html, async ({ profile, extension, origin, startBrowser }) => {
  const pageUrl = liveW3Schools ? 'https://www.w3schools.com/html/tryit.asp?filename=tryhtml_youtubeiframe' : `${origin}/`;
  await cp(resolve('.output/chrome-mv3'), extension, { recursive: true });
  const entry = resolve(profile, 'probe.ts');
  await writeFile(entry, `import { createPickerCoordinator } from ${JSON.stringify(resolve('src/element-picker-session.ts'))};
    import { installDiagnostics } from ${JSON.stringify(resolve('src/diagnostics/background.ts'))};
    installDiagnostics();
    const picker = createPickerCoordinator();
    globalThis.probeStart = () => picker.start({ compression: 'compact', format: 'semantic-text', redactSensitiveData: true });`);
  await build({ configFile: false, logLevel: 'silent', resolve: { alias: { '@': resolve('.') } }, define: { 'import.meta.env.BROWSER': JSON.stringify('chrome') }, build: { lib: { entry, name: 'PickerProbe', formats: ['iife'], fileName: () => 'probe.js' }, outDir: extension, emptyOutDir: false } });
  const manifest = jsonObject(await readFile(resolve(extension, 'manifest.json'), 'utf8'), 'Chrome manifest');
  const { permissions } = manifest;
  assert.ok(Array.isArray(permissions));
  manifest.permissions = [...permissions, 'tabs'];
  manifest.host_permissions = [liveW3Schools ? 'https://www.w3schools.com/*' : 'http://127.0.0.1/*'];
  requireObject(manifest.background, 'Chrome background entry').service_worker = 'probe.js';
  await writeFile(resolve(extension, 'manifest.json'), JSON.stringify(manifest));
  const protocol = await startBrowser();
  /**
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @param {string} [sessionId]
   */
  const send = async (method, params, sessionId) => requireObject(await protocol.send(method, params, sessionId), `${method} result`);
  /** @param {string} targetId */
  const attach = async targetId => expectText((await send('Target.attachToTarget', { targetId, flatten: true })).sessionId, 'CDP session ID');
  /**
   * @param {string} sessionId
   * @param {string} expression
   */
  const evaluate = async (sessionId, expression) => evaluationValue(await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId));
  const targets = async () => targetInfos(await send('Target.getTargets'));
  const id = expectText((await send('Extensions.loadUnpacked', { path: extension })).id, 'probe extension ID');
  const pageId = expectText((await send('Target.createTarget', { url: pageUrl })).targetId, 'fixture target ID');
  const worker = await poll(async () => (await targets()).find(target => target.type === 'service_worker' && target.url.startsWith(`chrome-extension://${id}/`)));
  const sessionId = await attach(worker.targetId);
  const pageSession = await attach(pageId);
  await poll(async () => await evaluate(sessionId, 'typeof globalThis.probeStart === "function"') === true);
  await send('Runtime.enable', {}, pageSession);
  await poll(async () => await evaluate(pageSession, 'document.readyState === "complete"') === true);
  const diagnosticsId = expectText((await send('Target.createTarget', { url: `chrome-extension://${id}/data-controls.html` })).targetId, 'diagnostics target ID');
  const diagnosticsSession = await attach(diagnosticsId);
  await poll(async () => await evaluate(diagnosticsSession, 'document.readyState === "complete"') === true);
  /**
   * @param {string} action
   * @param {Record<string, unknown>} [extra]
   */
  const requestHistory = async (action, extra = {}) => {
    const response = requireObject(await evaluate(diagnosticsSession, `chrome.runtime.sendMessage(${JSON.stringify({ type: 'diagnostics', action, ...extra })})`), 'diagnostics response');
    assert.equal(response.ok, true);
    return response;
  };
  const readHistory = async () => requireObject((await requestHistory('history-read')).history, 'capture history');
  const readEvents = async () => {
    const { events } = requireObject((await requestHistory('read', { includeLog: true })).report, 'diagnostics report');
    assert.ok(Array.isArray(events), 'Expected journal events in the opted-in report');
    return events.map((/** @type {unknown} */ event) => requireObject(event, 'diagnostics event'));
  };
  assert.deepEqual((await readHistory()).settings, { enabled: false, retentionDays: 60, maxMiB: 10 });
  await requestHistory('history-settings', { settings: { enabled: true, retentionDays: 365, maxMiB: 50 } });
  await requestHistory('level', { level: 'info' });
  await send('Target.activateTarget', { targetId: pageId });
  /** @param {string} selector */
  const click = async selector => {
    const { root } = await send('DOM.getDocument', { depth: -1, pierce: true }, pageSession);
    const node = findDomNode(root, liveW3Schools && selector === 'chosen' ? 'iframeResult' : selector);
    assert.ok(node, `Missing picker node ${selector}`);
    const { model } = await send('DOM.getBoxModel', { nodeId: node.nodeId }, pageSession);
    const { content } = requireObject(model, 'CDP element box model');
    assert.ok(Array.isArray(content));
    const [left, top, right, , , bottom] = content;
    assert.ok(typeof left === 'number' && typeof top === 'number' && typeof right === 'number' && typeof bottom === 'number');
    const x = (left + right) / 2, y = (top + bottom) / 2;
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, pageSession);
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, pageSession);
  };
  /** @param {number} parents */
  const select = async parents => {
    const started = requireObject(await evaluate(sessionId, 'globalThis.probeStart()'), 'picker start result');
    assert.equal(started.ok, true, JSON.stringify(started));
    await click('chosen');
    for (let index = 0; index < parents; index++) await click('parent');
  };
  let completedCopies = 0;
  for (const parents of [0, 2]) {
    await select(parents);
    await click('copy');
    completedCopies++;
    await poll(async () => {
      const events = await readEvents();
      if (events.filter(event => event.code === 'clipboard-complete' && event.result === 'success').length < completedCopies) return false;
      const { root } = await send('DOM.getDocument', { depth: -1, pierce: true }, pageSession);
      return !findDomNode(root, 'copy');
    }, 'Copy and picker teardown');
    // A completed copy closes its selection session. Preview needs a fresh one.
    await select(parents);
    await click('preview');
    const preview = await poll(async () => (await targets()).find(target => target.url.startsWith(`chrome-extension://${id}/preview.html`)));
    const previewSession = await attach(preview.targetId);
    const content = await poll(async () => {
      const value = await evaluate(previewSession, 'document.querySelector("#context")?.value');
      return typeof value === 'string' ? value : '';
    });
    if (!liveW3Schools) { assert.ok(content.includes('CHOSEN_CONTENT')); assert.ok(!content.includes('OUTSIDE_CONTENT')); } else assert.ok(content.length > 100);
    await send('Target.closeTarget', { targetId: preview.targetId });
    await send('Target.activateTarget', { targetId: pageId });
    console.log(`Chrome picker: Copy and Preview passed after ${parents} parent selections.`);
  }
  const history = await readHistory();
  assert.equal(history.count, 4);
  assert.ok(Array.isArray(history.entries) && history.entries.length === history.count);
  const entries = history.entries.map((/** @type {unknown} */ entry) => requireObject(entry, 'capture history entry'));
  assert.ok(entries.every(entry => entry.scope === 'selection' && entry.selectedElementTag && entry.sourceUrl === pageUrl && entry.browser && entry.capturedAt));
  const { version } = jsonObject(await readFile(resolve('package.json'), 'utf8'), 'package.json');
  assert.ok(entries.every(entry => entry.extensionVersion === version && entry.exportSettings === '/5/d'));
  const json = expectText((await requestHistory('history-export', { destination: 'copy' })).json, 'history export');
  assert.ok(!json.includes('CHOSEN_CONTENT') && !json.includes('OUTSIDE_CONTENT'));
  assert.ok(!(await readEvents()).some(event => JSON.stringify(event).includes(pageUrl)));
  await requestHistory('history-clear');
  assert.equal((await readHistory()).count, 0);
  console.log('Chrome capture history: opt-in, metadata-only persistence, export and clear passed.');
  for (const settings of [
    { allowlistEnabled: false, allowed: [], blocked: [new URL(pageUrl).origin + '/'] },
    { allowlistEnabled: true, allowed: [], blocked: [] },
  ]) {
    await requestHistory('sources-save', { settings });
    assert.deepEqual((await requestHistory('sources-read')).settings, { ...settings, blocked: settings.blocked.map(site => site.replace(/\/$/u, '')) });
    const blocked = requireObject(await evaluate(sessionId, 'globalThis.probeStart()'), 'blocked picker response');
    assert.equal(blocked.ok, false);
    const message = expectText(requireObject(blocked.error, 'picker error').message, 'picker error message');
    assert.ok(message.includes('personal site settings'));
  }
  await requestHistory('sources-save', { settings: { allowlistEnabled: false, allowed: [], blocked: [] } });
  console.log('Chrome personal sources: persisted deny list and enabled-empty allowlist block picker capture.');
});
