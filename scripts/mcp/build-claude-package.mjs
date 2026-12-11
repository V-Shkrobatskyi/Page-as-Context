// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
import { readFile, writeFile, mkdir, cp, copyFile } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { packExtension, getAllFilesWithCount, VERSIONED_MANIFEST_SCHEMAS } from '../../integrations/claude/node_modules/@anthropic-ai/mcpb/dist/index.js';

import { listPackageFiles, packageRepo as repo, packagedNode, sha256, stageNodeRuntime, stagePackageHelper, verifyNodeArchive } from './package-build-io.mjs';
import { packageUserGuide } from './package-user-guide.mjs';

const { values } = parseArgs({ options: { archive: { type: 'string' }, output: { type: 'string' } } });
if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('This package targets macOS Apple silicon only.');
if (!values.archive || !values.output) throw new Error('Pass --archive and a new --output directory.');
const archive = resolve(values.archive), output = resolve(values.output);
await verifyNodeArchive(archive);
const tooling = JSON.parse(await readFile(join(repo, 'integrations/claude/node_modules/@anthropic-ai/mcpb/package.json'), 'utf8'));
if (tooling.version !== '2.1.2') throw new Error('Install the pinned MCPB tooling with npm ci --prefix integrations/claude.');
await mkdir(dirname(output), { recursive: true }); await mkdir(output);
const bundle = join(output, 'bundle');
await cp(join(repo, 'integrations/claude/package'), bundle, { recursive: true });
await stageNodeRuntime(archive, bundle);
await stagePackageHelper(repo, bundle);
const userGuide = await packageUserGuide(repo, 'claude');
await writeFile(join(bundle, 'README.md'), userGuide);
await writeFile(join(output, 'README.md'), userGuide);
await copyFile(join(repo, 'helper/LICENSE'), join(bundle, 'LICENSE'));
// Preserve the exact dependency lock even though the packer excludes package-lock.json.
await copyFile(join(repo, 'helper/package-lock.json'), join(bundle, 'DEPENDENCY-LOCK.json'));
await writeFile(join(bundle, 'DEPENDENCIES.json'), JSON.stringify({ node: packagedNode,
  sdk: '1.32.2', manifestSchema: '0.3', buildTool: { name: tooling.name, version: tooling.version, license: tooling.license } }, null, 2) + '\n');
await listPackageFiles(bundle);
const manifest = VERSIONED_MANIFEST_SCHEMAS['0.3'].parse(JSON.parse(await readFile(join(bundle, 'manifest.json'), 'utf8')));
const packed = getAllFilesWithCount(bundle).files;
const files = Object.fromEntries(Object.entries(packed).sort(([a], [b]) => a.localeCompare(b)).map(([path, value]) => [path, sha256(value.data)]));
await writeFile(join(bundle, 'PACKAGE.json'), JSON.stringify({ format: 1, client: 'claude', version: manifest.version, platform: 'darwin', arch: 'arm64', files }, null, 2) + '\n');
const filename = `Page-as-Context-Claude-${manifest.version}-macOS-arm64.mcpb`;
if (!await packExtension({ extensionPath: bundle, outputPath: join(output, filename), silent: true })) throw new Error('MCPB packaging failed.');
await writeFile(join(output, 'SHA256SUMS.txt'), `${sha256(await readFile(join(output, filename)))}  ${filename}\n`);
console.log(JSON.stringify({ archive: join(output, filename), version: manifest.version, schema: '0.3', tooling: tooling.version, bundledNode: '24.10.0', packageFiles: Object.keys(files).length + 1 }));
