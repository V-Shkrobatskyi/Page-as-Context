// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only

import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, cp, rm, mkdir, readdir } from 'node:fs/promises';
import { build } from 'vite';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { jsonObject, requireObject } from './browser-check-data.mjs';
import { launch } from './mcp/browser-protocol.mjs';

/**
 * @param {unknown} value
 * @param {string} name
 */
function expectText(value, name) {
  assert.ok(typeof value === 'string', `Expected ${name} to be a string`);
  return value;
}

/** @param {unknown} value */
function records(value) {
  assert.ok(Array.isArray(value));
  return value.map((/** @type {unknown} */ item) => requireObject(item, 'Firefox response item'));
}

/** @param {number} port */
async function runProbe(port) {
  const profile = await mkdtemp(resolve(tmpdir(), 'firefox-iframe-probe-'));
  /** @type {Awaited<ReturnType<typeof launch>> | undefined} */
  let runtime;
  try {
    const downloadDirectory = resolve(profile, 'downloads');
    await mkdir(downloadDirectory);
    const uuid = '11111111-2222-4333-8444-555555555555';
    const original = jsonObject(await readFile('.output/firefox-mv3/manifest.json', 'utf8'), 'Firefox build manifest');
    const gecko = requireObject(requireObject(original.browser_specific_settings, 'Firefox settings').gecko, 'Gecko settings');
    const extensionId = expectText(gecko.id, 'Firefox extension ID');
    const { permissions, optional_permissions: optionalPermissions } = original;
    assert.ok(Array.isArray(permissions) && Array.isArray(optionalPermissions));
    const selection = process.argv.includes('--selection');
    const extensionPath = resolve(profile, 'extension');
    await cp('.output/firefox-mv3', extensionPath, { recursive: true });
    const entry = resolve(profile, 'probe-entry.ts');
    await writeFile(entry, `export { captureFirefoxPage } from ${JSON.stringify(resolve('src/adapters/firefox/capture.ts'))};\nexport { prepareExport } from ${JSON.stringify(resolve('src/core/index.ts'))};\nimport { createPickerCoordinator } from ${JSON.stringify(resolve('src/element-picker-session.ts'))};\nexport const picker = createPickerCoordinator();`);
    await build({ configFile: false, logLevel: 'silent', define: { 'import.meta.env.BROWSER': JSON.stringify('firefox') }, build: { lib: { entry, name: 'FirefoxProbe', formats: ['iife'], fileName: () => 'probe-capture.js' }, outDir: extensionPath, emptyOutDir: false } });
    await writeFile(resolve(extensionPath, 'probe.html'), '<!doctype html><title>Iframe probe</title><script src="probe-capture.js"></script>');
    const manifest = {
      ...original,
      permissions: [...permissions, 'tabs', ...(selection ? ['clipboardRead', 'downloads'] : [])],
      ...(selection ? { optional_permissions: optionalPermissions.filter(permission => permission !== 'downloads') } : {}),
      host_permissions: ['http://127.0.0.1/*'],
    };
    if (selection) {
      // The test copy grants download permission and saves without opening the native chooser.
      for (const name of await readdir(resolve(extensionPath, 'chunks'))) {
        if (!name.startsWith('download-context-') || !name.endsWith('.js')) continue;
        const path = resolve(extensionPath, 'chunks', name);
        const content = await readFile(path, 'utf8');
        assert.ok(content.includes('saveAs:!0'), 'Download fixture no longer matches the production bundle');
        await writeFile(path, content.replace('saveAs:!0', 'saveAs:!1'));
      }
    }
    await writeFile(resolve(extensionPath, 'manifest.json'), JSON.stringify(manifest));
    await writeFile(resolve(profile, 'user.js'), [
      'user_pref("app.update.enabled", false);',
      'user_pref("extensions.webextensions.keepUuidOnUninstall", true);',
      'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
      'user_pref("browser.download.folderList", 2);',
      'user_pref("browser.download.useDownloadDir", true);',
      `user_pref("browser.download.dir", ${JSON.stringify(downloadDirectory)});`,
      `user_pref("extensions.webextensions.uuids", ${JSON.stringify(JSON.stringify({ [extensionId]: uuid }))});`,
    ].join('\n'));
    runtime = await launch('firefox', profile, undefined, { detailedErrors: true });
    const { protocol } = runtime;
    /**
     * @param {string} method
     * @param {Record<string, unknown>} [args]
     */
    const request = async (method, args) => requireObject(await protocol.send(method, args), `${method} result`);
    const session = await request('session.new', { capabilities: { alwaysMatch: {} } });
    const browserVersion = expectText(requireObject(session.capabilities, 'Firefox capabilities').browserVersion, 'Firefox version');
    const createTab = async () => expectText((await request('browsingContext.create', { type: 'tab' })).context, 'browsing context');
    const page = await createTab();
    await request('browsingContext.navigate', { context: page, url: `http://127.0.0.1:${port}/`, wait: 'complete' });
    await request('webExtension.install', { extensionData: { type: 'path', path: extensionPath } });
    let probe = await createTab();
    await request('browsingContext.navigate', { context: probe, url: `moz-extension://${uuid}/probe.html`, wait: 'complete' });
    /** @param {string} expression */
    const evaluate = async expression => {
      const response = await request('script.evaluate', { expression, target: { context: probe }, awaitPromise: true });
      const details = response.exceptionDetails;
      if (response.type !== 'success') throw new Error(`Firefox fixture evaluation failed: ${JSON.stringify(details)}`);
      return requireObject(response.result, 'Firefox evaluation result').value;
    };
    /** @param {string} expression */
    const evaluateJson = async expression => JSON.parse(expectText(await evaluate(expression), 'Firefox fixture JSON'));
    if (selection) {
      const selected = await evaluateJson(`(async () => {
     const tab = (await browser.tabs.query({})).find(t => t.url === 'http://127.0.0.1:${port}/');
     await browser.tabs.update(tab.id, {active:true});
     await browser.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},world:'ISOLATED',func:() => {
       const block=document.createElement('article');block.id='picker-workflow';block.tabIndex=0;
       block.innerHTML='<h2>WORKFLOW_SELECTED</h2><p>WORKFLOW_PROSE</p><input aria-label="Selected field" value="Selected value"><input type="password" value="WORKFLOW_SECRET"><iframe title="Selected iframe" src="/nested" style="width:300px;height:80px"></iframe>';
       document.body.prepend(block);
       const attach=Element.prototype.attachShadow;
       Element.prototype.attachShadow=function(init){const root=attach.call(this,init);globalThis.__probePickerShadow=root;return root;};
     }});
     const result=await FirefoxProbe.picker.start({compression:'compact',format:'markdown',redactSensitiveData:true});
     if (!result.ok) throw Error(JSON.stringify(result));
     await browser.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},world:'ISOLATED',func:() => {
       document.querySelector('#picker-workflow').focus();
       window.dispatchEvent(new KeyboardEvent('keydown',{key:'F2',bubbles:true,cancelable:true}));
       const preview=globalThis.__probePickerShadow.querySelector('#preview');
       if(preview.disabled) throw Error('Selection was not fixed');
       preview.click();
     }});
     return JSON.stringify(result);
   })()`);
      assert.equal(selected.ok, true);
      let editor;
      for(let attempt=0;attempt<120;attempt++) {
        const { contexts } = await request('browsingContext.getTree');
        editor = records(contexts).find(context => typeof context.url === 'string' && context.url.startsWith(`moz-extension://${uuid}/preview.html#`));
        if(editor)break;
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      assert.ok(editor, 'No selected-block Preview tab was opened');
      const editorContext = expectText(editor.context, 'selected-block Preview context');
      let content;
      for(let attempt=0;attempt<80;attempt++) {
        const response=await request('script.evaluate',{expression:'JSON.stringify({heading:document.querySelector("h1")?.textContent,content:document.querySelector("#context")?.value})',target:{context:editorContext},awaitPromise:true});
        if(response.type==='success')content=jsonObject(expectText(requireObject(response.result, 'Preview evaluation result').value, 'Preview JSON'), 'Preview result');
        if(content?.content)break;
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      assert.equal(content?.heading,'Selected element context');
      const exported=expectText(content.content, 'Preview content').replaceAll(String.fromCharCode(92),'');
      for(const text of ['WORKFLOW_SELECTED','WORKFLOW_PROSE','Selected value','NESTED_MARKER'])assert.ok(exported.includes(text),`${text}: ${exported}`);
      for(const text of ['WORKFLOW_SECRET','CHILD_MARKER','Select parent','Preparing selection'])assert.ok(!exported.includes(text),text);
      await request('browsingContext.close',{context:editorContext});
      await evaluate(`(async()=>{
     const tab=(await browser.tabs.query({})).find(t=>t.url==='http://127.0.0.1:${port}/');await browser.tabs.update(tab.id,{active:true});
     const result=await FirefoxProbe.picker.start({compression:'compact',format:'semantic-text',redactSensitiveData:true});if(!result.ok)throw Error(JSON.stringify(result));
     await browser.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},world:'ISOLATED',func:()=>{
       document.querySelector('#picker-workflow').focus();window.dispatchEvent(new KeyboardEvent('keydown',{key:'F2',bubbles:true,cancelable:true}));
       globalThis.__probePickerShadow.querySelector('#copy').click();
     }});
   })()`);
      let clipboard;
      for(let attempt=0;attempt<80;attempt++){
        clipboard = expectText(await evaluate('navigator.clipboard.readText()'), 'clipboard text');
        if(clipboard?.includes('WORKFLOW_SELECTED'))break;
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      assert.ok(clipboard && clipboard.startsWith('<web_page>\n') && clipboard.includes('WORKFLOW_PROSE'), 'Direct Firefox clipboard contents missing');
      assert.ok(!clipboard.includes('WORKFLOW_SECRET')&&!clipboard.includes('CHILD_MARKER'));
      // Wait until the acknowledgement has restored the action buttons.
      let savePoint;
      for(let attempt=0;attempt<80;attempt++){
        savePoint=await evaluateJson(`(async()=>{const tab=(await browser.tabs.query({})).find(t=>t.url==='http://127.0.0.1:${port}/');const [result]=await browser.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},world:'ISOLATED',func:()=>{const button=globalThis.__probePickerShadow.querySelector('#save');if(button.disabled)return null;const rect=button.getBoundingClientRect();return{x:Math.round(rect.left+rect.width/2),y:Math.round(rect.top+rect.height/2)};}});return JSON.stringify(result.result);})()`);
        if(savePoint)break;
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      assert.ok(savePoint,'Save action never became available');
      await request('input.performActions',{context:page,actions:[{type:'pointer',id:'picker-save-mouse',parameters:{pointerType:'mouse'},actions:[
        {type:'pointerMove',...savePoint,origin:'viewport',duration:0},{type:'pointerDown',button:0},{type:'pointerUp',button:0}
      ]}]});
      let saved;
      for(let attempt=0;attempt<100;attempt++){
        const files=(await readdir(downloadDirectory)).filter(name=>name.endsWith('.txt'));
        const [file] = files;
        if (file) { saved = await readFile(resolve(downloadDirectory, file), 'utf8'); break; }
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      if(!saved){
        const diagnostic=await evaluate(`(async()=>{const tab=(await browser.tabs.query({})).find(t=>t.url==='http://127.0.0.1:${port}/');const [result]=await browser.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},world:'ISOLATED',func:()=>globalThis.__probePickerShadow?.querySelector('#status')?.textContent});return JSON.stringify({panel:result.result,downloads:(await browser.downloads.search({})).map(item=>({state:item.state,error:item.error,filename:item.filename})),tabs:(await browser.tabs.query({})).map(tab=>tab.url)});})()`);
        console.log('Save fixture diagnostic:',diagnostic);
      }
      assert.ok(saved && saved.includes('WORKFLOW_SELECTED') && saved.includes('WORKFLOW_PROSE'), 'Direct Firefox saved file missing');
      assert.ok(!saved.includes('<web_page>')&&!saved.includes('WORKFLOW_SECRET')&&!saved.includes('CHILD_MARKER'));
      await evaluate(`(async()=>{const tab=(await browser.tabs.query({})).find(t=>t.url==='http://127.0.0.1:${port}/');await browser.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},world:'ISOLATED',func:()=>{document.querySelector('#picker-workflow').remove();delete globalThis.__probePickerShadow;}});})()`);
      console.log('Firefox picker direct actions: clipboard contents and saved file passed (temporary grants; native chooser bypassed in fixture)');
      console.log('Firefox picker: isolated script → one selected block → DOM/ARIA capture with iframe → authenticated Markdown Preview passed (temporary root-host grant; coordinator hosted by probe page)');
    }
    const result=await evaluateJson(`(async()=>{
 const tab=(await browser.tabs.query({})).find(t=>t.url==='http://127.0.0.1:${port}/');
 if(!tab) throw Error(JSON.stringify(await browser.tabs.query({}))); const [{result:owners}]=await browser.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},func:()=>Array.from(document.querySelectorAll('iframe'),e=>({name:e.id,id:browser.runtime.getFrameId(e)})),world:'ISOLATED'});
 const results=[];
 for(const owner of owners){try{const r=await browser.scripting.executeScript({target:{tabId:tab.id,frameIds:[owner.id]},func:()=>({url:location.href}),world:'ISOLATED'});results.push({name:owner.name,ok:r.length===1&&!r[0].error,url:r[0]?.result?.url});}catch{results.push({name:owner.name,ok:false});}}
 return JSON.stringify({owners,results});
 })()`);
    const owners = records(result.owners);
    const apiCases = records(result.results);
    assert.ok(owners.length > 0 && owners.every(owner => typeof owner.id === 'number' && owner.id > 0));
    assert.equal(apiCases.find(frame => frame.name === 'same')?.ok, true);
    assert.equal(apiCases.find(frame => frame.name === 'cross')?.ok, false);
    const captures=await evaluateJson(`(async()=>{
 const tab=(await browser.tabs.query({})).find(t=>t.url==='http://127.0.0.1:${port}/');
 const summaries=[];
 for(let n=0;n<3;n++){
  const result=await FirefoxProbe.captureFirefoxPage(tab,'2026.10.11 12:00:00');
  if(!result.ok) return JSON.stringify({error:result.error});
  for(const privacy of [true,false]) for(const level of ['without','detailed','compact','maximum']) for(const format of ['semantic-text','markdown']){
   const content=FirefoxProbe.prepareExport(result.tree,level,format,privacy).serialized.content.replaceAll(String.fromCharCode(92),'');
   if(!content.includes('SRCDOC_MARKER')) throw Error('Missing inherited srcdoc content');
   if(content.includes('SANDBOX_MARKER')) throw Error('Opaque sandbox content captured with option off');
   if(content.includes('SYNTHETIC_PASSWORD')||content.includes('HIDDEN_MARKER')) throw Error('Hidden content or password leaked');
   if(!content.includes('NESTED_MARKER')||!content.includes('BELOW_MARKER')||!content.includes('SHADOW_MARKER')) throw Error('Missing nested, shadow or below-viewport content');
  }
  const flat=[];const visit=n=>{if(n.role==='embedded-document')flat.push({name:n.name,status:n.value});for(const c of n.children)visit(c);};visit(result.tree.root);
  summaries.push({frames:flat,warnings:result.warnings,frameAccess:result.frameAccess});
 }
 const cleaned=await browser.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},func:()=>globalThis.__pageAsContextFrames?.({mode:'verify',operation:'expired-probe',generation:'none'})===undefined});
 return JSON.stringify({summaries,dispatcherAvailable:cleaned[0].result});
 })()`);
    assert.equal(captures.error,undefined,JSON.stringify(captures));
    await request('webExtension.uninstall',{extension:extensionId});
    await writeFile(resolve(extensionPath,'manifest.json'),JSON.stringify({...manifest,host_permissions:['http://*/*','https://*/*']}));
    await request('webExtension.install',{extensionData:{type:'path',path:extensionPath}});
    probe = await createTab();
    await request('browsingContext.navigate',{context:probe,url:`moz-extension://${uuid}/probe.html`,wait:'complete'});
    const crossOrigin=await evaluateJson(`(async()=>{
  const tab=(await browser.tabs.query({})).find(t=>t.url==='http://127.0.0.1:${port}/');
  const result=await FirefoxProbe.captureFirefoxPage(tab,'2026.10.11 12:00:00');
  if(!result.ok)return JSON.stringify({error:result.error});
  let captured=0;let skipped=0;const visit=n=>{if(n.role==='embedded-document'){if(n.value==='Captured')captured++;else skipped++;}for(const c of n.children)visit(c);};visit(result.tree.root);
  const content=FirefoxProbe.prepareExport(result.tree,'detailed','semantic-text',true).serialized.content;
  return JSON.stringify({captured,skipped,warnings:result.warnings??[],frameAccess:result.frameAccess??[],sandboxCaptured:content.includes('SANDBOX_MARKER')});
 })()`);
    assert.equal(crossOrigin.error,undefined,JSON.stringify(crossOrigin));
    assert.equal(crossOrigin.sandboxCaptured,true);assert.equal(crossOrigin.skipped,0);assert.deepEqual(crossOrigin.warnings,[]);assert.deepEqual(crossOrigin.frameAccess,[]);
    console.log(JSON.stringify({version:browserVersion,temporaryHostGrants:true,hostGrantModes:['root-only','all-http-https'],productionActiveTabAndPromptVerified:false,rootOnlyCaptures:captures.summaries.length,crossOrigin,apiCases},null,2));
  } finally {
    runtime?.protocol.close();
    try { await runtime?.stop(); } finally { await rm(profile, { recursive: true, force: true }); }
  }
}

const fixture = await readFile('tests/manual/firefox-iframe-quality.html', 'utf8');
let port = 0;
const server = createServer((request, response) => {
  const path = request.url ?? '/';
  response.setHeader('content-type', 'text/html; charset=utf-8');
  if (path === '/child') return response.end('<title>Child</title><p>CHILD_MARKER</p><input type="password" value="SYNTHETIC_PASSWORD"><iframe title="Nested document" src="/nested" style="width:300px;height:80px"></iframe>');
  if (['/nested', '/hidden', '/below', '/shadow'].includes(path)) return response.end(`<title>Embedded fixture</title><p>${path.slice(1).toUpperCase()}_MARKER</p>`);
  return response.end(fixture.replaceAll('__PORT__', String(port)));
});
try {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object', 'Fixture server did not bind to a TCP port');
  port = address.port;
  if (process.argv.includes('--serve')) {
    console.log(`Fixture: http://127.0.0.1:${port}/ (cross-origin host: localhost, same port)`);
    await new Promise(resolve => {
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => resolve(undefined));
    });
  } else await runProbe(port);
} finally { await new Promise(resolve => server.close(resolve)); }
