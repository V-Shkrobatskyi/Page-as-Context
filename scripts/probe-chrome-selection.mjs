// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
// Opt-in browser probe: production capture code, synthetic local page and extension.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'vite';
import { requireObject } from './browser-check-data.mjs';
import { evaluationValue, expectText, poll, targetInfos } from './chrome-check-data.mjs';
import { withChromeFixture } from './browser-probe-fixture.mjs';

const token = '11111111-2222-4333-8444-555555555555';
const html = `<section id="chosen">CHOSEN_CONTENT</section><section id="outside">OUTSIDE_CONTENT</section><script>
    const original = document.querySelectorAll.bind(document);
    document.querySelectorAll = selector => selector === '*' ? original('#outside') : original(selector);
    new MutationObserver(records => {
      for (const record of records) {
        const name = record.attributeName;
        if (name?.startsWith('data-cac-selection-') && !document.getElementById('outside').hasAttribute(name))
          document.getElementById('outside').setAttribute(name, '');
      }
    }).observe(document.documentElement, { attributes: true, subtree: true });
  </script>`;

await withChromeFixture(html, async ({ profile, extension, origin, startBrowser }) => {
  const pageUrl = `${origin}/`;
  const entry = resolve(profile, 'probe.ts');
  await writeFile(entry, `import { captureChromeAccessibilityTree } from ${JSON.stringify(resolve('src/adapters/chrome/capture.ts'))};
    globalThis.probeCapture = async () => {
      const [tab] = await chrome.tabs.query({ url: ${JSON.stringify(pageUrl)} });
      await chrome.scripting.executeScript({ target: {tabId: tab.id}, world: 'ISOLATED', func: token => {
        const root = document.getElementById('chosen');
        globalThis.__pageAsContextPicker = { token, root: () => root };
        root.setAttribute('data-cac-selection-' + token, '');
      }, args: [${JSON.stringify(token)}] });
      return captureChromeAccessibilityTree(tab.id, ${JSON.stringify(token)});
    };`);
  await build({ configFile: false, logLevel: 'silent', build: { lib: { entry, name: 'SelectionProbe', formats: ['iife'], fileName: () => 'probe.js' }, outDir: extension, emptyOutDir: false } });
  await writeFile(resolve(extension, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Selection security probe', version: '1.0',
    permissions: ['debugger', 'scripting', 'tabs'], host_permissions: ['http://127.0.0.1/*'], background: { service_worker: 'probe.js' } }));
  const protocol = await startBrowser();
  /**
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @param {string} [sessionId]
   */
  const send = async (method, params, sessionId) => requireObject(await protocol.send(method, params, sessionId), `${method} result`);
  const id = expectText((await send('Extensions.loadUnpacked', { path: extension })).id, 'probe extension ID');
  await send('Target.createTarget', { url: pageUrl });
  const worker = await poll(async () => targetInfos(await send('Target.getTargets'))
    .find(target => target.type === 'service_worker' && target.url.startsWith(`chrome-extension://${id}/`)), 'Selection probe service worker');
  const attachment = await send('Target.attachToTarget', { targetId: worker.targetId, flatten: true });
  const sessionId = expectText(attachment.sessionId, 'selection probe CDP session ID');
  await send('Runtime.runIfWaitingForDebugger', {}, sessionId);
  await poll(async () => evaluationValue(await send('Runtime.evaluate', {
    expression: 'typeof globalThis.probeCapture === "function"', returnByValue: true,
  }, sessionId)) === true, 'Selection capture fixture initialization');
  const response = await send('Runtime.evaluate', { expression: 'globalThis.probeCapture()', awaitPromise: true, returnByValue: true }, sessionId);
  const result = requireObject(evaluationValue(response), 'selection capture outcome');
  assert.equal(result.ok, true, JSON.stringify(result));
  const output = JSON.stringify(requireObject(result.tree, 'captured selection tree'));
  assert.ok(output.includes('CHOSEN_CONTENT'), output);
  assert.ok(!output.includes('OUTSIDE_CONTENT'), output);
  console.log('Chrome: retained selection captured; cloned marker and hostile page lookup ignored.');
});
