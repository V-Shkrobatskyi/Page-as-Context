// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only

import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, mkdir, writeFile } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'vite';
import { jsonObject, requireObject } from './browser-check-data.mjs';
import { Protocol } from './mcp/browser-protocol.mjs';

/** @typedef {'firefox' | 'chrome'} BrowserTarget */
/** @typedef {(expression: string) => Promise<unknown>} EvaluateScript */
/** @typedef {{ profile: string, format: string, exportMs: number, characters: number, reductionRatio: number }} ExportSample */
/** @typedef {{ rows: number, repetition: number, captureMs: number, totalMs: number, nodes: number, payloadBytes: number, exports: ExportSample[] }} CaptureSample */
/**
 * @typedef {object} DesktopReport
 * @property {BrowserTarget} target
 * @property {string} version
 * @property {boolean} quality
 * @property {boolean} updates
 * @property {CaptureSample[]} samples
 * @property {string[]} limitations
 * @property {Record<string, unknown>} [extensionBoundary]
 * @property {number | null} [parentProcessRssBefore]
 * @property {number | null} [parentProcessRssAfter]
 * @property {string} [overflow]
 */

const { values: options } = parseArgs({ options: { targets: { type: 'string' }, report: { type: 'string' }, 'firefox-binary': { type: 'string' }, 'chrome-binary': { type: 'string' }, 'popup-layout': { type: 'string', default: 'desktop' } } });
const fixture = await readFile('tests/fixtures/quality/desktop-holdout.html', 'utf8');
const collector = await readFile('.output/firefox-mv3/dom-capture.js', 'utf8');
const firefoxManifest = jsonObject(await readFile('.output/firefox-mv3/manifest.json', 'utf8'), 'Firefox manifest');
const settings = requireObject(firefoxManifest.browser_specific_settings, 'Firefox browser settings');
const { id: geckoId } = requireObject(settings.gecko, 'Gecko settings');
assert.ok(typeof geckoId === 'string' && geckoId.length > 0);
const firefoxExtensionId = geckoId;
assert.ok(['desktop', 'android'].includes(options['popup-layout']), 'Unknown popup layout');
const popupAssets = '.output/firefox-mv3/assets';
const popupCssName = (await readdir(popupAssets)).find((name) => name.startsWith('popup-') && name.endsWith('.css'));
assert.ok(popupCssName, 'Firefox build is missing its popup stylesheet');
const popupCss = await readFile(`${popupAssets}/${popupCssName}`, 'utf8');
const fixtureExtensionUuid = '11111111-2222-4333-8444-555555555555';
const downloadFixtureId = 'download-lifetime-probe@example.test';
const downloadFixtureUuid = '22222222-3333-4444-8555-666666666666';
const source = await createServer({ configFile: false, server: { middlewareMode: true, ws: false, hmr: false }, optimizeDeps: { noDiscovery: true, include: [] } });
const { normalizeChromeAxTree } = await source.ssrLoadModule('/src/adapters/chrome/normalize-ax.ts');
const { prepareExport, COMPRESSION_LEVELS } = await source.ssrLoadModule('/src/core/index.ts');
const { assertDesktopQuality, assertDesktopUpdate, updateDesktopFixture, flattenWithAncestors } = await source.ssrLoadModule('/tests/helpers/desktop-quality.ts');
const { contextDownloadOptions } = await source.ssrLoadModule('/src/download-context.ts');
const http = httpServer((_request, response) => { response.setHeader('Content-Type', 'text/html; charset=utf-8'); response.end(fixture); });
try {
  await new Promise((resolve, reject) => { http.once('error', reject); http.listen(0, '127.0.0.1', () => resolve(undefined)); });
} catch (error) { await source.close(); throw error; }
const address = http.address();
assert.ok(address && typeof address === 'object', 'Fixture server did not bind to a TCP port');
const url = `http://127.0.0.1:${address.port}/`;
/** @type {DesktopReport[]} */
const reports = [];
const platforms = process.platform === 'darwin'
  ? { firefox: '/Applications/Firefox.app/Contents/MacOS/firefox', chrome: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' }
  : { firefox: 'firefox', chrome: 'google-chrome' };

/**
 * @param {unknown} value
 * @param {string} name
 */
function expectString(value, name) {
  assert.ok(typeof value === 'string', `Expected ${name} to be a string`);
  return value;
}

/**
 * @param {EvaluateScript} evaluate
 * @param {string} expression
 */
async function evaluateJson(evaluate, expression) {
  return JSON.parse(expectString(await evaluate(expression), 'browser JSON response'));
}

/** @param {BrowserTarget} target */
async function launch(target) {
  const profile = await mkdtemp(resolve(tmpdir(), `page-as-context-${target}-`));
  const downloadsDirectory = resolve(profile, 'downloads');
  await mkdir(downloadsDirectory);
  const binary = options[`${target}-binary`] ?? process.env[`${target.toUpperCase()}_BINARY`] ?? platforms[target];
  const flags = target === 'firefox'
    ? ['--headless', '--no-remote', '--remote-allow-system-access', '--profile', profile, '--remote-debugging-port', '0', 'about:blank']
    : ['--headless=new', `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', 'about:blank'];
  if (target === 'firefox') await writeFile(resolve(profile, 'user.js'), [
    'user_pref("app.update.enabled", false);',
    'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
    'user_pref("toolkit.telemetry.enabled", false);',
    'user_pref("browser.download.folderList", 2);',
    'user_pref("browser.download.useDownloadDir", true);',
    `user_pref("browser.download.dir", ${JSON.stringify(downloadsDirectory)});`,
    `user_pref("extensions.webextensions.uuids", ${JSON.stringify(JSON.stringify({ [firefoxExtensionId]: fixtureExtensionUuid, [downloadFixtureId]: downloadFixtureUuid }))});`,
  ].join('\n'));
  const child = spawn(binary, flags, { stdio: ['ignore', 'pipe', 'pipe'],
    ...(target === 'firefox' ? { env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' } } : {}) });
  const { promise: closed, resolve: onClose } = Promise.withResolvers();
  let didClose = false;
  child.once('close', () => { didClose = true; onClose(undefined); });
  const stop = async () => {
    if (!didClose) {
      child.kill('SIGTERM');
      const deadline = new AbortController();
      const waitForClose = () => Promise.race([closed.then(() => true), delay(5000, false, { signal: deadline.signal })]);
      try {
        if (!await waitForClose()) {
          child.kill('SIGKILL');
          if (!await waitForClose()) throw new Error(`${target} did not close after being stopped.`);
        }
      } finally { deadline.abort(); }
    }
    await rm(profile, { recursive: true, force: true });
  };
  try {
    /** @type {Promise<string>} */
    const started = new Promise((resolve, reject) => {
      let text = '';
      const timer = setTimeout(() => reject(new Error(`${target} did not start its automation endpoint: ${text.slice(-1500)}`)), 20_000);
      /** @param {Error} error */
      const fail = (error) => { clearTimeout(timer); reject(error); };
      child.once('error', fail);
      child.once('exit', (code) => fail(new Error(`${target} exited during startup (${code}): ${text.slice(-1500)}`)));
      /** @param {Buffer} buffer */
      const data = (buffer) => {
        text = (text + buffer.toString()).slice(-8000);
        const match = text.match(target === 'firefox' ? /WebDriver BiDi listening on (ws:\/\/[^\s]+)/u : /DevTools listening on (ws:\/\/[^\s]+)/u);
        if (match?.[1]) { clearTimeout(timer); resolve(match[1]); }
      };
      child.stdout.on('data', data); child.stderr.on('data', data);
    });
    const endpoint = await started;
    const { pid } = child;
    assert.ok(pid, 'Browser started without a process ID');
    const protocol = await Protocol.connect(target === 'firefox' ? `${endpoint.replace(/\/$/u, '')}/session` : endpoint, { detailedErrors: true });
    return { protocol, stop, pid, downloadsDirectory };
  } catch (error) { await stop(); throw error; }
}

/** @param {number} pid */
const rss = async (pid) => {
  try { const { stdout } = await promisify(execFile)('ps', ['-o', 'rss=', '-p', String(pid)]); return Number(stdout.trim()) * 1024; }
  catch { return null; }
};

try {
  for (const target of (options.targets ?? process.env.DESKTOP_TARGETS ?? 'firefox,chrome').split(',')) {
    assert.ok(target === 'firefox' || target === 'chrome', 'Unknown Desktop target');
    const browser = await launch(target);
    const protocol = browser.protocol;
    try {
      /** @type {EvaluateScript} */
      let evaluate;
      let capture, version, extensionSmoke;
      /**
       * @param {string} method
       * @param {Record<string, unknown>} [params]
       * @param {string} [sessionId]
       */
      const request = async (method, params, sessionId) => requireObject(await protocol.send(method, params, sessionId), `${method} result`);
      if (target === 'firefox') {
        const session = await request('session.new', { capabilities: { alwaysMatch: {} } });
        version = requireObject(session.capabilities, 'Firefox capabilities').browserVersion;
        const createTab = async () => expectString((await request('browsingContext.create', { type: 'tab' })).context, 'Firefox browsing context');
        const context = await createTab();
        /**
         * @param {string} expression
         * @param {Record<string, unknown>} target
         */
        const evaluateGecko = async (expression, target) => {
          const response = await request('script.evaluate', { expression, target, awaitPromise: true });
          if (response.type !== 'success') {
            const exception = response.exceptionDetails;
            const text = exception && typeof exception === 'object' && 'text' in exception && typeof exception.text === 'string'
              ? exception.text.replace(/(?:data|blob):\S+/g, '[export URL]') : 'unknown error';
            throw new Error(`Firefox script failed: ${text}`);
          }
          return requireObject(response.result, 'Firefox evaluation result').value;
        };
        await request('browsingContext.navigate', { context, url, wait: 'complete' });
        extensionSmoke = async () => {
          const { extension } = await request('webExtension.install', { extensionData: { type: 'path', path: resolve('.output/firefox-mv3') } });
          assert.equal(extension, firefoxExtensionId);
          const popupUrl = `moz-extension://${fixtureExtensionUuid}/popup.html`;
          let popup = await createTab();
          /** @type {EvaluateScript} */
          const extensionEvaluate = expression => evaluateGecko(expression, { context: popup });
          await request('browsingContext.navigate', { context: popup, url: popupUrl, wait: 'complete' });
          assert.equal(await extensionEvaluate('browser.runtime.id'), extension);
          assert.equal(await extensionEvaluate('typeof browser.scripting.executeScript'), 'function');
          await extensionEvaluate('browser.storage.local.set({ desktopQualityProbe: "synthetic-setting" })');
          await request('browsingContext.activate', { context });
          const denied = await evaluateJson(extensionEvaluate, `(async () => {
            const own = await browser.tabs.getCurrent();
            const [page] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
            if (!page || page.id === own.id) throw new Error('Fixture tab is not active');
            let injectionDenied = false;
            try { await browser.scripting.executeScript({ target: { tabId: page.id, frameIds: [0] }, files: ['/dom-capture.js'], world: 'ISOLATED' }); }
            catch (error) { injectionDenied = /permission|not allowed|cannot access|restricted|access denied/i.test(error.message); }
            const message = await browser.runtime.sendMessage({ type: 'capture-active-tab', compression: 'compact', format: 'semantic-text', redactSensitiveData: true });
            return JSON.stringify({ injectionDenied, tabDocumentSenderRejected: message === undefined });
          })()`);
          assert.deepEqual(denied, { injectionDenied: true, tabDocumentSenderRejected: true });
          await extensionEvaluate('browser.runtime.reload()');
          try { await request('browsingContext.close', { context: popup }); } catch { /* Reload may already close the extension document. */ }
          popup = await createTab();
          let restored = false;
          let reloadError;
          for (let attempt = 0; attempt < 30 && !restored; attempt++) {
            try {
              await request('browsingContext.navigate', { context: popup, url: popupUrl, wait: 'complete' });
              restored = await extensionEvaluate('(async () => (await browser.storage.local.get("desktopQualityProbe")).desktopQualityProbe === "synthetic-setting")()') === true;
            } catch (error) { reloadError = error; }
            if (!restored) await new Promise((resolve) => setTimeout(resolve, 100));
          }
          assert.ok(restored, `Extension storage did not survive reload: ${reloadError instanceof Error ? reloadError.message : 'setting missing'}`);
          const viewports = [];
          const popupMarkup = await extensionEvaluate('document.querySelector("#app").innerHTML');
          for (const width of options['popup-layout'] === 'android' ? [280, 320, 376] : [376]) {
            const layout = await evaluateJson(evaluate, `(async () => {
              const frame = document.createElement('iframe');
              frame.style.cssText = 'width:${width}px;height:600px;border:0';
              const loaded = new Promise(resolve => { frame.onload = resolve; });
              frame.srcdoc = ${JSON.stringify(`<style>${popupCss}</style>${popupMarkup}`)};
              document.body.append(frame);
              await loaded;
              const doc = frame.contentDocument;
              doc.body.dataset.platform = ${JSON.stringify(options['popup-layout'] === 'android' ? 'android' : 'desktop')};
              doc.querySelector('.feedback').hidden = false;
              doc.querySelector('.metrics').textContent = ${JSON.stringify(options['popup-layout'] === 'android' ? 'SyntheticLongMetric'.repeat(30) : '100 characters · ~25 tokens · 0 redactions')};
              if (${JSON.stringify(options['popup-layout'] === 'desktop')}) {
                doc.querySelector('.options-panel').open = true;
                doc.querySelector('#save-settings').hidden = false;
                doc.querySelector('.status').textContent = 'Settings saved for future popup openings.';
                doc.querySelector('.metrics').textContent = '';
              }
              const layout = { height: doc.querySelector('.popup').getBoundingClientRect().height, viewportHeight: frame.contentWindow.innerHeight, width: frame.contentWindow.innerWidth, scrollWidth: doc.documentElement.scrollWidth, buttonHeight: doc.querySelector('.primary-action').getBoundingClientRect().height, popupWidth: doc.querySelector('.popup').getBoundingClientRect().width, rangeHeight: doc.querySelector('input[type=range]').getBoundingClientRect().height };
              frame.remove();
              return JSON.stringify(layout);
            })()`);
            assert.ok(layout.scrollWidth <= layout.width, 'Popup overflows narrow viewport');
            if (options['popup-layout'] === 'android' && width < 376) assert.ok(layout.buttonHeight >= 44, 'Narrow viewport button is too small');
            if (options['popup-layout'] === 'desktop') {
              assert.ok(layout.height <= layout.viewportHeight, `Expanded desktop popup with unsaved preferences and saved-settings feedback exceeds the 600px height limit: ${layout.height}px`);
              assert.equal(layout.popupWidth, 360, 'Desktop popup width changed');
              assert.equal(layout.rangeHeight, 18, 'Desktop range uses mobile sizing');
              assert.ok(layout.buttonHeight < 44, 'Desktop button uses mobile sizing');
            }
            viewports.push(layout);
          }
          // WebDriver cannot provide trusted input in this privileged extension tab.
          // A fresh profile has no optional downloads grant; never modify the manifest to bypass it.
          const downloadsGranted = await extensionEvaluate('browser.permissions.contains({ permissions: ["downloads"] })');
          await request('browsingContext.navigate', { context: popup, url: `moz-extension://${fixtureExtensionUuid}/data-controls.html`, wait: 'complete' });
          const diagnostics = await evaluateJson(extensionEvaluate, `(async () => {
            const request = (action, extra = {}) => browser.runtime.sendMessage({ type: 'diagnostics', action, ...extra });
            const before = await request('read');
            if (!before.ok || before.report.policyState !== 'unmanaged' || !before.report.journal.available) throw new Error('Diagnostics or IndexedDB unavailable');
            await request('level', { level: 'info' });
            await request('event', { event: { code: 'capture-complete', result: 'error', reason: 'failed' } });
            const included = await request('read', { includeLog: true });
            if (!included.report.events?.length) throw new Error('Local event did not persist');
            const ordinary = await request('read');
            if (ordinary.report.events !== undefined) throw new Error('Report included journal without consent');
            const invalid = await request('event', { event: { code: 'capture-complete', result: 'error', url: 'https://synthetic-private.test' } });
            if (invalid.ok) throw new Error('Unapproved event field accepted');
            await request('clear');
            if ((await request('read')).report.journal.count !== 0) throw new Error('Journal clear failed');
            await request('level', { level: 'error' });
            const history = await request('history-read');
            if (!history.ok || history.history.settings.enabled || history.history.count !== 0) throw new Error('History must start off and empty');
            const settings = { enabled: true, retentionDays: 365, maxMiB: 50 };
            if (!(await request('history-settings', { settings })).ok) throw new Error('History settings save failed');
            const savedHistory = await request('history-read');
            if (JSON.stringify(savedHistory.history.settings) !== JSON.stringify(settings)) throw new Error('History settings did not persist');
            const exportedHistory = await request('history-export', { destination: 'copy' });
            if (!exportedHistory.ok || JSON.parse(exportedHistory.json).entries.length) throw new Error('History export failed');
            if (!(await request('history-clear')).ok) throw new Error('History clear failed');
            await request('history-settings', { settings: { enabled: false, retentionDays: 60, maxMiB: 10 } });
            const sourceDefaults = await request('sources-read');
            if (!sourceDefaults.ok || sourceDefaults.settings.allowlistEnabled || sourceDefaults.settings.blocked.length) throw new Error('Personal source defaults are not unrestricted');
            const sourceSettings = { allowlistEnabled: true, allowed: ['https://*.example.test'], blocked: ['https://private.example.test'] };
            if (!(await request('sources-save', { settings: sourceSettings })).ok) throw new Error('Personal source save failed');
            if (JSON.stringify((await request('sources-read')).settings) !== JSON.stringify(sourceSettings)) throw new Error('Personal sources did not persist');
            if ((await request('sources-save', { settings: { ...sourceSettings, blocked: ['https://private.test/path'] } })).ok) throw new Error('Invalid source pattern accepted');
            await request('sources-save', { settings: { allowlistEnabled: false, allowed: [], blocked: [] } });
            document.querySelector('#refresh').click();
            return JSON.stringify({ page: true, indexedDB: true, journalWriteReadClear: true, optInReportEvents: true, rejectsUnknownEventFields: true, captureHistorySettingsExportClear: true, personalSourcesSettings: true });
          })()`);
          for (let attempt = 0; attempt < 30; attempt++) {
            if (await extensionEvaluate('document.querySelector("#report").textContent.includes("reportVersion")')) break;
            await new Promise(resolve => setTimeout(resolve, 100));
          }
          assert.equal(await extensionEvaluate('document.querySelector("#include-log").checked'), false);
          if (options.report) {
            try {
              const screenshot = await request('browsingContext.captureScreenshot', { context: popup });
              await writeFile(options.report.replace(/\.json$/u, '') + '-diagnostics.png', Buffer.from(expectString(screenshot.data, 'screenshot data'), 'base64'));
              diagnostics.screenshot = 'saved';
            } catch (error) {
              if (!/unsupported operation.*privileged scope/u.test(String(error))) throw error;
              diagnostics.screenshot = 'unsupported-privileged-scope';
            }
          }
          await request('browsingContext.close', { context: popup });
          await request('webExtension.uninstall', { extension });

          // Isolate URL lifetime from optional-permission UX in a downloads-only fixture.
          // The production package and its permissions are left unchanged.
          const fixtureDirectory = resolve(browser.downloadsDirectory, 'download-fixture');
          await mkdir(fixtureDirectory);
          await writeFile(resolve(fixtureDirectory, 'manifest.json'), JSON.stringify({
            manifest_version: 3, name: 'Synthetic download lifetime probe', version: '1.0',
            permissions: ['downloads'],
            browser_specific_settings: { gecko: { id: downloadFixtureId, strict_min_version: '140.0', data_collection_permissions: { required: ['none'] } } },
          }));
          await writeFile(resolve(fixtureDirectory, 'download.html'), '<!doctype html><meta charset="utf-8"><title>Synthetic download probe</title>');
          await request('webExtension.install', { extensionData: { type: 'path', path: fixtureDirectory } });
          const downloadPage = `moz-extension://${downloadFixtureUuid}/download.html`;
          const openDownloadPage = async () => {
            popup = await createTab();
            await request('browsingContext.navigate', { context: popup, url: downloadPage, wait: 'complete' });
          };
          await openDownloadPage();
          const expiredBlob = await extensionEvaluate('URL.createObjectURL(new Blob(["Synthetic expired Blob"]))');
          await request('browsingContext.close', { context: popup });
          await openDownloadPage();
          const blobRejected = await extensionEvaluate(`(async () => {
            try {
              const id = await browser.downloads.download({ url: ${JSON.stringify(expiredBlob)}, filename: 'expired-blob.txt', saveAs: false });
              for (let attempt = 0; attempt < 50; attempt++) {
                const [item] = await browser.downloads.search({ id });
                if (item?.state === 'interrupted') return true;
                if (item?.state === 'complete') return false;
                await new Promise(resolve => setTimeout(resolve, 100));
              }
              return false;
            } catch { return true; }
          })()`);
          assert.equal(blobRejected, true, 'Expired document-owned Blob unexpectedly downloaded');

          const savedDownloads = [];
          for (const format of ['semantic-text', 'markdown']) {
            const content = 'Synthetic download context 🙂 ∑ ∞ & % , +\n'.repeat(2000);
            const fileUrl = await extensionEvaluate(`URL.createObjectURL(new Blob([${JSON.stringify(content)}], { type: 'text/plain;charset=utf-8' }))`);
            const owner = popup;
            // Keep the save document alive while a separate initiating popup closes.
            await openDownloadPage();
            await request('browsingContext.close', { context: popup });
            popup = owner;
            const options = contextDownloadOptions(expectString(fileUrl, 'download Blob URL'), format);
            const id = await extensionEvaluate(`browser.downloads.download(${JSON.stringify({ ...options, saveAs: false })})`);
            assert.ok(Number.isInteger(id));
            let completed = false;
            for (let attempt = 0; attempt < 100 && !completed; attempt++) {
              const items = await evaluateJson(extensionEvaluate, `browser.downloads.search({ id: ${id} }).then(items => JSON.stringify(items.map(item => ({ state: item.state, error: item.error }))))`);
              assert.ok(!items[0]?.error, 'Synthetic save-document download was interrupted');
              completed = items[0]?.state === 'complete';
              if (!completed) await new Promise(resolve => setTimeout(resolve, 100));
            }
            assert.ok(completed, 'Save-document download did not finish after popup closure');
            const bytes = await readFile(resolve(browser.downloadsDirectory, options.filename));
            assert.equal(bytes.toString('utf8'), content);
            await extensionEvaluate(`URL.revokeObjectURL(${JSON.stringify(fileUrl)})`);
            savedDownloads.push({ format, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), completedAfterPopupClose: true });
          }
          await request('browsingContext.close', { context: popup });
          await request('webExtension.uninstall', { extension: downloadFixtureId });
          return { temporaryInstall: true, popupDocument: true, diagnostics, missingActiveTabGrant: 'injection-rejected', tabDocumentSenderRejected: true, reloadAndStorage: true, popupLayout: options['popup-layout'], viewports, optionalDownloadsGranted: downloadsGranted, downloadsProbe: 'save-document-blob-in-isolated-downloads-fixture', expiredBlobRejected: blobRejected, savedDownloads };
        };
        evaluate = expression => evaluateGecko(expression, { context, sandbox: 'page-as-context-quality' });
        capture = async () => {
          const measured = await evaluateJson(evaluate, `(() => {
            let passwordReads = 0;
            for (const input of document.querySelectorAll('input[type="password"]')) Object.defineProperty(input, 'value', { configurable: true, get() { passwordReads++; throw new Error('Password read'); } });
            const start = performance.now();
            const result = eval(${JSON.stringify(collector)});
            return JSON.stringify({ result, captureMs: performance.now() - start, passwordReads });
          })()`);
          assert.equal(measured.passwordReads, 0);
          return measured;
        };
      } else {
        version = expectString((await request('Browser.getVersion')).product, 'Chrome browser version');
        const { targetId } = await request('Target.createTarget', { url: 'about:blank' });
        assert.ok(typeof targetId === 'string', 'Chrome did not return a target ID');
        const { sessionId } = await request('Target.attachToTarget', { targetId, flatten: true });
        assert.ok(typeof sessionId === 'string', 'Chrome did not return an automation session ID');
        /**
         * @param {string} method
         * @param {Record<string, unknown>} [params]
         */
        const send = (method, params) => request(method, params, sessionId);
        evaluate = async (expression) => {
          const response = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
          assert.equal(response.exceptionDetails, undefined, 'Chromium script failed');
          return requireObject(response.result, 'Chrome evaluation result').value;
        };
        await send('Page.navigate', { url });
        let ready = false;
        for (let attempt = 0; attempt < 100 && !ready; attempt++) {
          try { ready = await evaluate('document.readyState === "complete" && document.title === "Desktop semantic holdout"') === true; }
          catch { /* Navigation can briefly replace the evaluation context. */ }
          if (!ready) await new Promise((resolve) => setTimeout(resolve, 100));
        }
        assert.ok(ready, 'Chromium fixture did not finish loading');
        capture = async () => {
          const start = performance.now();
          await send('Accessibility.enable');
          let raw;
          try { raw = await send('Accessibility.getFullAXTree'); }
          finally { await send('Accessibility.disable'); }
          const result = normalizeChromeAxTree(raw);
          if (result.ok) { result.tree.title = 'Desktop semantic holdout'; result.tree.sourceUrl = url; }
          return { result, captureMs: performance.now() - start };
        };
      }
      assert.ok(typeof version === 'string', `${target} did not report a browser version`);
      /** @type {DesktopReport} */
      const report = { target, version, quality: false, updates: false, samples: [], limitations: ['Headless capture/semantics probe; extension toolbar grants, popup, clipboard, downloads and event-page lifetime require separate smoke tests.'] };
      const initial = await capture();
      assert.equal(initial.result.ok, true, `${target}: capture failed`);
      assertDesktopQuality(initial.result.tree);
      report.quality = true;
      await evaluate(updateDesktopFixture);
      const updated = await capture();
      assert.equal(updated.result.ok, true);
      assertDesktopUpdate(updated.result.tree);
      report.updates = true;
      if (extensionSmoke) report.extensionBoundary = await extensionSmoke();
      const rssBefore = await rss(browser.pid);
      for (const rows of [20, 200, 1000]) {
        await evaluate(`document.body.innerHTML = '<main><table><caption>Performance inventory</caption><tbody>' + Array.from({ length: ${rows} }, (_, i) => '<tr><th scope="row">Synthetic resource ' + i + '</th><td><button>Review resource configuration</button><input aria-label="Resource enabled" type="checkbox" checked></td></tr>').join('') + '</tbody></table></main>'`);
        await capture();
        for (let repetition = 0; repetition < 5; repetition++) {
          const start = performance.now();
          const measured = await capture();
          assert.equal(measured.result.ok, true, `${target}/${rows}: ${measured.result.error?.code}`);
          const tree = measured.result.tree;
          if (target === 'firefox') assert.ok(measured.captureMs < 2500, 'DOM capture exceeded the 2s budget plus measurement tolerance');
          const exports = [];
          for (const profile of COMPRESSION_LEVELS) for (const format of ['semantic-text', 'markdown']) {
            const exportStart = performance.now();
            const output = prepareExport(tree, profile, format, true);
            exports.push({ profile, format, exportMs: performance.now() - exportStart, characters: output.characterCount, reductionRatio: output.reductionRatio });
          }
          report.samples.push({ rows, repetition, captureMs: measured.captureMs, totalMs: performance.now() - start, nodes: flattenWithAncestors(tree.root).length, payloadBytes: Buffer.byteLength(JSON.stringify(measured.result)), exports });
        }
        console.log(`${target}: ${rows} rows, five measured captures and eight exports per capture passed`);
      }
      report.parentProcessRssBefore = rssBefore;
      report.parentProcessRssAfter = await rss(browser.pid);
      report.limitations.push('RSS samples cover only the automation parent process, excluding renderer/content processes; they are neither peak memory nor proof of no leaks. Timings include automation overhead and sequential Node export for all eight combinations.');
      if (target === 'firefox') {
        await evaluate(`document.body.innerHTML = '<main>' + '<p>Overflow sentinel</p>'.repeat(12000) + '</main>'`);
        const overflow = await capture();
        assert.deepEqual(overflow.result, { ok: false, error: { code: 'capture-limit', message: 'This page exceeds the capture limits.' } });
        report.overflow = 'capture-limit (no partial tree)';
        await evaluate(`document.body.innerHTML = '<main><button>Recovered action</button></main>'`);
        assert.equal((await capture()).result.ok, true, 'Collector failed to recover after overflow');
      }
      reports.push(report);
      console.log(`${target} ${version}: holdout semantics, privacy, hierarchy, SPA updates and performance passed`);
    } finally { protocol.close(); await browser.stop(); }
  }
  const reportPath = options.report ?? process.env.DESKTOP_REPORT;
  if (reportPath) {
    const path = resolve(reportPath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${JSON.stringify({ generatedAt: new Date().toISOString(), node: process.version, platform: process.platform, arch: process.arch, reports }, null, 2)}\n`);
    console.log(`Structural metrics written to ${path}`);
  }
} finally {
  try { await source.close(); } finally { await new Promise((resolve) => http.close(resolve)); }
}
