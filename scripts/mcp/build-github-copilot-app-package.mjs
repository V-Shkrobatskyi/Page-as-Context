// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
import { readFile, writeFile, mkdir, cp } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { helperDependencies, packageInventory, packageRepo as repo, packagedNode, readPackageManifest, sha256, stageNodeRuntime, stagePackageHelper, verifyNodeArchive } from './package-build-io.mjs';
import { packageUserGuide } from './package-user-guide.mjs';

const { values } = parseArgs({ options: {
  archive: { type: 'string' }, output: { type: 'string' }, version: { type: 'string' }, probe: { type: 'boolean', default: false },
} });
if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('This package targets macOS Apple silicon only.');
const source = join(repo, 'integrations/github-copilot-app', values.probe ? 'spike' : 'package');
const manifest = await readPackageManifest(join(source, 'plugin.json'));
manifest.version = values.version ?? manifest.version;
if (!values.archive || !values.output || typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+$/u.test(manifest.version)) throw new Error('Pass --archive, a new --output directory and an optional semantic --version.');
const archive = resolve(values.archive), output = resolve(values.output);
await verifyNodeArchive(archive);
await mkdir(dirname(output), { recursive: true });
await mkdir(output); // Never overwrite an existing release.
const marketplace = join(output, 'marketplace'), plugin = join(marketplace, 'plugins/page-as-context');
await cp(source, plugin, { recursive: true, errorOnExist: true, force: false });
await writeFile(join(plugin, 'plugin.json'), JSON.stringify(manifest, null, 2) + '\n');
const userGuide = await packageUserGuide(repo, 'github-copilot-app');
await writeFile(join(plugin, 'README.md'), userGuide);
await stageNodeRuntime(archive, plugin);
// The content-free probe deliberately has no browser helper implementation.
await stagePackageHelper(repo, plugin, !values.probe);
await writeFile(join(plugin, 'DEPENDENCIES.json'), JSON.stringify({ node: packagedNode, packages: await helperDependencies(plugin) }, null, 2) + '\n');
await mkdir(join(marketplace, '.github/plugin'), { recursive: true });
await writeFile(join(marketplace, '.github/plugin/marketplace.json'), JSON.stringify({
  name: values.probe ? 'page-as-context-copilot-app-probe' : 'page-as-context-copilot-app',
  owner: { name: 'Vitalii Shkrobatskyi' },
  plugins: [{ name: manifest.name, source: './plugins/page-as-context', version: manifest.version, description: manifest.description }],
}, null, 2) + '\n');
const files = await packageInventory(marketplace);
await writeFile(join(marketplace, 'PACKAGE.json'), JSON.stringify({ format: 1, version: manifest.version, platform: 'darwin', arch: 'arm64', files }, null, 2) + '\n');
await writeFile(join(output, 'README.md'), userGuide);
const zip = `Page-as-Context-GitHub-Copilot-App-${manifest.version}-macOS-arm64${values.probe ? '-probe' : ''}-plugin.zip`;
execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', marketplace, join(output, zip)]);
await writeFile(join(output, 'SHA256SUMS.txt'), `${sha256(await readFile(join(output, zip)))}  ${zip}\n`);
console.log(JSON.stringify({ marketplace, archive: join(output, zip), version: manifest.version, probe: values.probe, actualClientAcceptance: false, packageFiles: Object.keys(files).length }));
