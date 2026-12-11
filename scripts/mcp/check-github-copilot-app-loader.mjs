import { toolCatalog } from '../../helper/src/catalog.mjs';
// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { isFileError, isRecord } from '../../helper/src/security.mjs';

/** @param {unknown} value */
function objectList(value) {
  assert.ok(Array.isArray(value), 'Expected a list from the Copilot runtime.');
  return value.map((/** @type {unknown} */ item) => {
    assert.ok(isRecord(item), 'Expected an object in the Copilot runtime list.');
    return item;
  });
}

/**
 * @param {unknown} value
 * @param {string} field
 */
function responseList(value, field) {
  assert.ok(isRecord(value), `Expected a Copilot runtime response containing ${field}.`);
  return objectList(value[field]);
}

// Use the installed app's own SDK/runtime, without its account or persistent profile.
const { values } = parseArgs({ options: {
  sdk: { type: 'string' }, runtime: { type: 'string' }, marketplace: { type: 'string' }, probe: { type: 'boolean', default: false },
} });
if (!values.sdk || !values.runtime || !values.marketplace) throw new Error('Pass --sdk APP_SDK_INDEX --runtime APP_COPILOT --marketplace BUILT_MARKETPLACE [--probe].');
const runtime = resolve(values.runtime), marketplace = resolve(values.marketplace);
const catalog = /** @type {unknown} */ (JSON.parse(await readFile(join(marketplace, '.github/plugin/marketplace.json'), 'utf8')));
const catalogName = `page-as-context-copilot-app${values.probe ? '-probe' : ''}`;
assert.ok(isRecord(catalog));
assert.equal(catalog.name, catalogName);
const { CopilotClient, RuntimeConnection } = await import(pathToFileURL(resolve(values.sdk)).href);
const root = await mkdtemp('/private/tmp/pac-copilot-app-loader-');
const env = { ...process.env, HOME: root, COPILOT_HOME: root, NODE_OPTIONS: '', NODE_PATH: '', GH_TOKEN: '', GITHUB_TOKEN: '', COPILOT_GITHUB_TOKEN: '' };
/** @param {string[]} args */
const run = args => {
  const result = spawnSync(runtime, args, { cwd: root, env, encoding: 'utf8', timeout: 30000 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return result.stdout;
};
const listPlugins = () => objectList(JSON.parse(run(['plugin', 'list', '--json'])));
let session, client;
const timer = setTimeout(() => { console.error('App runtime loader check timed out.'); process.exit(2); }, 60000);
try {
  run(['plugin', 'marketplace', 'add', marketplace]);
  const specification = `page-as-context@${catalogName}`;
  run(['plugin', 'install', specification]);
  assert.ok(listPlugins().some(plugin => plugin.name === 'page-as-context' && plugin.enabled === true));
  client = new CopilotClient({
    connection: RuntimeConnection.forStdio({ path: runtime, env }),
    baseDirectory: root, workingDirectory: root, useLoggedInUser: false,
  });
  await client.start();
  const names = values.probe ? ['loader-probe'] : ['browser-chrome', 'browser-firefox'];
  const discovered = responseList(await client.rpc.mcp.discover({ workingDirectory: root }), 'servers');
  assert.deepEqual(discovered.filter(server => server.sourcePlugin === 'page-as-context').map(server => server.name).sort(), names);
  // No prompt or model inference is sent. Approve only the fixture tool under test.
  const toolName = values.probe ? 'loader_probe' : 'setup_status';
  session = await client.createSession({
    model: 'gpt-4.1', enableConfigDiscovery: true,
    onPermissionRequest: async (/** @type {unknown} */ request) => isRecord(request) && request.kind === 'mcp' &&
      typeof request.serverName === 'string' && names.includes(request.serverName) && typeof request.toolName === 'string' &&
      [toolName, `${request.serverName}-${toolName}`].includes(request.toolName)
      ? { kind: 'approve-once' } : { kind: 'reject', feedback: 'Only the isolated fixture check is authorized.' },
  });
  if (!values.probe) {
    await session.rpc.skills.ensureLoaded();
    const skills = responseList(await session.rpc.skills.list(), 'skills');
    assert.ok(skills.some(skill => skill.name === 'github-copilot-app-browser-setup'));
  }
  for (const serverName of names) {
    await session.rpc.mcp.startServer({ serverName });
    const tools = responseList(await session.rpc.mcp.listTools({ serverName }), 'tools');
    assert.ok(tools.some(tool => tool.name === toolName));
    if (values.probe) assert.deepEqual(tools.map(tool => tool.name), ['loader_probe']);
    else {
      assert.equal(tools.length, toolCatalog().length + 5);
      assert.ok(tools.some(tool => tool.name === 'write_elements'));
    }
  }
  await session.rpc.tools.initializeAndValidate();
  const metadata = responseList(await session.rpc.tools.getCurrentMetadata(), 'tools');
  for (const serverName of names) {
    const tool = metadata.find(tool => tool.mcpServerName === serverName && tool.mcpToolName === toolName);
    assert.ok(tool && typeof tool.name === 'string', `${serverName}/${toolName} must be offered by the real runtime.`);
    const nonce = randomUUID();
    const result = /** @type {unknown} */ (await session.rpc.tools.execute({ name: tool.name, arguments: values.probe ? { nonce } : {} }));
    assert.ok(isRecord(result));
    assert.equal(result.resultType, 'success', typeof result.error === 'string' ? result.error : 'Copilot tool execution failed.');
    assert.ok(typeof result.textResultForLlm === 'string' && result.textResultForLlm.includes(values.probe ? nonce : 'nativeInstalled'), JSON.stringify(result));
  }
  if (!values.probe) assert.equal(await readdir(join(root, '.page-as-context')).then(entries => entries.length).catch(error => { if (isFileError(error, 'ENOENT')) return 0; throw error; }), 0);
  await session.disconnect(); session = undefined;
  await client.stop(); client = undefined;
  run(['plugin', 'disable', specification]);
  const disabled = listPlugins().find(plugin => plugin.name === 'page-as-context');
  assert.equal(disabled?.enabled, false);
  run(['plugin', 'uninstall', specification]);
  run(['plugin', 'marketplace', 'remove', catalogName]);
  const remaining = listPlugins().filter(plugin => plugin.name === 'page-as-context');
  assert.deepEqual(remaining, []);
  console.log(JSON.stringify({ passed: true, probe: values.probe, appRuntime: runtime, sdk: resolve(values.sdk), localMarketplaceInstalled: true, pluginDiscovery: true, mcpLaunch: true, toolsInvoked: names.map(name => `${name}/${toolName}`), disableAndUninstall: true, isolatedProfile: true, modelInference: false, appUiAcceptance: false, liveBrowserAcceptance: false }, null, 2));
} finally {
  await session?.disconnect().catch(() => {});
  await client?.stop().catch(() => {});
  clearTimeout(timer);
  await rm(root, { recursive: true, force: true });
}
