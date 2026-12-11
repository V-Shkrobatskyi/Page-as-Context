// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import { build } from 'vite';
import { fileURLToPath } from 'node:url';
const entries = /** @type {const} */ ([
  ['explicit-browser-dispatcher', '../src/mcp/dispatcher.ts'],
  ['sdk-generic-server', '../helper/node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js'],
]);
for (const [name, path] of entries) {
  const result = await build({ configFile: false, logLevel: 'error', build: { write: false, minify: true, lib: { entry: fileURLToPath(new URL(path, import.meta.url)), formats: ['es'], fileName: name } } });
  const output = (Array.isArray(result) ? result : [result]).flatMap(buildResult => {
    if (!('output' in buildResult)) throw new Error(`Expected a one-off build for ${name}.`);
    return buildResult.output;
  });
  const chunks = output.filter(item => item.type === 'chunk');
  const code = chunks.map(item => item.code).join('\n');
  console.log(JSON.stringify({ name, javascriptBytes: Buffer.byteLength(code), chunks: chunks.length,
    nodeBuiltinImport: /(?:from|import)\s*['"](?:node:|fs['"]|net['"]|http['"])/u.test(code) }));
}
