// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import { setTimeout as delay } from 'node:timers/promises';
import { bridgeClient, validateCredential } from './client.mjs';
import { ensureBroker } from './startup.mjs';
import { isRecord } from './security.mjs';

/** @typedef {{ status: 'waiting-for-browser' | 'approved' } | { status: 'pending', code: string }} PairingStatus */
/**
 * @typedef {object} PairingOptions
 * @property {string} [name]
 * @property {(status: PairingStatus) => void} [onStatus]
 * @property {number} [connectTimeout]
 * @property {number} [approvalTimeout]
 * @property {number} [pollInterval]
 * @property {AbortSignal} [signal]
 */

/**
 * Only the idempotent pairing handshake is polled; never page tools or write operations.
 * @param {import('./security.mjs').NativeConfiguration} config
 * @param {unknown} credential
 * @param {PairingOptions} [options]
 */
export async function pairClient(config, credential, { name: clientName, onStatus = () => {}, connectTimeout = 60000, approvalTimeout = 120000, pollInterval = 500, signal } = {}) {
  signal?.throwIfAborted();
  validateCredential(credential);
  const name = clientName === undefined ? `page-as-context-${credential.browser}` : clientName;
  if (typeof name !== 'string' || !name.length || name.length > 80 || name.trim() !== name || /[\p{Cc}\p{Cf}]/u.test(name)) throw new Error('invalid-client-name');
  await ensureBroker(config);
  signal?.throwIfAborted();
  const bridge = await bridgeClient(config, credential);
  const abort = () => bridge.close();
  signal?.addEventListener('abort', abort, { once: true });
  let deadline = Date.now() + connectTimeout, code, waiting = false;
  try {
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      let result;
      try { result = await bridge.request({ tool: 'pair', arguments: { name } }); }
      catch (error) {
        if (!(error instanceof Error) || error.message !== 'not-connected' || bridge.closed) throw error;
        if (!waiting) { onStatus({ status: 'waiting-for-browser' }); waiting = true; }
        await delay(Math.min(pollInterval, Math.max(1, deadline - Date.now())), undefined, { signal });
        continue;
      }
      if (isRecord(result) && result.status === 'approved') { onStatus({ status: 'approved' }); return; }
      if (!isRecord(result) || result.status !== 'pending' || typeof result.code !== 'string' || !/^[A-F0-9]{8}$/u.test(result.code)) throw new Error('pairing-rejected');
      if (!code) {
        code = result.code; deadline = Date.now() + approvalTimeout;
        onStatus({ status: 'pending', code });
      } else if (code !== result.code) throw new Error('pairing-code-changed');
      await delay(Math.min(pollInterval, Math.max(1, deadline - Date.now())), undefined, { signal });
    }
    throw new Error(code ? 'pairing-approval-timeout' : 'browser-connection-timeout');
  } finally { signal?.removeEventListener('abort', abort); bridge.close(); }
}
