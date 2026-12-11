// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only

import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import ts from 'typescript';
import { jsonObject, requireObject, verifyNoEagerAccess } from './browser-check-data.mjs';

const pkg = jsonObject(await readFile(new URL('../package.json', import.meta.url), 'utf8'), 'package.json');
const projectLicense = await readFile(new URL('../LICENSE', import.meta.url), 'utf8');
const thirdPartyNotices = await readFile(new URL('../public/THIRD_PARTY_NOTICES.txt', import.meta.url), 'utf8');
assert.equal(pkg.license, 'GPL-3.0-only');
assert.ok(typeof pkg.version === 'string');

/**
 * @param {string} directory
 * @returns {Promise<string>}
 */
async function javascript(directory) {
  const contents = await Promise.all((await readdir(directory, { withFileTypes: true })).map(async (entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return javascript(path);
    return entry.name.endsWith('.js') ? readFile(path, 'utf8') : '';
  }));
  return contents.join('\n');
}

/** @param {string} source */
function hasDynamicImport(source) {
  const file = ts.createSourceFile('bundle.js', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  /**
   * @param {ts.Node} node
   * @returns {true | undefined}
   */
  const visit = node => ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
    ? true
    : ts.forEachChild(node, visit);
  return visit(file) === true;
}

for (const target of ['chrome', 'firefox']) {
  const firefox = target.startsWith('firefox');
  const build = `${target}-mv3`;
  const directory = new URL(`../.output/${build}/`, import.meta.url);
  const manifest = jsonObject(await readFile(new URL('manifest.json', directory), 'utf8'), `${build} manifest`);
  assert.equal(manifest.manifest_version, 3);
  if (firefox) assert.equal(manifest.storage, undefined);
  else {
    const storage = requireObject(manifest.storage, 'managed storage');
    assert.equal(storage.managed_schema, 'managed-schema.json');
    const schema = jsonObject(await readFile(new URL(storage.managed_schema, directory), 'utf8'), 'managed schema');
    assert.equal(schema.type, 'object');
    assert.equal(schema.additionalProperties, undefined);
    assert.ok(requireObject(schema.properties, 'managed schema properties').ManagedRedactionRules);
  }
  const { default_popup: popup } = requireObject(manifest.action, 'manifest action');
  assert.ok(typeof popup === 'string' && popup.length > 0);
  const commands = requireObject(manifest.commands, 'manifest commands');
  assert.equal(Object.keys(commands).length, 4);
  for (const [name, key] of Object.entries({ 'preview-context': 'P', 'copy-page-context': 'C', 'save-context-file': 'S', 'select-element': 'E' })) {
    const command = requireObject(commands[name], `manifest command ${name}`);
    assert.deepEqual(command.suggested_key, { default: `Alt+Shift+${key}`, mac: `Alt+Shift+${key}` });
  }
  assert.equal(await readFile(new URL('LICENSE', directory), 'utf8'), projectLicense);
  assert.equal(await readFile(new URL('THIRD_PARTY_NOTICES.txt', directory), 'utf8'), thirdPartyNotices);
  const licensePage = await readFile(new URL('license.html', directory), 'utf8');
  assert.ok(!licensePage.includes('__EXTENSION_VERSION__'), 'License page has unresolved version placeholders');
  const licenseDocument = new JSDOM(licensePage);
  try {
    const links = [...licenseDocument.window.document.querySelectorAll('a')].map(link => link.getAttribute('href'));
    assert.ok(links.includes('LICENSE'), 'License page does not link to the bundled license');
    assert.ok(links.includes('THIRD_PARTY_NOTICES.txt'), 'License page does not link to third-party notices');
    for (const path of ['releases/tag', 'tree']) {
      assert.ok(links.includes(`https://github.com/V-Shkrobatskyi/Page-as-Context/${path}/v${pkg.version}`), 'License page links to the wrong source version');
    }
  } finally { licenseDocument.window.close(); }
  assert.ok((await readFile(new URL(popup, directory), 'utf8')).length > 0);
  const filtersDocument = new JSDOM(await readFile(new URL('filters.html', directory), 'utf8'));
  try {
    assert.equal(filtersDocument.window.document.documentElement.lang, 'en');
    assert.ok(filtersDocument.window.document.querySelector('#builtins'), 'Missing built-in filter controls');
    assert.ok(filtersDocument.window.document.querySelector('#save-filters'), 'Missing filter save action');
  } finally { filtersDocument.window.close(); }
  const demoDocument = new JSDOM(await readFile(new URL('demo.html', directory), 'utf8'));
  try {
    assert.equal(demoDocument.window.document.documentElement.lang, 'en');
    assert.ok(demoDocument.window.document.querySelector('#examples'), 'Missing live filter demo examples');
  } finally { demoDocument.window.close(); }
  const previewDocument = new JSDOM(await readFile(new URL('preview.html', directory), 'utf8'));
  try {
    assert.equal(previewDocument.window.document.documentElement.lang, 'en');
    assert.ok(previewDocument.window.document.querySelector('textarea#context'), 'Missing plain-text preview editor');
    assert.ok(previewDocument.window.document.querySelector('button#copy'), 'Missing preview Copy action');
    assert.ok(previewDocument.window.document.querySelector('button#save'), 'Missing preview Save action');
    assert.ok(previewDocument.window.document.querySelector('#compression-metrics'), 'Missing preview compression metrics');
  } finally { previewDocument.window.close(); }
  const diagnosticsDocument = new JSDOM(await readFile(new URL('data-controls.html', directory), 'utf8'));
  try {
    assert.equal(diagnosticsDocument.window.document.documentElement.lang, 'en');
    assert.equal(diagnosticsDocument.window.document.title, 'Data controls — Page as Context');
    assert.equal(diagnosticsDocument.window.document.querySelector('h1')?.textContent, 'Data controls');
    for (const id of ['data-form', 'include-title', 'include-values', 'level', 'clear', 'journal-save', 'include-log', 'report', 'copy', 'save', 'sources-form', 'sources-allowlist', 'sources-allowed', 'sources-blocked', 'save-sources', 'history-form', 'history-enabled', 'history-days', 'history-size', 'history-entries', 'history-copy', 'history-save']) assert.ok(diagnosticsDocument.window.document.getElementById(id), `Missing diagnostics control: ${id}`);
    const { document, HTMLInputElement } = diagnosticsDocument.window;
    for (const id of ['include-log', 'sources-allowlist', 'history-enabled']) {
      const input = document.getElementById(id);
      assert.ok(input instanceof HTMLInputElement && input.type === 'checkbox', `Expected checkbox ${id}`);
      assert.equal(input.checked, false, `${id} must default to unchecked`);
    }
    for (const [id, max] of Object.entries({ 'history-days': '365', 'history-size': '50' })) {
      const input = document.getElementById(id);
      assert.ok(input instanceof HTMLInputElement && input.type === 'number', `Expected numeric input ${id}`);
      assert.equal(input.max, max);
    }
  } finally { diagnosticsDocument.window.close(); }
  verifyNoEagerAccess(manifest);
  const background = requireObject(manifest.background, 'manifest background');
  const { permissions } = manifest;
  assert.ok(Array.isArray(permissions));
  const source = await javascript(fileURLToPath(directory));
  assert.ok(!hasDynamicImport(await readFile(new URL('background.js', directory), 'utf8')), 'Background requires runtime dynamic imports');
  if (firefox) {
    assert.equal(manifest.minimum_chrome_version, undefined);
    assert.deepEqual([...permissions].sort(), ['activeTab', 'scripting', 'clipboardWrite', 'storage', 'alarms'].sort());
    assert.deepEqual(manifest.optional_permissions, ['downloads', 'nativeMessaging']);
    assert.deepEqual(manifest.optional_host_permissions, ['http://*/*', 'https://*/*']);
    assert.ok((await readFile(new URL('frame-capture.js', directory), 'utf8')).includes('__pageAsContextFrames'), 'Missing isolated frame helper');
    assert.ok(Array.isArray(background.scripts) && background.scripts.length > 0);
    assert.equal(background.service_worker, undefined);
    const settings = requireObject(manifest.browser_specific_settings, 'Firefox browser settings');
    const gecko = requireObject(settings.gecko, 'Gecko settings');
    assert.ok(typeof gecko.id === 'string' && gecko.id.length > 0);
    assert.equal(gecko.strict_min_version, '140.0');
    assert.deepEqual(settings.gecko_android, { strict_min_version: '142.0' }, 'Incorrect Firefox target compatibility');
    const collection = requireObject(gecko.data_collection_permissions, 'Firefox data collection permissions');
    assert.deepEqual(collection.required, ['none']);
    assert.deepEqual(collection.optional, ['websiteContent', 'browsingActivity', 'personalCommunications', 'websiteActivity']);
    assert.ok(!source.includes('Accessibility.getFullAXTree'), 'Firefox includes Chrome AX capture');
    assert.ok(!source.includes('debugger.attach'), 'Firefox includes debugger attach');
    const collector = await readFile(new URL('dom-capture.js', directory), 'utf8');
    assert.ok(collector.length > 0, 'Missing DOM capture script');
    assert.ok(!source.includes('Firefox page capture is not available'), 'Firefox still uses the capture placeholder');
    assert.ok(!hasDynamicImport(collector), 'DOM collector requires runtime dynamic imports');
    const fixture = new JSDOM('<title>Synthetic</title><main><h1>Settings</h1><button aria-label="Save settings">Save</button><label>Password<input type="password" value="synthetic-private-value"></label></main>', { url: 'https://example.test/', runScripts: 'outside-only' });
    try {
      let passwordReads = 0;
      const password = fixture.window.document.querySelector('input[type="password"]');
      assert.ok(password instanceof fixture.window.HTMLInputElement);
      Object.defineProperty(password, 'value', { get() { passwordReads++; throw new Error('Password read'); } });
      const result = requireObject(fixture.window.eval(collector), 'Firefox collector result');
      assert.equal(result.ok, true, 'Injected bundle did not return capture data');
      assert.ok(JSON.stringify(result).includes('Save settings'), 'Built collector lost control names');
      assert.ok(!JSON.stringify(result).includes('synthetic-private-value'), 'Built collector leaked a password');
      assert.equal(passwordReads, 0);
      assert.equal(fixture.window.domCapture, undefined, 'Collector retains capture data globally');
    } finally { fixture.window.close(); }
  } else {
    assert.deepEqual(manifest.optional_host_permissions, ['http://127.0.0.1/*']);
    assert.ok(!source.includes('getFrameId'), 'Chrome includes Firefox frame API');
    assert.ok(!source.includes('Include frames from other sites'), 'Chrome includes Firefox site access UI');
    assert.ok(!source.includes('Other-site frames enabled'), 'Chrome includes Firefox permission controller');
    assert.equal(manifest.minimum_chrome_version, '125');
    assert.deepEqual([...permissions].sort(), ['debugger', 'activeTab', 'scripting', 'clipboardWrite', 'downloads', 'storage', 'alarms'].sort());
    assert.deepEqual(manifest.optional_permissions, ['nativeMessaging']);
    assert.ok(typeof background.service_worker === 'string' && background.service_worker.length > 0);
    assert.equal(manifest.browser_specific_settings, undefined);
    assert.ok(source.includes('Accessibility.getFullAXTree'), 'Chrome AX capture was removed');
    assert.ok(!source.includes('Firefox page capture is not available'), 'Chrome includes Firefox placeholder');
  }
  console.log(`${target}: manifest and bundled capture boundary verified`);
}
