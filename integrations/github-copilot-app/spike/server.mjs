// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
import { readFile } from 'node:fs/promises';
// The content-free package includes only the locked dependencies under helper/.
/** @param {string} path */
const fromDependencies = path => import(new URL(`./helper/node_modules/${path}`, import.meta.url).href);
const { McpServer } = /** @type {typeof import('../../../helper/node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js')} */ (
  await fromDependencies('@modelcontextprotocol/sdk/dist/esm/server/mcp.js')
);
const { StdioServerTransport } = /** @type {typeof import('../../../helper/node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js')} */ (
  await fromDependencies('@modelcontextprotocol/sdk/dist/esm/server/stdio.js')
);
const { z } = /** @type {typeof import('../../../helper/node_modules/zod/index.js')} */ (await fromDependencies('zod/index.js'));
const manifest = /** @type {unknown} */ (JSON.parse(await readFile(new URL('./plugin.json', import.meta.url), 'utf8')));
if (!manifest || typeof manifest !== 'object' || !('version' in manifest) || typeof manifest.version !== 'string') {
  throw new Error('Invalid loader probe manifest version.');
}
const { version } = manifest;
const server = new McpServer({ name: 'page-as-context-loader-probe', version });
server.registerTool('loader_probe', {
  description: 'Echo a content-free test nonce. Cannot access browsers or credentials.',
  inputSchema: { nonce: z.string().regex(/^[a-zA-Z0-9-]{1,64}$/) },
}, async ({ nonce }) => ({ content: [{ type: 'text', text: JSON.stringify({ nonce, browserAccess: false }) }] }));
await server.connect(new StdioServerTransport());
