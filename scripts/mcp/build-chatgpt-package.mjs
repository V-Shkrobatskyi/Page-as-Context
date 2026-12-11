// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
import { readFile, writeFile, mkdir, cp } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { compactChatgptPackage } from './chatgpt-upload.mjs';
import { helperDependencies, packageInventory, packageRepo as repo, packagedNode, readPackageManifest, sha256, stageNodeRuntime, stagePackageHelper, verifyNodeArchive } from './package-build-io.mjs';
import { packageUserGuide } from './package-user-guide.mjs';

const { values } = parseArgs({ options: { archive: { type: 'string' }, output: { type: 'string' }, version: { type: 'string' }, client: { type: 'string', default: 'chatgpt' } } });
if (!['chatgpt', 'claude-code', 'antigravity'].includes(values.client)) throw new Error('Select chatgpt, claude-code or antigravity.');
const integration = values.client === 'claude-code' ? 'claude' : values.client;
const sourceManifest = await readPackageManifest(join(repo, `integrations/${integration}/package/plugin.json`));
const version = values.version ?? sourceManifest.version;
if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('This package targets macOS Apple silicon only.');
if (!values.archive || !values.output || typeof version !== 'string' || !/^\d+\.\d+\.\d+$/u.test(version)) throw new Error('Pass --archive, a new --output directory, and an optional semantic --version.');
const archive = resolve(values.archive), output = resolve(values.output);
await verifyNodeArchive(archive);
await mkdir(dirname(output), { recursive: true }); await mkdir(output);
const marketplace = join(output, values.client === 'antigravity' ? 'bundle' : 'marketplace'), plugin = join(marketplace, 'plugins/page-as-context');
await cp(join(repo, `integrations/${integration}/package`), plugin, { recursive: true });
const userGuide = await packageUserGuide(repo, integration);
await writeFile(join(plugin, 'README.md'), userGuide);
const manifest = { ...sourceManifest, version };
await writeFile(join(plugin, 'plugin.json'), JSON.stringify(manifest, null, 2) + '\n');
if (values.client === 'claude-code') {
  await writeFile(join(plugin, '.claude-plugin/plugin.json'), JSON.stringify(manifest, null, 2) + '\n');
  const desktop = await readPackageManifest(join(plugin, 'manifest.json')); desktop.version = version;
  await writeFile(join(plugin, 'manifest.json'), JSON.stringify(desktop, null, 2) + '\n');
}
await stageNodeRuntime(archive, plugin);
await stagePackageHelper(repo, plugin);
const runtimeDetails = values.client === 'chatgpt' ? await compactChatgptPackage(plugin) : {};
await writeFile(join(plugin, 'DEPENDENCIES.json'), JSON.stringify({ node: { ...packagedNode, ...runtimeDetails }, packages: await helperDependencies(plugin) }, null, 2) + '\n');
if (values.client === 'claude-code') {
  await mkdir(join(marketplace, '.claude-plugin'), { recursive: true });
  await writeFile(join(marketplace, '.claude-plugin/marketplace.json'), JSON.stringify({ name: 'page-as-context-local', owner: { name: 'Vitalii Shkrobatskyi' }, plugins: [{ name: 'page-as-context', source: './plugins/page-as-context' }] }, null, 2) + '\n');
} else if (values.client === 'chatgpt') {
  await mkdir(join(marketplace, '.agents/plugins'), { recursive: true });
  await writeFile(join(marketplace, '.agents/plugins/marketplace.json'), JSON.stringify({ name: 'page-as-context-desktop', interface: { displayName: 'Page as Context' }, plugins: [{ name: 'page-as-context', source: { source: 'local', path: './plugins/page-as-context' }, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Productivity' }] }, null, 2) + '\n');
}
const files = await packageInventory(marketplace);
await writeFile(join(marketplace, 'PACKAGE.json'), JSON.stringify({ format: 1, version, platform: 'darwin', arch: 'arm64', files }, null, 2) + '\n');
await writeFile(join(output, 'README.md'), userGuide);
const label = { chatgpt: 'ChatGPT', 'claude-code': 'Claude-Code', antigravity: 'Antigravity' }[values.client];
const zip = `Page-as-Context-${label}-${version}-macOS-arm64-plugin.zip`;
const archives = [zip];
if (values.client === 'chatgpt') {
  // The desktop upload expects one plugin, not a marketplace wrapper. Keep a
  // separate marketplace distribution for folder-based installation.
  /**
   * @param {string} source
   * @param {string} name
   */
  const pack = (source, name) => JSON.parse(execFileSync('python3', [join(repo, 'scripts/mcp/plugin-archive.py'), source, '--output', join(output, name)], { encoding: 'utf8' }));
  const upload = pack(plugin, zip);
  const marketplaceZip = `Page-as-Context-${label}-${version}-macOS-arm64-marketplace.zip`;
  const catalog = pack(marketplace, marketplaceZip);
  archives.push(marketplaceZip);
  await writeFile(join(output, 'ARCHIVE-CHECK.json'), JSON.stringify({ version, upload, marketplace: catalog,
    limitsSource: 'https://developers.openai.com/plugins/deploy/submission-errors',
    limitation: 'Published portal limits checked; desktop UI import requires separate acceptance.' }, null, 2) + '\n');
} else {
  execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', marketplace, join(output, zip)]);
}
await writeFile(join(output, 'SHA256SUMS.txt'), (await Promise.all(archives.map(async name => `${sha256(await readFile(join(output, name)))}  ${name}\n`))).join(''));
console.log(JSON.stringify({ marketplace, archive: join(output, zip), version, platform: 'macOS arm64', setupApp: false, packageFiles: Object.keys(files).length }));
