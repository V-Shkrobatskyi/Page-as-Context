// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';
import { Client } from '../../helper/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../../helper/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';
import { requireObject } from '../browser-check-data.mjs';
import { packageInventory } from './package-build-io.mjs';
import { callObject, readObject } from './package-check-io.mjs';

const { values } = parseArgs({ options: { marketplace: { type: 'string' }, installed: { type: 'string' } } });
if (!values.marketplace || !values.installed) throw new Error('Provide --marketplace and --installed paths.');
const marketplace = resolve(values.marketplace), installed = resolve(values.installed);
const hashes = await readObject(join(marketplace, 'SHA256SUMS.json'));
const prefix = 'plugins/page-as-context-package-spike/';
const expected = Object.fromEntries(Object.entries(hashes).filter(([path]) => path.startsWith(prefix))
  .map(([path, hash]) => [path.slice(prefix.length), hash]));
const inventory = await packageInventory(installed);
assert.deepEqual({ ...inventory }, expected, 'Installed spike files differ from the recorded inventory.');
const count = Object.keys(inventory).length;
const manifest = await readObject(join(installed, 'mcp.json'));
const servers = requireObject(manifest.mcpServers, 'MCP server manifest');
const { command, args } = requireObject(servers['page-as-context-package-spike'], 'ChatGPT spike entry');
assert.ok(typeof command === 'string' && Array.isArray(args) && args.every(arg => typeof arg === 'string'), 'Invalid spike command or arguments.');
const client = new Client({ name: 'page-as-context-installed-package-check', version: '0.1.0' });
assert.match(command, /^\.\/[^$]+$/u, 'Portable bundled command must be a contained ./ path.');
const transport = new StdioClientTransport({ command: resolve(installed, command), args: args.map(arg => arg.replaceAll('${PLUGIN_ROOT}', installed)), cwd: '/private/tmp',
  env: { PATH: '/usr/bin:/bin', PAC_PACKAGE_SPIKE_ROUTE: join(marketplace, 'nonexistent-route.json') }, stderr: 'pipe' });
try {
  await client.connect(transport);
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['package_probe', 'transport_probe']);
  const nonce = 'pac_chatgpt_install_001';
  const result = await callObject(client, 'package_probe', { nonce });
  assert.deepEqual(result, { ok: true, nonce, node: 'v24.10.0', platform: 'darwin', arch: 'arm64', bundledRuntime: true, installedCache: true, pageAccess: false });
  await assert.rejects(client.callTool({ name: 'package_probe', arguments: { nonce, extra: true } }), /16–80/u);
  await assert.rejects(client.callTool({ name: 'read_page_context', arguments: { nonce } }), /16–80/u);
  assert.equal((await client.callTool({ name: 'transport_probe', arguments: { nonce } })).isError, true);
  console.log(JSON.stringify({ passed: true, installedFilesVerified: count, result, checks: ['manifest expansion', 'cache inventory hashes', 'bundled runtime', 'minimal PATH', 'cwd outside checkout', 'strict arguments', 'no page tools', 'missing route fails closed'], limitation: 'SDK process test; actual ChatGPT assistant invocation remains required.' }, null, 2));
} finally { await client.close(); }
