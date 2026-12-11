// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only

/** Opt-in isolated Desktop probe. Firefox uses a synthetic export to test the handoff. */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, cp, readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { build } from 'vite';
import { jsonObject, requireObject } from './browser-check-data.mjs';
import { evaluationValue, expectText, poll, targetInfos } from './chrome-check-data.mjs';
import { launch } from './mcp/browser-protocol.mjs';
import { closeBrowserFixture } from './browser-probe-fixture.mjs';

const firefox = process.argv.includes('--firefox');
const previewOnly = process.argv.includes('--preview-only');
const profile = await mkdtemp(resolve(tmpdir(), 'context-preview-'));
const downloads = resolve(profile, 'downloads');
const server = createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end('<title>Preview fixture</title><h1>Synthetic preview page</h1><p>token=synthetic-preview-secret</p><p>CLIENT_MARKER</p><p>ghp_abcdefghijklmnopqrstuvwxyz</p><p>https://example.test/?client_key=synthetic-custom-url-secret&amp;public=keep</p>'); });
/**
 * @param {unknown} value
 * @param {string} name
 */
function objectList(value, name) {
  assert.ok(Array.isArray(value), `Expected ${name} to be an array.`);
  return value.map((/** @type {unknown} */ item) => requireObject(item, `${name} entry`));
}
/** @type {Awaited<ReturnType<typeof launch>> | undefined} */
let runtime;
try {
  await mkdir(downloads);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(undefined)); });
  const address = server.address();
  assert.ok(address && typeof address === 'object', 'Fixture server did not bind to a TCP port');
  const fixture = `http://127.0.0.1:${address.port}/`;
  const extensionPath = resolve(profile, 'extension');
  const uuid = '11111111-2222-4333-8444-555555555555';
  if (firefox) {
    await cp('.output/firefox-mv3', extensionPath, { recursive: true });
    const manifest = jsonObject(await readFile(resolve(extensionPath, 'manifest.json'), 'utf8'), 'Firefox manifest');
    const settings = requireObject(manifest.browser_specific_settings, 'Firefox browser settings');
    const extensionId = expectText(requireObject(settings.gecko, 'Gecko settings').id, 'Firefox extension ID');
    await writeFile(resolve(profile, 'user.js'), [
      'user_pref("app.update.enabled", false);',
      'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
      'user_pref("browser.download.folderList", 2);',
      'user_pref("browser.download.useDownloadDir", true);',
      'user_pref("browser.download.alwaysOpenPanel", false);',
      'user_pref("browser.helperApps.neverAsk.saveToDisk", "application/json");',
      `user_pref("browser.download.dir", ${JSON.stringify(downloads)});`,
      `user_pref("extensions.webextensions.uuids", ${JSON.stringify(JSON.stringify({ [extensionId]: uuid }))});`,
    ].join('\n'));
    // Keep the production popup URL so its peer identity is checked by the receiver.
    const entry = resolve(profile, 'handoff.ts');
    await writeFile(entry, `import { openPreview } from ${JSON.stringify(resolve('src/preview-session.ts'))}; import { prepareExport } from ${JSON.stringify(resolve('src/core/export.ts'))}; import { loadRedactionSettings } from ${JSON.stringify(resolve('src/redaction-settings.ts'))}; globalThis.probeOpenPreview = openPreview; globalThis.probePrepare = async () => prepareExport({schemaVersion:1,root:{role:'text',name:'Synthetic preview page CLIENT_MARKER token=synthetic-preview-secret ghp_abcdefghijklmnopqrstuvwxyz https://example.test/?client_key=synthetic-custom-url-secret&public=keep',children:[]}},'compact','semantic-text',true,await loadRedactionSettings());`);
    await build({ configFile: false, logLevel: 'silent', define: { 'import.meta.env.BROWSER': JSON.stringify('firefox') },
      build: { lib: { entry, name: 'PreviewProbe', formats: ['iife'], fileName: () => 'probe-handoff.js' }, outDir: extensionPath, emptyOutDir: false } });
    const popup = resolve(extensionPath, 'popup.html');
    await writeFile(popup, (await readFile(popup, 'utf8')).replace('</body>', '<script src="probe-handoff.js"></script></body>'));
  }
  const binary = firefox ? process.env.FIREFOX_BINARY : process.env.CHROME_BINARY;
  runtime = await launch(firefox ? 'firefox' : 'chrome', profile, binary, { detailedErrors: true });
  const { protocol } = runtime;
  const send = protocol.send.bind(protocol);
  /**
   * @param {Record<string, unknown>} [query]
   */
  const chromeTargets = async query => targetInfos(requireObject(await send('Target.getTargets', query), 'CDP targets response'));
  /** @type {() => Promise<{ id: string, url: string }[]>} */
  let contexts;
  /** @type {(target: string, expression: string) => Promise<unknown>} */
  let evaluate;
  /**
   * @param {string} target
   * @param {string} expression
   */
  const evaluateText = async (target, expression) => expectText(await evaluate(target, expression), 'browser evaluation text');
  /**
   * @param {string} target
   * @param {string} expression
   */
  const evaluateObject = async (target, expression) => jsonObject(await evaluateText(target, expression), 'browser evaluation result');
  let previewPrefix;
  let openerId;
  /**
   * @param {string} popupId
   * @param {string} prefix
   */
  async function customize(popupId, prefix) {
    await poll(() => evaluate(popupId, '!!document.querySelector("#customize")'), 'Customize button');
    assert.equal(await evaluate(popupId, '!!document.querySelector("#customize").closest(".privacy-setting")'), true);
    await evaluate(popupId, 'document.querySelector("#customize").click(); "started"');
    const settings = await poll(async () => (await contexts()).find(tab => tab.url === `${prefix}/filters.html`), 'filter settings tab');
    await poll(() => evaluate(settings.id, 'document.querySelector("#add-rule")?.disabled === false'), 'filter settings initialization');
    assert.equal(await evaluate(settings.id, 'document.querySelectorAll(".builtin td:first-child input:checked").length'), 13,
      'Expected all default filters except the three opt-in hiding rules');
    assert.equal(await evaluate(settings.id, 'Array.from(document.querySelectorAll(".builtin select")).every(select=>select.disabled)'), true);
    const output = await evaluate(settings.id, `(()=>{
      document.querySelector('label[title="Enable GitHub tokens"] input').click();
      document.querySelector('#add-rule').click();
      const name=document.querySelector('.custom-rule input[type="text"]'); name.value='Client'; name.dispatchEvent(new Event('input'));
      const text=document.querySelector('.custom-rule textarea'); text.value='CLIENT_MARKER'; text.dispatchEvent(new Event('input'));
      document.querySelector('#test-panel').open=true;
      document.querySelector('#test-input').value='Private sample: CLIENT_MARKER client_marker ghp_abcdefghijklmnopqrstuvwxyz';
      document.querySelector('#test-filters').click();
      return document.querySelector('#test-output').value;
    })()`);
    const tester = await evaluateObject(settings.id, `(()=>{
      const select=document.querySelector('#test-rule');
      select.value=Array.from(select.options).find(option=>option.value.startsWith('custom:')).value;
      select.dispatchEvent(new Event('change'));
      document.querySelector('#test-input').value='CLIENT_MARKER token=synthetic-secret';
      document.querySelector('#test-selected').click();
      const isolated=document.querySelector('#test-output').value;
      const matches=document.querySelector('#test-matches').textContent;
      document.querySelector('#test-filters').click();
      const all=document.querySelector('#test-output').value;
      document.querySelector('#load-example').click(); document.querySelector('#test-selected').click();
      const example=document.querySelector('#test-output').value;
      document.querySelector('#load-near-miss').click();
      const nearInput=document.querySelector('#test-input').value;
      document.querySelector('#test-selected').click(); const near=document.querySelector('#test-output').value;
      select.value='builtin:sensitive-fields'; document.querySelector('#load-example').click(); document.querySelector('#test-selected').click();
      const field=document.querySelector('#test-output').value;
      document.querySelector('#test-field-label').value='Token'; document.querySelector('#test-input').value='eyJabcde.abcde.abcde';
      document.querySelector('#test-filters').click(); const overlapping=document.querySelector('#test-matches').textContent;
      return JSON.stringify({isolated,matches,all,example,nearInput,near,field,overlapping});
    })()`);
    assert.equal(tester.isolated, '[REDACTED] token=synthetic-secret');
    const matches = expectText(tester.matches, 'matched rules');
    assert.ok(matches.includes('Client') && !matches.includes('Assigned secrets'));
    assert.equal(tester.all, '[REDACTED] token=[REDACTED]');
    assert.equal(tester.example, '[REDACTED]');
    assert.equal(tester.near, tester.nearInput);
    assert.equal(tester.field, '[REDACTED]');
    const overlapping = expectText(tester.overlapping, 'overlapping rules');
    assert.ok(overlapping.includes('Sensitive field values') && overlapping.includes('JWTs'));
    const modes = await evaluateObject(settings.id, `(()=>{
      const text=document.querySelector('.custom-rule textarea');
      const label=document.querySelector('#test-field-label');
      const sample=document.querySelector('#test-input');
      const type=document.querySelector('.custom-rule .rule-type-value select');
      const choose=value=>{type.value=value;type.dispatchEvent(new Event('change'));};
      text.value='pass / private code'; text.dispatchEvent(new Event('input'));
      choose('fieldLabels'); label.value='Pass phrase'; sample.value='short value'; document.querySelector('#test-filters').click();
      const field=document.querySelector('#test-output').value;
      choose('text'); label.value=''; sample.value='pass and private code'; document.querySelector('#test-filters').click();
      const plain=document.querySelector('#test-output').value;
      text.value='CLIENT_MARKER'; text.dispatchEvent(new Event('input'));
      return JSON.stringify({field,plain});
    })()`);
    assert.equal(modes.field, '[REDACTED]');
    assert.equal(modes.plain, '[REDACTED] and [REDACTED]');
    const urlResult = await evaluate(settings.id, `(()=>{
      const states=Array.from(document.querySelectorAll('.builtin td:first-child input'), input=>input.checked);
      document.querySelectorAll('.builtin td:first-child input').forEach(input=>{if(input.checked)input.click();});
      document.querySelector('#add-rule').click();
      const name=document.querySelector('.custom-rule:last-child input[type=text]'); name.value='URL secrets'; name.dispatchEvent(new Event('input'));
      const text=document.querySelector('.custom-rule:last-child textarea'); text.value='client_key / private_token'; text.dispatchEvent(new Event('input'));
      const type=document.querySelector('.custom-rule:last-child .rule-type-value select'); type.value='urlParameters'; type.dispatchEvent(new Event('change'));
      document.querySelector('#test-input').value='https://example.test/client_key?client_key=abc&private_token=xyz&public=keep';
      document.querySelector('#test-filters').click(); const output=document.querySelector('#test-output').value;
      document.querySelectorAll('.builtin td:first-child input').forEach((input,index)=>{if(input.checked!==states[index])input.click();});
      return output;
    })()`);
    assert.equal(urlResult, 'https://example.test/client_key?client_key=[REDACTED]&private_token=[REDACTED]&public=keep');
    const caseResult = await evaluate(settings.id, `(()=>{
      const flag=document.querySelector('label[title="Case sensitive for AWS access keys"] input');
      flag.click();
      document.querySelector('#test-input').value='akia0123456789abcdef';
      document.querySelector('#test-filters').click();
      return document.querySelector('#test-output').value;
    })()`);
    assert.equal(caseResult, '[REDACTED]');
    const detectorResult = await evaluate(settings.id, `(()=>{
      const states=Array.from(document.querySelectorAll('.builtin td:first-child input'), input=>input.checked);
      document.querySelectorAll('.builtin td:first-child input').forEach(input=>{if(input.checked)input.click();});
      document.querySelector('label[title="Enable Authorization values"]').closest('tr').querySelector('[data-duplicate]').click();
      const text=document.querySelector('.custom-rule:last-child textarea'); text.value='CustomAuth'; text.dispatchEvent(new Event('input'));
      document.querySelector('#test-input').value='CustomAuth abcdefghijkl CustomAuth short';
      document.querySelector('#test-filters').click();
      const output=document.querySelector('#test-output').value;
      document.querySelectorAll('.builtin td:first-child input').forEach((input,index)=>{if(input.checked!==states[index])input.click();});
      return output;
    })()`);
    assert.equal(detectorResult, 'CustomAuth [REDACTED] CustomAuth short');
    await evaluate(settings.id, 'document.querySelector("#export-filters").click(); true');
    const downloaded = await poll(async () => {
      try { return await readFile(resolve(downloads, 'page-as-context-filters.json'), 'utf8'); }
      catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
        throw error;
      }
    }, 'downloaded filters file');
    const exported = jsonObject(downloaded, 'downloaded filters');
    const filters = objectList(exported.filters, 'exported filters');
    const ruleTypes = objectList(exported.availableRuleTypes, 'available rule types');
    assert.equal(exported.version, 13);
    assert.equal(ruleTypes.length, 17);
    assert.ok(ruleTypes.some(type => type.id === 'fieldWords' && type.scope === 'fields'));
    assert.ok(filters.every(filter => !('fieldLabels' in filter) && !('urlParameters' in filter)));
    assert.equal(await evaluate(settings.id, 'document.querySelectorAll("thead th").length'), 6);
    assert.equal(filters.filter(filter => filter.source === 'builtin').length, 16);
    assert.equal(filters.find(filter => filter.id === 'github')?.enabled, false);
    assert.equal(filters.find(filter => filter.id === 'aws')?.caseSensitive, false);
    assert.equal(filters.find(filter => filter.id === 'query-values')?.type, 'urlParameters');
    assert.equal(filters.find(filter => filter.name === 'URL secrets')?.type, 'urlParameters');
    assert.equal(filters.find(filter => filter.matchingRule === 'CustomAuth')?.type, 'authorization');
    assert.equal(filters.find(filter => filter.id === 'jwt')?.type, 'jwt');
    assert.ok(filters.every(filter => !('text' in filter)));
    const [firstFilter] = filters;
    const custom = filters.find(filter => filter.source === 'custom');
    assert.ok(firstFilter && custom, 'Expected a custom filter alongside built-in filters');
    assert.deepEqual(Object.keys(firstFilter), Object.keys(custom));
    custom.name = 'Imported client';
    const importedPath = resolve(profile, 'imported-filters.json');
    await writeFile(importedPath, JSON.stringify(exported));
    await evaluate(settings.id, 'globalThis.confirm=()=>true; true');
    if (firefox) {
      // Exercise native File.text and the real change handler; the OS picker remains manual.
      await evaluate(settings.id, `(()=>{const transfer=new DataTransfer(); transfer.items.add(new File([${JSON.stringify(JSON.stringify(exported))}],'imported-filters.json',{type:'application/json'})); const input=document.querySelector('#import-file'); input.files=transfer.files; input.dispatchEvent(new Event('change')); return true;})()`);
    } else {
      const sessionId = (await send('Target.attachToTarget', { targetId: settings.id, flatten: true })).sessionId;
      await send('Page.enable', {}, sessionId);
      await send('Page.setInterceptFileChooserDialog', { enabled: true }, sessionId);
      await evaluate(settings.id, 'document.querySelector("#show-import").click(); true');
      const { root } = await send('DOM.getDocument', {}, sessionId);
      const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '#import-file' }, sessionId);
      await send('DOM.setFileInputFiles', { nodeId, files: [importedPath] }, sessionId);
    }
    await poll(() => evaluate(settings.id, 'document.querySelector(".custom-rule input[type=text]")?.value === "Imported client"'), 'imported filter rows');
    const result = await evaluateObject(settings.id, `(async()=>{
      document.querySelector('#save-filters').click();
      for(let attempt=0;attempt<80;attempt++) { if(document.querySelector('#status').textContent.includes('Filters saved')) break; await new Promise(resolve=>setTimeout(resolve,50)); }
      const stored=await (globalThis.browser||globalThis.chrome).storage.local.get('redaction-filters-v1');
      return JSON.stringify({output:${JSON.stringify(output)},config:stored['redaction-filters-v1'],status:document.querySelector('#status').textContent,overflow:document.documentElement.scrollWidth>innerWidth});
    })()`);
    assert.equal(result.output, 'Private sample: [REDACTED] [REDACTED] ghp_abcdefghijklmnopqrstuvwxyz');
    const status = expectText(result.status, 'filter save status');
    assert.ok(status.includes('Filters saved'), status);
    const config = requireObject(result.config, 'saved filter configuration');
    const [clientRule, urlRule, authorizationRule] = objectList(config.customRules, 'saved custom rules');
    assert.ok(clientRule && urlRule && authorizationRule, 'Expected three saved custom rules');
    assert.equal(clientRule.name, 'Imported client');
    assert.equal(clientRule.text, 'CLIENT_MARKER');
    assert.deepEqual(config.disabledBuiltins, ['github', 'email-hide', 'phone-numbers', 'personal-fields']);
    assert.deepEqual(config.builtinCaseSensitivity, { aws: false });
    assert.equal(urlRule.type, 'urlParameters');
    assert.equal(authorizationRule.type, 'authorization');
    assert.equal(authorizationRule.text, 'CustomAuth');
    assert.equal(JSON.stringify(config).includes('Private sample:'), false);
    assert.equal(result.overflow, false);
    if (firefox) await send('browsingContext.close', { context: settings.id });
    else {
      await evaluate(settings.id, 'window.scrollTo(0,0); true');
      const sessionId = (await send('Target.attachToTarget', { targetId: settings.id, flatten: true })).sessionId;
      await send('Emulation.setDeviceMetricsOverride', { width: 1180, height: 1100, deviceScaleFactor: 1, mobile: false }, sessionId);
      await evaluate(settings.id, 'document.querySelectorAll("details").forEach(section => { section.open = false; }); window.scrollTo(0,0); true');
      const bounds = await evaluateObject(settings.id, 'JSON.stringify((()=>{const box=document.querySelector(".filters-section").getBoundingClientRect(); return {x:box.x,y:box.y,width:box.width,height:box.height,scale:1};})())');
      const tableImage = await send('Page.captureScreenshot', { format: 'png', clip: bounds }, sessionId);
      await writeFile(resolve(tmpdir(), 'page-as-context-filters-table.png'), Buffer.from(tableImage.data, 'base64'));
      const image = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }, sessionId);
      await writeFile(resolve(tmpdir(), 'page-as-context-filters.png'), Buffer.from(image.data, 'base64'));
      await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }, sessionId);
      assert.equal(await evaluate(settings.id, 'document.documentElement.scrollWidth > innerWidth'), false);
      const mobile = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, sessionId);
      await writeFile(resolve(tmpdir(), 'page-as-context-filters-mobile.png'), Buffer.from(mobile.data, 'base64'));
      await send('Emulation.setDeviceMetricsOverride', { width: 1180, height: 1100, deviceScaleFactor: 1, mobile: false }, sessionId);
      await evaluate(settings.id, `(()=>{
        document.querySelector('#test-panel').open=true;
        const select=document.querySelector('#test-rule'); select.value=Array.from(select.options).find(option=>option.textContent.includes('Authorization values copy')).value;
        document.querySelector('#load-example').click(); document.querySelector('#test-selected').click();
        document.querySelector('#test-panel').scrollIntoView(); return true;
      })()`);
      const testerBounds = await evaluateObject(settings.id, 'JSON.stringify((()=>{const box=document.querySelector("#test-panel").getBoundingClientRect();return{x:box.x,y:box.y+scrollY,width:box.width,height:box.height,scale:1};})())');
      const testerImage = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: testerBounds }, sessionId);
      await writeFile(resolve(tmpdir(), 'page-as-context-filter-tester.png'), Buffer.from(testerImage.data, 'base64'));
      await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }, sessionId);
      assert.equal(await evaluate(settings.id, 'document.documentElement.scrollWidth > innerWidth'), false);
      const narrowBounds = await evaluateObject(settings.id, 'JSON.stringify((()=>{const box=document.querySelector("#test-panel").getBoundingClientRect();return{x:box.x,y:box.y+scrollY,width:box.width,height:box.height,scale:1};})())');
      const narrowTester = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: narrowBounds }, sessionId);
      await writeFile(resolve(tmpdir(), 'page-as-context-filter-tester-mobile.png'), Buffer.from(narrowTester.data, 'base64'));

      await send('Target.closeTarget', { targetId: settings.id });
    }
  }
  if (firefox) {
    await send('session.new', { capabilities: { alwaysMatch: {} } });
    await send('webExtension.install', { extensionData: { type: 'path', path: extensionPath } });
    previewPrefix = `moz-extension://${uuid}/preview.html#`;
    const openPopup = async () => {
      const tab = requireObject(await send('browsingContext.create', { type: 'tab' }), 'Firefox popup context');
      const context = expectText(tab.context, 'Firefox popup context ID');
      await send('browsingContext.navigate', { context, url: `moz-extension://${uuid}/popup.html`, wait: 'complete' });
      return context;
    };
    let context = await openPopup();
    evaluate = async (context, expression) => {
      const response = await send('script.evaluate', { expression, target: { context }, awaitPromise: true });
      const message = requireObject(response, 'Firefox evaluation response');
      const exception = message.exceptionDetails;
      const description = exception && typeof exception === 'object' && 'text' in exception && typeof exception.text === 'string'
        ? exception.text : 'Firefox script evaluation failed';
      assert.equal(message.type, 'success', description);
      return requireObject(message.result, 'Firefox evaluation result').value;
    };
    contexts = async () => {
      const response = requireObject(await send('browsingContext.getTree'), 'Firefox browsing contexts');
      assert.ok(Array.isArray(response.contexts), 'Expected a list of Firefox browsing contexts');
      return response.contexts.map((/** @type {unknown} */ item) => {
        const context = requireObject(item, 'Firefox browsing context');
        return { id: expectText(context.context, 'Firefox context ID'), url: expectText(context.url, 'Firefox context URL') };
      });
    };
    if (!previewOnly) {
      await customize(context, `moz-extension://${uuid}`);
      context = await openPopup();
    }
    openerId = context;
    await poll(() => evaluate(context, 'typeof globalThis.probeOpenPreview === "function" && typeof globalThis.probePrepare === "function"'), 'Firefox handoff fixture');
    // Do not await activation from the opener: its real toolbar equivalent may be destroyed.
    await evaluate(context, `(async()=>{const result=await globalThis.probePrepare(); await globalThis.probeOpenPreview({content:result.serialized.content,compression:'compact',format:'semantic-text',redactSensitiveData:true,redactionCount:result.redactionCount,reductionRatio:result.reductionRatio,warnings:[]})})().catch(e=>{document.querySelector('.status').textContent=e.message}); 'started'`);
  } else {
    await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
    const extensionId = expectText(requireObject(await send('Extensions.loadUnpacked', { path: resolve('.output/chrome-mv3') }), 'Chrome extension load response').id, 'Chrome extension ID');
    previewPrefix = `chrome-extension://${extensionId}/preview.html#`;
    const { targetId } = await send('Target.createTarget', { url: fixture });
    await send('Target.activateTarget', { targetId });
    const tabs = await chromeTargets({ filter: [{ type: 'tab', exclude: false }, { exclude: true }] });
    const tab = tabs.find(tab => tab.url === fixture);
    assert.ok(tab);
    await send('Extensions.triggerAction', { id: extensionId, targetId: tab.targetId });
    const popup = await poll(async () => (await chromeTargets()).find(tab => tab.url === `chrome-extension://${extensionId}/popup.html`), 'popup');
    /** @type {Map<string, string>} */
    const sessions = new Map();
    evaluate = async (targetId, expression) => {
      if (!sessions.has(targetId)) {
        const attachment = requireObject(await send('Target.attachToTarget', { targetId, flatten: true }), 'CDP target connection');
        sessions.set(targetId, expectText(attachment.sessionId, 'CDP session ID'));
      }
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }, sessions.get(targetId));
      return evaluationValue(requireObject(result, 'Chrome evaluation response'));
    };
    contexts = async () => (await chromeTargets()).map(item => ({ id: item.targetId, url: item.url }));
    if (!previewOnly) await customize(popup.targetId, `chrome-extension://${extensionId}`);
    await send('Target.activateTarget', { targetId });
    await send('Extensions.triggerAction', { id: extensionId, targetId: tab.targetId });
    const refreshed = await poll(async () => (await chromeTargets()).find(item => item.url === `chrome-extension://${extensionId}/popup.html`), 'reopened popup');
    openerId = refreshed.targetId;
    await poll(() => evaluate(refreshed.targetId, 'document.querySelector("#preview")?.disabled === false'), 'popup initialization');
    await evaluate(refreshed.targetId, 'document.querySelector("#preview").click(); "started"');
  }
  const preview = await poll(async () => (await contexts()).find(tab => tab.url.startsWith(previewPrefix)), 'preview tab')
    .catch(async error => {
      const status = await evaluate(openerId, 'document.querySelector(".status")?.textContent').catch(() => undefined);
      if (typeof status === 'string' && status) throw new Error(`Preview did not open: ${status}`, { cause: error });
      throw error;
    });
  await poll(() => evaluate(preview.id, 'document.querySelector("#editor-panel")?.hidden === false'), 'accepted preview');
  const original = await evaluateText(preview.id, 'document.querySelector("#context").value');
  assert.ok(original.includes('Synthetic preview page'));
  assert.ok(original.includes('[REDACTED]'));
  assert.ok(!original.includes('synthetic-preview-secret'));
  if (!previewOnly) {
    assert.ok(!original.includes('CLIENT_MARKER'));
    assert.ok(original.includes('ghp_abcdefghijklmnopqrstuvwxyz'), 'Disabled GitHub group did not persist');
    assert.ok(!original.includes('synthetic-custom-url-secret'), 'Custom URL parameter rule did not apply to the next export');
    assert.ok(original.includes('client_key=[REDACTED]'));
  }
  const metrics = await evaluateText(preview.id, 'document.querySelector("#metrics").textContent');
  const wrappedLength = `<web_page>\n${original}${original.endsWith('\n') ? '' : '\n'}</web_page>\n`.length;
  assert.ok(metrics.includes(`${wrappedLength} characters to copy`));
  assert.ok(metrics.includes(`File/editor: ${original.length} characters`));
  assert.ok((await evaluateText(preview.id, 'document.querySelector("#compression-metrics").textContent')).includes('% smaller than Without'));
  const searchResult = await evaluateObject(preview.id, `(()=>{
    const editor=document.querySelector('#context'); editor.value='😀 Cat cat a.b'; editor.dispatchEvent(new Event('input')); editor.setSelectionRange(0,0);
    const find=document.querySelector('#find-text'); find.value='cat'; find.dispatchEvent(new Event('input'));
    document.querySelector('#find-next').click();
    const selection=[editor.selectionStart,editor.selectionEnd];
    document.querySelector('#replace-text').value='$&dog'; document.querySelector('#replace-one').click();
    const single=editor.value;
    document.querySelector('#replace-text').value=''; document.querySelector('#replace-all').click();
    const all=editor.value;
    find.value='a.b'; find.dispatchEvent(new Event('input')); document.querySelector('#find-next').click();
    return JSON.stringify({selection,single,all,selected:editor.value.slice(editor.selectionStart,editor.selectionEnd)});
  })()`);
  assert.deepEqual(searchResult, { selection: [3, 6], single: '😀 $&dog cat a.b', all: '😀 $&dog  a.b', selected: 'a.b' });
  /** @param {(expression: string) => Promise<unknown>} readLayout */
  async function checkSearchScrolling(readLayout) {
    const layout = await readLayout(`(()=>{
      const editor=document.querySelector('#context');
      const find=document.querySelector('#find-text');
      const segment=('Wrapped Unicode 😀 content with tabs\\tand spaces. '.repeat(12)+'\\n').repeat(60);
      editor.value='SCROLL_HIT\\n'+segment+'SCROLL_HIT\\n'+segment+'SCROLL_HIT';
      editor.dispatchEvent(new Event('input')); editor.setSelectionRange(0,0); editor.scrollTop=0;
      find.value='SCROLL_HIT'; find.dispatchEvent(new Event('input'));
      document.querySelector('#find-next').click(); const first=editor.scrollTop;
      document.querySelector('#find-next').click(); const middle=editor.scrollTop;
      document.querySelector('#find-next').click(); const last=editor.scrollTop;
      const maximum=editor.scrollHeight-editor.clientHeight;
      document.querySelector('#find-previous').click(); const previousMiddle=editor.scrollTop;
      document.querySelector('#find-previous').click(); const previous=editor.scrollTop;
      document.querySelector('#find-previous').click(); const wrapped=editor.scrollTop;
      document.querySelector('#replace-text').value='CHANGED'; document.querySelector('#replace-one').click();
      return JSON.stringify({first,middle,last,maximum,previousMiddle,previous,wrapped,afterReplace:editor.scrollTop,selected:editor.value.slice(editor.selectionStart,editor.selectionEnd)});
    })()`);
    const result = jsonObject(expectText(layout, 'scrolling layout JSON'), 'scrolling layout');
    const { first, maximum, middle, last, previousMiddle, previous, wrapped, afterReplace, selected } = result;
    assert.ok(typeof maximum === 'number' && typeof middle === 'number' && typeof last === 'number' && typeof wrapped === 'number',
      'Expected numeric scrolling offsets');
    assert.equal(first, 0);
    assert.ok(maximum > 1000, 'Scrolling fixture must exceed the editor viewport');
    assert.ok(Math.abs(middle - maximum / 2) < 64, JSON.stringify(result));
    assert.equal(previousMiddle, middle);
    assert.ok(Math.abs(last - maximum) < 4, JSON.stringify(result));
    assert.equal(previous, 0);
    assert.ok(Math.abs(wrapped - maximum) < 4, JSON.stringify(result));
    assert.equal(afterReplace, 0);
    assert.equal(selected, 'SCROLL_HIT');
  }
  await checkSearchScrolling(expression => evaluate(preview.id, expression));
  // Intercept only the destination, so the probe never modifies the system clipboard.
  const copied = await evaluateObject(preview.id, `(async()=>{
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{globalThis.probeCopied=text}}});
    const editor=document.querySelector('#context'); editor.value='  Edited context 😀\\n'; editor.dispatchEvent(new Event('input'));
    document.querySelector('#copy').click(); await new Promise(resolve=>setTimeout(resolve,150));
    return JSON.stringify({text:globalThis.probeCopied,status:document.querySelector('#status').textContent,overflow:document.documentElement.scrollWidth>innerWidth});
  })()`);
  assert.equal(copied.text, '<web_page>\n  Edited context 😀\n</web_page>\n');
  assert.ok(expectText(copied.status, 'copied.status').includes('Copied edited context.'));
  assert.equal(copied.overflow, false);
  if (!firefox) {
    await evaluate(preview.id, 'document.querySelector("#save").click(); true');
    await poll(() => evaluate(preview.id, 'document.querySelector("#status").textContent.includes("Saved edited context.")'), 'editor file download');
    const file = (await readdir(downloads)).find(name => name.endsWith('.txt'));
    assert.ok(file, 'Editor did not create a text file');
    assert.equal(await readFile(resolve(downloads, file), 'utf8'), '  Edited context 😀\n');
  }
  await evaluate(preview.id, `document.querySelector('#context').value=${JSON.stringify(original)}; document.querySelector('#context').dispatchEvent(new Event('input')); 'clean'`);
  if (!firefox) {
    const sessionId = (await send('Target.attachToTarget', { targetId: preview.id, flatten: true })).sessionId;
    const screenshot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }, sessionId);
    await writeFile(resolve(tmpdir(), 'page-as-context-preview.png'), Buffer.from(screenshot.data, 'base64'));
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }, sessionId);
    await checkSearchScrolling(expression => evaluate(preview.id, expression));
    await evaluate(preview.id, `document.querySelector('#context').value=${JSON.stringify(original)}; document.querySelector('#context').dispatchEvent(new Event('input')); 'clean'`);
    assert.equal(await evaluate(preview.id, 'document.documentElement.scrollWidth > innerWidth'), false);
    const mobile = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }, sessionId);
    await writeFile(resolve(tmpdir(), 'page-as-context-preview-mobile.png'), Buffer.from(mobile.data, 'base64'));
    await send('Page.reload', {}, sessionId);
  } else {
    await send('browsingContext.reload', { context: preview.id, wait: 'complete' });
  }
  await poll(() => evaluate(preview.id, 'document.querySelector("#status")?.textContent.includes("No preview was received")'), 'expired session');
  assert.equal(await evaluate(preview.id, 'document.querySelector("#context").value'), '');
  console.log(JSON.stringify({ browser: firefox ? 'Firefox Desktop' : 'Chrome Desktop', capture: firefox ? 'synthetic handoff; production activeTab not tested' : 'production toolbar capture', customizeFilters: previewOnly ? 'skipped' : 'passed (builtins, custom detectors, duplication, isolated/all testing, matched rules, examples, v7 typed import/export and persistence)', filterDownload: previewOnly ? 'skipped' : 'passed (actual file read back from disk)', filterImport: previewOnly ? 'skipped' : firefox ? 'passed (native File and change handler)' : 'passed (filesystem file through intercepted picker)', privatePortHandoff: 'passed', findAndReplace: 'passed (navigation, automatic scrolling through wrapped text, literal replacement, replace one/all, deletion)', editsAndCopy: 'passed (clipboard intercepted)', reloadDiscardsDraft: 'passed', androidNative: 'not tested' }, null, 2));
} finally {
  await closeBrowserFixture(runtime, server, profile);
}
