// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import { mkdir, cp, writeFile } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { helperDependencies, packageInventory, packageRepo as repo, packagedNode, stageNodeRuntime, stagePackageHelper, verifyNodeArchive } from './package-build-io.mjs';

const { values } = parseArgs({ options: { archive: { type: 'string' }, output: { type: 'string', default: 'artifacts/mcp/chatgpt-spike' } } });
if (!values.archive) throw new Error('Pass --archive pointing to the official node-v24.10.0-darwin-arm64.tar.gz archive.');
if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('This spike targets macOS arm64 only.');
const archive = resolve(values.archive), output = resolve(values.output);
await verifyNodeArchive(archive);
// Never delete or overwrite an existing build or unrelated directory.
await mkdir(dirname(output), { recursive: true });
await mkdir(output, { recursive: false });
const plugin = join(output, 'plugins/page-as-context-package-spike');
await mkdir(join(output, '.agents/plugins'), { recursive: true });
await cp(join(repo, 'integrations/chatgpt/spike'), plugin, { recursive: true });
await stageNodeRuntime(archive, plugin);
await stagePackageHelper(repo, plugin);
await writeFile(join(plugin, 'DEPENDENCIES.json'), JSON.stringify({ node: packagedNode, packages: await helperDependencies(plugin) }, null, 2) + '\n');
await writeFile(join(output, '.agents/plugins/marketplace.json'), JSON.stringify({ name: 'page-as-context-local', interface: { displayName: 'Page as Context local tests' },
  plugins: [{ name: 'page-as-context-package-spike', source: { source: 'local', path: './plugins/page-as-context-package-spike' },
    policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Developer Tools' }] }, null, 2) + '\n');
const hashes = await packageInventory(output);
await writeFile(join(output, 'SHA256SUMS.json'), JSON.stringify(hashes, null, 2) + '\n');
console.log(`Built content-free ChatGPT marketplace: ${output}`);
