// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isFileError, isRecord } from '../../helper/src/security.mjs';

/** @typedef {import('../../helper/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js').Client} McpClient */
/** @typedef {import('../../helper/src/security.mjs').NativeConfiguration} NativeConfiguration */

/** @param {string} path */
export async function readObject(path) {
  const result = /** @type {unknown} */ (JSON.parse(await readFile(path, 'utf8')));
  assert.ok(isRecord(result), `Expected a JSON object in ${path}.`);
  return result;
}

/** @param {unknown} result */
export function toolResponse(result) {
  assert.ok(isRecord(result) && Array.isArray(result.content), 'Expected MCP response content.');
  const item = /** @type {unknown} */ (result.content[0]);
  assert.ok(isRecord(item) && item.type === 'text' && typeof item.text === 'string', 'Expected an MCP text response.');
  const response = /** @type {unknown} */ (JSON.parse(item.text));
  assert.ok(isRecord(response), 'Expected MCP response text to contain a JSON object.');
  return response;
}

/**
 * @param {McpClient} client
 * @param {string} name
 * @param {Record<string, unknown>} args
 */
export async function callObject(client, name, args) {
  return toolResponse(await client.callTool({ name, arguments: args }));
}

/**
 * @param {NativeConfiguration} config
 * @param {typeof import('../../helper/src/startup.mjs').brokerReady} brokerReady
 */
export async function waitBroker(config, brokerReady) {
  for (let attempt = 0; attempt < 200; attempt++) {
    try { return await brokerReady(config); }
    catch (error) {
      if (!(error instanceof Error && error.message === 'broker-unavailable') &&
        !isFileError(error, 'ENOENT') && !isFileError(error, 'ECONNREFUSED')) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('Setup did not start the broker.');
}

export const fixturePairingCode = 'A1B2C3D4';

/**
 * @param {NativeConfiguration} config
 * @param {string} browser
 * @param {string} extensionId
 * @param {string} instanceId
 */
export function fixtureNativeHello(config, browser, extensionId, instanceId) {
  return { type: 'hello', role: 'native', protocol: config.protocol, instanceId, browser,
    caller: browser === 'chrome' ? `chrome-extension://${extensionId}/` : extensionId, secret: config.hostSecret };
}

/**
 * @param {(name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>} call
 * @param {string} requestId
 * @param {'pending' | 'approved'} expected
 */
async function waitForPairing(call, requestId, expected) {
  const deadline = Date.now() + 5000;
  do {
    const job = await call('get_pairing_status', { requestId });
    if (job.status === expected) return job;
    if (job.status === 'failed' || job.status === 'cancelled') {
      const reason = typeof job.error === 'string' ? job.error : job.status;
      throw new Error(`Synthetic pairing stopped before ${expected}: ${reason}.`);
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  throw new Error(`Synthetic pairing did not reach ${expected}.`);
}

/**
 * @param {(name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>} call
 * @param {string} requestId
 * @param {Promise<unknown>} nativeReady
 * @param {() => void} approve
 */
export async function approveFixturePairing(call, requestId, nativeReady, approve) {
  await nativeReady;
  assert.equal((await waitForPairing(call, requestId, 'pending')).code, fixturePairingCode);
  approve();
  assert.equal((await waitForPairing(call, requestId, 'approved')).code, undefined);
}
