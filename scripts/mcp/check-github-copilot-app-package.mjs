// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import { readFile, mkdtemp, cp, rm, stat, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { verifyPackage } from '../../helper/src/desktop-package.mjs';
import { isFileError, isRecord } from '../../helper/src/security.mjs';

/** @param {unknown} result */
function jsonResponse(result) {
  assert.ok(isRecord(result) && Array.isArray(result.content));
  const content = /** @type {unknown} */ (result.content[0]);
  assert.ok(isRecord(content) && content.type === 'text' && typeof content.text === 'string');
  const json = /** @type {unknown} */ (JSON.parse(content.text));
  assert.ok(isRecord(json));
  return json;
}

const source = resolve(process.argv[2] ?? '');
const probe = process.argv[3] === '--probe';
if (!process.argv[2] || process.argv.length > (probe ? 4 : 3)) throw new Error('Pass MARKETPLACE [--probe]. Use its bundled runtime/node.');
assert.equal(process.version, 'v24.10.0');
assert.ok(process.execPath.endsWith('/runtime/node'));
const release = await verifyPackage(source);
const root = await mkdtemp('/private/tmp/pac-copilot-package-');
try {
  const installed = join(root, 'installed copy with spaces');
  await cp(source, installed, { recursive: true });
  await verifyPackage(installed);
  const plugin = join(installed, 'plugins/page-as-context');
  /** @param {string} path */
  const readJson = async path => {
    const json = /** @type {unknown} */ (JSON.parse(await readFile(path, 'utf8')));
    assert.ok(isRecord(json), `Expected a JSON object in ${path}.`);
    return json;
  };
  const manifest = await readJson(join(plugin, 'plugin.json'));
  assert.equal(manifest.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
  assert.equal(manifest.version, release.version);
  const supportedFields = new Set(['$schema', 'author', 'description', 'license', 'name', 'version', 'homepage', 'repository']);
  for (const field of Object.keys(manifest)) assert.ok(supportedFields.has(field), `Unexpected manifest field: ${field}`);
  for (const field of ['homepage', 'repository']) {
    const url = manifest[field];
    if (url === undefined) continue;
    assert.ok(typeof url === 'string');
    assert.equal(new URL(url).protocol, 'https:');
  }
  const catalog = await readJson(join(installed, '.github/plugin/marketplace.json'));
  assert.equal(catalog.name, `page-as-context-copilot-app${probe ? '-probe' : ''}`);
  assert.deepEqual(catalog.plugins, [{ name: manifest.name, source: './plugins/page-as-context', version: manifest.version, description: manifest.description }]);
  assert.ok((await stat(join(plugin, 'runtime/node'))).mode & 0o111);
  const config = await readJson(join(plugin, 'mcp.json'));
  assert.equal(config.$schema, 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json');
  const names = probe ? ['loader-probe'] : ['browser-chrome', 'browser-firefox'];
  const { mcpServers } = config;
  assert.ok(isRecord(mcpServers));
  assert.deepEqual(Object.keys(mcpServers).sort(), names);
  /** @param {string} path */
  const imported = path => import(pathToFileURL(join(plugin, path)).href);
  const { Client } = /** @type {typeof import('../../helper/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js')} */ (
    await imported('helper/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js'));
  const { StdioClientTransport } = /** @type {typeof import('../../helper/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js')} */ (
    await imported('helper/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js'));
  for (const name of names) {
    const browser = name.replace('browser-', '');
    /** @type {unknown} */
    const entry = mcpServers[name];
    assert.deepEqual(entry, { type: 'stdio', command: './runtime/node', args: ['${PLUGIN_ROOT}/server.mjs', ...(probe ? [] : [browser])], cwd: './', env: { NODE_OPTIONS: '', NODE_PATH: '' } });
    /** @param {string} value */
    const expand = value => value.replaceAll('${PLUGIN_ROOT}', plugin);
    const state = join(root, `state-${name}`);
    const args = entry.args.map(expand);
    if (!probe) args.push('--directory', state, '--manifest-home', join(root, 'isolated native manifests'));
    const client = new Client({ name: 'copilot-manifest-check', version: '1' });
    try {
      await client.connect(new StdioClientTransport({ command: resolve(plugin, entry.command), args, cwd: resolve(plugin, entry.cwd), env: { PATH: '/usr/bin:/bin', ...entry.env }, stderr: 'pipe' }));
      if (probe) {
        assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['loader_probe']);
        const nonce = randomUUID();
        const result = await client.callTool({ name: 'loader_probe', arguments: { nonce } });
        assert.deepEqual(jsonResponse(result), { nonce, browserAccess: false });
      } else {
        const status = await client.callTool({ name: 'setup_status', arguments: {} });
        assert.equal(jsonResponse(status).nativeInstalled, false);
        assert.deepEqual(await readdir(state).catch(error => { if (isFileError(error, 'ENOENT')) return []; throw error; }), []);
      }
    } finally { await client.close(); }
  }
  if (!probe) {
    const rejected = spawnSync(join(plugin, 'runtime/node'), [join(plugin, 'server.mjs'), 'invalid-browser', '--directory', join(root, 'invalid-state')], { encoding: 'utf8', timeout: 5000, env: { PATH: '/usr/bin:/bin' } });
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /exactly chrome or firefox/);
    const skill = await readFile(join(plugin, 'skills/browser-setup/SKILL.md'), 'utf8');
    assert.ok(skill.includes('Never approve pairing'));
    for (const browser of ['chrome', 'firefox']) {
      const result = spawnSync(join(plugin, 'runtime/node'), [fileURLToPath(new URL('./check-chatgpt-package.mjs', import.meta.url)), installed, 'github-copilot-app', browser], { encoding: 'utf8', timeout: 120000 });
      assert.equal(result.status, 0, result.stderr + result.stdout);
      process.stdout.write(result.stdout);
    }
  }
  console.log(JSON.stringify({ passed: true, probe, manifestLaunchFromCopiedArtifact: true, pathWithSpaces: true, globalNodeRequired: false, actualCopilotAppAcceptance: false }));
} finally { await rm(root, { recursive: true, force: true }); }
