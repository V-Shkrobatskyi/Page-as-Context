// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { launch } from './mcp/browser-protocol.mjs';

/** @param {import('node:http').Server} server */
export async function listenOnLoopback(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(undefined);
    });
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object', 'Fixture server did not bind to a TCP port');
  return `http://127.0.0.1:${address.port}`;
}

/**
 * @param {{ protocol: import('./mcp/browser-protocol.mjs').Protocol, stop: () => Promise<void> } | undefined} runtime
 * @param {import('node:http').Server} server
 * @param {string} profile
 */
export async function closeBrowserFixture(runtime, server, profile) {
  runtime?.protocol.close();
  try { await runtime?.stop(); } finally {
    try { await new Promise(resolve => server.close(resolve)); }
    finally { await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  }
}

/**
 * @param {string} html
 * @param {(fixture: { profile: string, extension: string, origin: string, startBrowser: () => Promise<import('./mcp/browser-protocol.mjs').Protocol> }) => Promise<void>} run
 */
export async function withChromeFixture(html, run) {
  const profile = await mkdtemp(resolve(tmpdir(), 'context-selection-security-'));
  const extension = resolve(profile, 'extension');
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'text/html');
    response.end(html);
  });
  /** @type {Awaited<ReturnType<typeof launch>> | undefined} */
  let runtime;
  try {
    await mkdir(extension);
    const origin = await listenOnLoopback(server);
    await run({
      profile,
      extension,
      origin,
      async startBrowser() {
        runtime = await launch('chrome', profile, process.env.CHROME_BINARY, { detailedErrors: true });
        return runtime.protocol;
      },
    });
  } finally {
    await closeBrowserFixture(runtime, server, profile);
  }
}
