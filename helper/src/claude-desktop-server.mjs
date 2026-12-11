// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { MCP_INSTRUCTIONS, toolCatalog, validateToolArguments, toolResult, WRITE_TOOL_ACTIONS } from './catalog.mjs';
import { browserSetup } from './browser-setup.mjs';
import { packageClient, BROWSER_PROFILE_INSTRUCTIONS } from './package-client.mjs';
import { join } from 'node:path';

/** @typedef {'chrome' | 'firefox'} Browser */
/** @typedef {import('./package-client.mjs').ProfileClient} ProfileClient */
/** @typedef {import('@modelcontextprotocol/sdk/types.js').Tool} Tool */
/**
 * @typedef {object} DesktopSetup
 * @property {Tool[]} tools
 * @property {(name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>} call
 * @property {() => Promise<void>} close
 */
/** @typedef {{ bridge: ProfileClient, setup: DesktopSetup }} DesktopRoute */
/** @type {ReadonlyArray<Browser>} */
const browsers = ['chrome', 'firefox'];
const instructions = `${MCP_INSTRUCTIONS} ${BROWSER_PROFILE_INSTRUCTIONS} This extension supports Chrome and Firefox together. Ask which browser the user wants to connect, then use chrome_* or firefox_* tools consistently. Never switch browsers or retry a write through the other route after a failure. Each browser needs separate pairing and tab grants. For setup, call the browser's setup_status, obtain its instance and extension IDs, then prepare_browser_setup. Show the returned changes and obtain explicit user approval before confirm_browser_setup; existing approval for that same current plan is sufficient. The user compares the pairing code and approves in the browser; never approve on their behalf. Automatic mode connects the bridge; use Retry connection if needed. Manual mode requires Start helper connection. After pairing, ask the user to grant Read or Write again on each tab. Adding another browser registration may restart the bridge and end existing tab connections; explain changes reported by preparation. Use cancel_browser_setup to cancel; failed or cancelled pairing leaves existing profiles configured. Never reset profiles, transfer grants, or replay denied or outcome-unknown writes. No installation-time browser selection or extension restart is needed to choose the other browser.`;

/**
 * Keep connection, snapshot, operation and setup IDs inside the selected route.
 * @param {{ routes: Record<Browser, DesktopRoute>, version: string }} options
 */
export function createDesktopServer({ routes, version }) {
  const server = new Server({ name: 'page-as-context', title: 'Page as Context', version },
    { capabilities: { tools: { listChanged: true } }, instructions });
  const pageTools = toolCatalog();
  /** @type {Map<string, { browser: Browser, name: string, setup: boolean }>} */
  const names = new Map();
  for (const browser of browsers) {
    for (const { name } of pageTools) names.set(`${browser}_${name}`, { browser, name, setup: false });
    for (const { name } of routes[browser].setup.tools) names.set(`${browser}_${name}`, { browser, name, setup: true });
  }
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const groups = await Promise.all(browsers.map(async browser => {
      const route = routes[browser];
      // Discovery describes supported operations, not this browser's live grants.
      await route.bridge.request({ tool: 'list-tools', arguments: {} }).catch(() => undefined);
      const tools = [...pageTools, ...route.setup.tools];
      return tools.map(tool => ({ ...tool, name: `${browser}_${tool.name}`, description: `${browser === 'chrome' ? 'Chrome' : 'Firefox'}: ${tool.description}` }));
    }));
    return { tools: groups.flat() };
  });
  server.setRequestHandler(CallToolRequestSchema, async request => {
    const target = names.get(request.params.name);
    if (!target) throw new McpError(ErrorCode.InvalidParams, 'Unknown browser tool.');
    const route = routes[target.browser], { name } = target;
    if (target.setup) {
      let value;
      try { value = await route.setup.call(name, request.params.arguments ?? {}); }
      catch { throw new McpError(ErrorCode.InvalidParams, 'Invalid setup arguments.'); }
      // Setup has its own pending/cancelled status semantics, separate from writes.
      return { ...(value.error ? { isError: true } : {}), content: [{ type: 'text', text: JSON.stringify(value) }] };
    }
    let args;
    try { args = validateToolArguments(name, request.params.arguments); }
    catch { throw new McpError(ErrorCode.InvalidParams, 'Invalid tool arguments.'); }
    try {
      const value = await route.bridge.request({ tool: name, arguments: args });
      if (!value) throw new Error('not-connected');
      return toolResult(value);
    } catch {
      return toolResult(Object.hasOwn(WRITE_TOOL_ACTIONS, name)
        ? { operationId: args.operationId, status: 'outcome-unknown', error: 'outcome-unknown' }
        : { error: 'not-connected', instructions: `Check ${target.browser} setup and tab sharing. Do not substitute another browser.` });
    }
  });
  const unwatch = browsers.map(browser => routes[browser].bridge.onToolsChanged(() => {
    void server.sendToolListChanged().catch(() => {});
  }));
  let closing;
  const close = () => closing ??= (async () => {
    for (const stop of unwatch) stop();
    await Promise.allSettled(browsers.map(async browser => {
      routes[browser].bridge.close();
      await routes[browser].setup.close();
    }));
    await server.close();
  })();
  return { server, close };
}

/**
 * @param {object} options
 * @param {string} options.directory
 * @param {string} options.licensePath
 * @param {NonNullable<Parameters<typeof browserSetup>[0]['installOptions']>} [options.installOptions]
 * @param {string} options.version
 * @param {import('node:stream').Readable} [options.input]
 * @param {import('node:stream').Writable} [options.output]
 */
export async function serveDesktopMcp({ directory, licensePath, installOptions = {}, version, input = process.stdin, output = process.stdout }) {
  const profileDirectory = join(directory, 'claude/profiles');
  /** @param {Browser} browser */
  const makeRoute = browser => {
    const bridge = packageClient(browser, directory, profileDirectory);
    const setup = browserSetup({ browser, directory, profileDirectory, onActivated: () => bridge.refresh(),
      clientName: `Claude Desktop — ${browser === 'chrome' ? 'Chrome' : 'Firefox'}`, licensePath, installOptions });
    return { bridge, setup };
  };
  const routes = { chrome: makeRoute('chrome'), firefox: makeRoute('firefox') };
  const session = createDesktopServer({ routes, version });
  input.once('end', () => { void session.close(); });
  try { await session.server.connect(new StdioServerTransport(input, output, { maxBufferSize: 64 * 1024 })); }
  catch (error) { await session.close(); throw error; }
  return session;
}
