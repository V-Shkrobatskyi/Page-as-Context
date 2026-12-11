// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { isRecord } from '../../helper/src/security.mjs';

/**
 * Read-only plugin discovery through the client's loader. No turns.
 * @param {object} options
 * @param {string} options.executable
 * @param {string | undefined} options.marketplacePath
 * @param {string} options.pluginId
 * @param {string} options.pluginName
 * @param {string[]} options.serverNames
 * @param {string[]} options.toolNames
 * @param {boolean} [options.checkServerVersions]
 */
export function inspectChatGPTLoader({ executable, marketplacePath, pluginId, pluginName, serverNames, toolNames, checkServerVersions = false }) {
  if (!marketplacePath) throw new Error('Provide the absolute marketplace.json path.');
  const marketplace = resolve(marketplacePath);
  const expectedServers = [...serverNames].sort();
  const expectedTools = [...toolNames].sort();
  const child = spawn(executable, ['app-server', '--stdio'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout });
  let settled = false, expectedId = 1;
  /** @type {{ passed: true, pluginId: string, version: string, mcpServers: string[], limitation: string } | undefined} */
  let discovery;

  /**
   * @param {string} method
   * @param {Record<string, unknown>} params
   */
  function send(method, params) {
    child.stdin.write(JSON.stringify({ id: expectedId, method, params }) + '\n');
  }
  /** @param {unknown} [error] */
  function finish(error) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    lines.close();
    child.kill();
    if (error) {
      console.error(error instanceof Error ? error.message : 'Plugin discovery failed.');
      process.exitCode = 1;
    }
  }

  const timer = setTimeout(() => finish(new Error('Plugin discovery timed out.')), 15000);
  child.once('error', finish);
  child.stdin.on('error', finish);
  child.once('close', () => finish(new Error('App-server exited before plugin discovery completed.')));
  // Discard diagnostics from unrelated plugins and the user's configuration.
  child.stderr.resume();
  lines.on('line', line => {
    if (settled) return;
    let response;
    try { response = /** @type {unknown} */ (JSON.parse(line)); } catch { return; }
    if (!isRecord(response) || response.id !== expectedId) return;
    try {
      if (response.error != null) {
        const code = isRecord(response.error) && typeof response.error.code === 'number' ? response.error.code : 'unknown';
        throw new Error(`Plugin discovery RPC failed (${code}).`);
      }
      const { result } = response;
      assert.ok(isRecord(result), 'Expected a plugin discovery response object.');
      if (expectedId === 1) {
        child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
        expectedId = 2;
        send('plugin/read', { pluginName, marketplacePath: marketplace });
        return;
      }
      if (expectedId === 2) {
        const { plugin } = result;
        assert.ok(isRecord(plugin) && isRecord(plugin.summary), 'Expected a plugin summary from the loader.');
        const { id, localVersion, installed, enabled } = plugin.summary;
        assert.ok(installed === true && enabled === true, 'The plugin must be installed and enabled.');
        assert.ok(typeof id === 'string' && typeof localVersion === 'string', 'Expected a plugin ID and version.');
        const { mcpServers } = plugin;
        assert.ok(Array.isArray(mcpServers) && mcpServers.every(name => typeof name === 'string'), 'Expected a list of MCP server names.');
        assert.deepEqual([...mcpServers].sort(), expectedServers, 'The plugin must expose its declared MCP servers.');
        discovery = { passed: true, pluginId: id, version: localVersion, mcpServers,
          limitation: 'Loader discovery only; an actual assistant tool invocation remains required.' };
        expectedId = 3;
        send('mcpServerStatus/list', { limit: 100, detail: 'toolsAndAuthOnly' });
        return;
      }

      assert.ok(discovery && Array.isArray(result.data), 'Expected an MCP server status list.');
      const { version } = discovery;
      const ownServers = result.data.filter(isRecord).filter(server => server.pluginId === pluginId);
      assert.equal(ownServers.length, expectedServers.length, 'The app-server must discover every MCP connection for this plugin.');
      const servers = ownServers.map(server => {
        assert.ok(server.toolsError === null, 'Client tool discovery must succeed.');
        assert.ok(isRecord(server.tools), 'Expected an MCP tool inventory.');
        assert.deepEqual(Object.keys(server.tools).sort(), expectedTools);
        if (!checkServerVersions) return { tools: expectedTools };
        assert.ok(typeof server.name === 'string' && isRecord(server.serverInfo), 'Expected MCP server metadata.');
        assert.equal(server.serverInfo.version, version);
        return { name: server.name, version: server.serverInfo.version, tools: expectedTools };
      });
      console.log(JSON.stringify(discovery, null, 2));
      console.log(JSON.stringify({ clientToolDiscovery: true, ...(checkServerVersions ? { servers } : { tools: expectedTools }) }, null, 2));
      finish();
    } catch (error) { finish(error); }
  });
  send('initialize', { clientInfo: { name: 'pac-package-loader-check', title: null, version: '0.1.0' }, capabilities: { experimentalApi: true, requestAttestation: false } });
}
