// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import { isWriteTool, MCP_WRITE_TIMEOUTS } from './catalog.mjs';
import { createServer, createConnection } from 'node:net';
import { chmod, unlink, lstat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { readFrames, writeFrame, createAssembly, resultChunks } from './framing.mjs';
import { PROTOCOL, equal, idValid, isFileError, isRecord, BROKER_VERSION, readinessProof } from './security.mjs';

/** @typedef {import('node:net').Socket} Socket */
/** @typedef {{ role: 'native', route: string } | { role: 'supervisor' } | ClientPeer} Peer */
/**
 * @typedef {object} ClientPeer
 * @property {'client'} role
 * @property {string} route
 * @property {'chrome' | 'firefox'} browser
 * @property {string} instanceId
 * @property {string} credentialId
 * @property {string} secret
 */
/**
 * @typedef {object} PendingRequest
 * @property {Socket} client
 * @property {Socket} native
 * @property {string} clientId
 * @property {ReturnType<typeof createAssembly>} assembly
 * @property {ReturnType<typeof setTimeout>} timer
 */

/**
 * @param {string} path
 * @param {number} [timeout]
 * @returns {Promise<import('node:net').Socket>}
 */
export function connectSocket(path, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('broker-unavailable')); }, timeout);
    socket.once('connect', () => { clearTimeout(timer); resolve(socket); });
    socket.once('error', () => { clearTimeout(timer); reject(new Error('broker-unavailable')); });
  });
}

/**
 * The broker routes opaque, authenticated requests; browser policy remains authoritative.
 * @param {import('./security.mjs').NativeConfiguration} config
 * @param {{ requestTimeout?: number, idleTimeout?: number, managedIdle?: boolean }} [options]
 */
export async function startBroker(config, { requestTimeout = 15_000, idleTimeout = 30_000, managedIdle = false } = {}) {
  /** @type {Set<Socket>} */
  const sockets = new Set();
  /** @type {Map<string, Socket>} */
  const instances = new Map();
  /** @type {Map<string, PendingRequest>} */
  const pending = new Map();
  /** @type {Map<Socket, ClientPeer>} */
  const clients = new Map();
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let idleTimer;
  /** @type {number | undefined} */
  let inode;
  let closed = false, owned = false;
  /**
   * @param {string} id
   * @param {string} code
   */
  const failRequest = (id, code) => {
    const job = pending.get(id); if (!job) return;
    pending.delete(id); clearTimeout(job.timer);
    try { writeFrame(job.client, { type: 'result', id: job.clientId, error: code }); } catch { job.client.destroy(); }
  };
  const idle = () => {
    clearTimeout(idleTimer);
    if (!(managedIdle ? clients.size : sockets.size) && !closed) idleTimer = setTimeout(() => void close(), idleTimeout);
  };
  const server = createServer(socket => {
    if (sockets.size >= 32) { socket.destroy(); return; }
    sockets.add(socket); if (!managedIdle) clearTimeout(idleTimer);
    /** @type {Peer | undefined} */
    let peer;
    const handshake = setTimeout(() => socket.destroy(), 3000);
    const stop = readFrames(socket, message => {
      if (!isRecord(message)) return socket.destroy();
      if (!peer) {
        const { role, browser, instanceId, credentialId, secret } = message;
        if (message.type !== 'hello' || message.protocol !== PROTOCOL) return socket.destroy();
        if (role === 'supervisor') {
          if (!idValid(message.nonce) || !equal(message.proof, readinessProof(config, `client:${message.nonce}`))) return socket.destroy();
          peer = { role }; clearTimeout(handshake);
          writeFrame(socket, { type: 'ready', protocol: PROTOCOL, installationId: config.installationId, brokerVersion: BROKER_VERSION,
            nonce: message.nonce, pid: process.pid, proof: readinessProof(config, `broker:${message.nonce}:${config.installationId}:${BROKER_VERSION}:${process.pid}`) });
          return;
        }
        if (!idValid(instanceId) || (browser !== 'chrome' && browser !== 'firefox')) return socket.destroy();
        const route = `${browser}:${instanceId}`;
        if (role === 'native') {
          if (!equal(secret, config.hostSecret) || typeof message.caller !== 'string' || !config.callers.includes(message.caller)) return socket.destroy();
          if (instances.has(route)) return socket.destroy();
          instances.set(route, socket);
          peer = { role, route };
        } else if (role === 'client') {
          if (!idValid(credentialId) || typeof secret !== 'string' || secret.length !== 43) return socket.destroy();
          // Native endpoint must validate this credential against its own grant on every request.
          peer = { role, route, credentialId, secret, browser, instanceId };
          clients.set(socket, peer);
          if (managedIdle) clearTimeout(idleTimer);
        } else return socket.destroy();
        clearTimeout(handshake);
        writeFrame(socket, { type: 'ready', protocol: PROTOCOL }); return;
      }
      if (peer.role === 'supervisor') {
        const { id, browser, instanceId, credentialId, credentialSecret } = message;
        if (message.type !== 'disconnect-client' || !idValid(id) || !idValid(instanceId) ||
          (browser !== 'chrome' && browser !== 'firefox') || !idValid(credentialId) || typeof credentialSecret !== 'string' || credentialSecret.length !== 43) return socket.destroy();
        const targetRoute = `${browser}:${instanceId}`;
        for (const [client, identity] of clients) if (identity.route === targetRoute && identity.credentialId === credentialId && equal(identity.secret, credentialSecret)) client.destroy();
        const native = instances.get(targetRoute);
        if (native) writeFrame(native, { type: 'client-disconnected', credentialId, credentialSecret, instanceId, browser });
        writeFrame(socket, { type: 'disconnected', id });
        return;
      }
      if (peer.role === 'client') {
        const { request } = message;
        if (message.type !== 'request' || !idValid(message.id) || !isRecord(request) ||
          pending.size >= 64 || [...pending.values()].filter(job => job.client === socket).length >= 4) return socket.destroy();
        const native = instances.get(peer.route);
        if (!native) { writeFrame(socket, { type: 'result', id: message.id, error: 'not-connected' }); return; }
        const id = randomUUID();
        const job = { client: socket, native, clientId: message.id, assembly: createAssembly(), timer: setTimeout(() => {
          try { writeFrame(native, { type: 'cancel', id }); } catch { native.destroy(); }
          failRequest(id, 'capture-timeout');
        }, isWriteTool(request.tool) ? Math.max(requestTimeout, MCP_WRITE_TIMEOUTS.broker) : requestTimeout) };
        pending.set(id, job);
        writeFrame(native, { type: 'request', id, credentialId: peer.credentialId, credentialSecret: peer.secret,
          instanceId: peer.instanceId, browser: peer.browser, request });
      } else {
        if (message.type === 'tools-changed' && idValid(message.credentialId)) {
          for (const [client, identity] of clients) if (identity.route === peer.route && identity.credentialId === message.credentialId) writeFrame(client, { type: 'tools-changed' });
          return;
        }
        if (message.type !== 'result-chunk' || typeof message.id !== 'string') return socket.destroy();
        const job = pending.get(message.id);
        if (!job || job.native !== socket) return; // Ignore late responses and other instances.
        const value = job.assembly(message);
        if (value === undefined) return;
        pending.delete(message.id); clearTimeout(job.timer);
        for (const chunk of resultChunks(job.clientId, value)) writeFrame(job.client, chunk);
      }
    }, () => socket.destroy());
    socket.once('close', () => {
      stop(); clearTimeout(handshake); sockets.delete(socket); clients.delete(socket);
      const disconnected = peer;
      if (disconnected?.role === 'native' && instances.get(disconnected.route) === socket) instances.delete(disconnected.route);
      // Several chats can share one credential. Revoke only its last matching lease.
      // A socket with a forged secret must never keep an authorized grant alive.
      if (disconnected?.role === 'client' && ![...clients.values()].some(client =>
        client.route === disconnected.route && client.credentialId === disconnected.credentialId && equal(client.secret, disconnected.secret))) {
        const { route, credentialId, secret, instanceId, browser } = disconnected;
        const native = instances.get(route);
        if (native) { try { writeFrame(native, { type: 'client-disconnected', credentialId, credentialSecret: secret, instanceId, browser }); } catch { native.destroy(); } }
      }
      for (const [id, job] of pending) {
        if (job.native === socket) failRequest(id, 'not-connected');
        else if (job.client === socket) {
          clearTimeout(job.timer); pending.delete(id);
          try { writeFrame(job.native, { type: 'cancel', id }); } catch { job.native.destroy(); }
        }
      }
      if (!managedIdle || disconnected?.role === 'client') idle();
    });
    socket.on('error', () => socket.destroy());
  });
  const close = async () => {
    if (closed) return; closed = true; clearTimeout(idleTimer);
    for (const socket of sockets) socket.destroy();
    for (const id of pending.keys()) failRequest(id, 'not-connected');
    if (server.listening) await new Promise(resolve => server.close(resolve));
    if (owned) {
      try { if ((await lstat(config.socket)).ino === inode) await unlink(config.socket); } catch (error) { if (!isFileError(error, 'ENOENT')) throw error; }
    }
  };
  // Never unlink an occupied or stale path automatically: doctor reports recovery steps.
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(config.socket, () => resolve(undefined)); });
  owned = true;
  await chmod(config.socket, 0o600); inode = (await lstat(config.socket)).ino;
  idle();
  return { close, server, status: () => ({ sockets: sockets.size, instances: instances.size, pending: pending.size }) };
}
