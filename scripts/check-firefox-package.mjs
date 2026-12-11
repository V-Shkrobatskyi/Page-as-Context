// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only

import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import JSZip from 'jszip';
import { jsonObject, requireObject, verifyNoEagerAccess } from './browser-check-data.mjs';

assert.equal(process.argv.length, 2, 'This checker accepts only the shared Firefox package');
const buildDirectory = '.output/firefox-mv3';
const pkg = jsonObject(await readFile('package.json', 'utf8'), 'package.json');
assert.ok(typeof pkg.name === 'string' && typeof pkg.version === 'string');
const archiveName = `.output/${pkg.name}-${pkg.version}-firefox.zip`;
const sourceName = `.output/${pkg.name}-${pkg.version}-sources.zip`;
const extension = await JSZip.loadAsync(await readFile(archiveName));
const source = await JSZip.loadAsync(await readFile(sourceName));
/** @param {string} path */
const safe = path => assert.ok(!path.includes('\\') && !/^[a-z]:/iu.test(path) &&
  path.split('/').every(part => part && part !== '.' && part !== '..'), `Unsafe ZIP path: ${path}`);
/** @param {JSZip} zip */
function paths(zip) {
  return Object.values(zip.files).filter(file => !file.dir).map(file => {
    safe(file.unsafeOriginalName ?? file.name);
    return file.name;
  }).sort();
}
/**
 * @param {JSZip} zip
 * @param {string} path
 */
function zipFile(zip, path) {
  const file = zip.file(path);
  assert.ok(file, `Missing ZIP file: ${path}`);
  return file;
}
const sourcePaths = paths(source), extensionPaths = paths(extension);
const allowedRoots = new Set(['package.json', 'package-lock.json', 'wxt.config.ts', 'tsconfig.json', 'vitest.config.ts', 'README.md', 'CONTRIBUTING.md', 'LICENSE', 'LICENSING.md', 'BUILDING.md', 'CHANGELOG.md', 'PRIVACY.md', '.nvmrc', 'entrypoints', 'src', 'public', 'scripts', 'tests', 'docs', 'helper', 'integrations']);
for (const path of sourcePaths) {
  if (path.startsWith('helper/')) assert.ok(['helper/src/catalog.mjs', 'helper/src/catalog.d.mts'].includes(path), `Unapproved helper source: ${path}`);
  if (path.startsWith('integrations/')) assert.ok(path.startsWith('integrations/hfs/'), `Unapproved integration source: ${path}`);
  const [root] = path.split('/');
  assert.ok(root && allowedRoots.has(root), `Unapproved source root: ${path}`);
  assert.ok(!/(?:^|\/)(?:dev_notes|node_modules|\.git|\.agents|\.codex|\.wxt|\.output|\.env[^/]*|\.DS_Store)(?:\/|$)/u.test(path), `Private/generated source content: ${path}`);
  assert.ok(!/\.(?:pem|key|p12|pfx|log)$/iu.test(path), `Unexpected private artifact: ${path}`);
}
for (const required of ['package.json', 'package-lock.json', 'wxt.config.ts', 'tsconfig.json', 'BUILDING.md', 'LICENSE', 'LICENSING.md', 'PRIVACY.md', '.nvmrc', 'src/platform/manifest.ts', 'src/download-context.ts', 'entrypoints/background.ts', 'entrypoints/dom-capture.ts', 'public/license.html', 'public/THIRD_PARTY_NOTICES.txt', 'helper/src/catalog.mjs', 'helper/src/catalog.d.mts', 'integrations/hfs/auth.mjs', 'integrations/hfs/relay.mjs', 'integrations/hfs/config.ts', 'integrations/hfs/compatibility.json', 'tests/mcp/hfs.test.ts', 'tests/mcp/hfs-adapter.test.ts']) assert.ok(source.file(required), `Missing reviewer source: ${required}`);
for (const required of ['LICENSE', 'LICENSING.md', 'public/THIRD_PARTY_NOTICES.txt']) {
  assert.equal(await zipFile(source, required).async('string'), await readFile(required, 'utf8'), `Source notice mismatch: ${required}`);
}
assert.equal(await zipFile(source, 'package-lock.json').async('string'), await readFile('package-lock.json', 'utf8'));
assert.equal(await zipFile(source, 'package.json').async('string'), await readFile('package.json', 'utf8'));

/**
 * @param {string} directory
 * @param {string} [prefix]
 * @returns {Promise<string[]>}
 */
async function buildPaths(directory, prefix = '') {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    assert.ok(!entry.isSymbolicLink(), 'Build contains a symbolic link');
    if (entry.isDirectory()) result.push(...await buildPaths(join(directory, entry.name), `${prefix}${entry.name}/`));
    else {
      assert.ok(entry.isFile(), `Unexpected build entry: ${prefix}${entry.name}`);
      result.push(`${prefix}${entry.name}`);
    }
  }
  return result.sort();
}
assert.deepEqual(extensionPaths, await buildPaths(buildDirectory));
for (const path of extensionPaths) {
  assert.deepEqual(await zipFile(extension, path).async('nodebuffer'), await readFile(join(buildDirectory, path)), `Package/build mismatch: ${path}`);
}
const manifest = jsonObject(await zipFile(extension, 'manifest.json').async('string'), 'packaged manifest');
assert.equal(manifest.version, pkg.version);
const settings = requireObject(manifest.browser_specific_settings, 'Firefox browser settings');
assert.deepEqual(settings.gecko_android, { strict_min_version: '142.0' });
const { permissions } = manifest;
assert.ok(Array.isArray(permissions));
assert.deepEqual([...permissions].sort(), ['activeTab', 'scripting', 'clipboardWrite', 'storage', 'alarms'].sort());
assert.deepEqual(manifest.optional_permissions, ['downloads', 'nativeMessaging']);
assert.deepEqual(manifest.optional_host_permissions, ['http://*/*', 'https://*/*']);
const gecko = requireObject(settings.gecko, 'Gecko settings');
const collection = requireObject(gecko.data_collection_permissions, 'Firefox data collection permissions');
assert.deepEqual(collection.required, ['none']);
verifyNoEagerAccess(manifest);
assert.equal(await zipFile(extension, 'LICENSE').async('string'), await readFile('LICENSE', 'utf8'));
assert.ok(extension.file('THIRD_PARTY_NOTICES.txt'));
assert.equal(await zipFile(extension, 'privacy.html').async('string'), await readFile('public/privacy.html', 'utf8'));
for (const name of [archiveName, sourceName]) console.log(`${name}: SHA-256 ${createHash('sha256').update(await readFile(name)).digest('hex')}`);
console.log(`Unsigned shared Desktop/Android package: ${extensionPaths.length} matching files; reviewer source: ${sourcePaths.length} allowlisted files; local plans/reports excluded`);
