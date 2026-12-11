// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import { isWriteTool, MCP_WRITE_TIMEOUTS } from './catalog.mjs';
import { randomUUID } from 'node:crypto';
import { connectSocket } from './broker.mjs';
import { readFrames, writeFrame, createAssembly } from './framing.mjs';
import { PROTOCOL, idValid, isRecord } from './security.mjs';

/**
 * @typedef {object} Credential
 * @property {1} protocol
 * @property {'chrome' | 'firefox'} browser
 * @property {string} instanceId
 * @property {string} credentialId
 * @property {string} secret
 */

/**
 * @param {unknown} credential
 * @returns {asserts credential is Credential}
 */
export function validateCredential(credential) {
  if (!isRecord(credential) || credential.protocol !== PROTOCOL || !idValid(credential.instanceId) || !idValid(credential.credentialId) ||
    credential.browser !== 'chrome' && credential.browser !== 'firefox' || typeof credential.secret !== 'string' || credential.secret.length !== 43) throw new Error('invalid-credential');
}

/** @typedef {{ tool?: string, arguments?: Record<string, unknown> }} BridgeRequest */
/**
 * @typedef {object} PendingRequest
 * @property {(value: unknown) => void} resolve
 * @property {(error: Error) => void} reject
 * @property {ReturnType<typeof setTimeout>} timer
 * @property {ReturnType<typeof createAssembly>} assembly
 */

/**
 * @param {Pick<import('./security.mjs').NativeConfiguration, 'socket'>} config
 * @param {unknown} credential
 */
export async function bridgeClient(config, credential) {
  validateCredential(credential);
  const socket = await connectSocket(config.socket);
  /** @type {Map<string, PendingRequest>} */
  const pending = new Map();
  /** @type {Set<() => void>} */
  const toolListeners = new Set();
  const { promise: ready, resolve: readyResolve, reject: readyReject } = Promise.withResolvers();
  const handshake = setTimeout(() => socket.destroy(), 3000);
  /** @param {unknown} message */
  const receive = message => {
    if (!isRecord(message)) return;
    if (message.type === 'ready' && message.protocol === PROTOCOL) { clearTimeout(handshake); readyResolve(undefined); return; }
    if (message.type === 'tools-changed') { for (const listener of toolListeners) listener(); return; }
    const { id } = message;
    const job = typeof id === 'string' ? pending.get(id) : undefined;
    if (typeof id !== 'string' || !job) return;
    if (message.type === 'result' && typeof message.error === 'string') { pending.delete(id); clearTimeout(job.timer); job.reject(new Error(message.error)); return; }
    if (message.type !== 'result-chunk') return socket.destroy();
    const result = job.assembly(message);
    if (result !== undefined) { pending.delete(id); clearTimeout(job.timer); job.resolve(result); }
  };
  const stop = readFrames(socket, receive, () => socket.destroy());
  socket.once('close', () => {
    stop(); clearTimeout(handshake); readyReject(new Error('not-connected')); toolListeners.clear();
    for (const job of pending.values()) { clearTimeout(job.timer); job.reject(new Error('not-connected')); } pending.clear();
  });
  writeFrame(socket, { type: 'hello', role: 'client', ...credential });
  await ready;
  return {
    get closed() { return socket.destroyed; },
    /** @param {() => void} listener */
    onToolsChanged(listener) { toolListeners.add(listener); return () => toolListeners.delete(listener); },
    /** @param {BridgeRequest} request */
    request(request) {
      if (pending.size >= 4 || socket.destroyed) return Promise.reject(new Error('not-connected'));
      const id = randomUUID();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); socket.destroy(); reject(new Error('capture-timeout')); }, isWriteTool(request.tool) ? MCP_WRITE_TIMEOUTS.client : 16000);
        pending.set(id, { resolve, reject, timer, assembly: createAssembly() });
        try { writeFrame(socket, { type: 'request', id, request }); } catch { socket.destroy(); }
      });
    },
    close() { socket.destroy(); },
  };
}
