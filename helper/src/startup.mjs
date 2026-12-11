// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import { spawn } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { connectSocket } from './broker.mjs';
import { readFrames, writeFrame } from './framing.mjs';
import { PROTOCOL, secret, equal, BROKER_VERSION, readinessProof, isFileError, isRecord } from './security.mjs';

/** @typedef {import('./security.mjs').NativeConfiguration} NativeConfiguration */
/** @typedef {{ pid: number, brokerVersion: number }} BrokerInfo */
/** @typedef {{ timeout?: number, idleTimeout?: number, executable?: string, worker?: string }} StartupOptions */
/** @type {Map<string, Promise<BrokerInfo>>} */
const starting = new Map();

/** @param {Pick<NativeConfiguration, 'socket'>} config */
async function socketPresent(config) {
  try {
    const stat = await lstat(config.socket);
    if (!stat.isSocket() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error('unsafe-socket');
    return true;
  } catch (error) { if (isFileError(error, 'ENOENT')) return false; throw error; }
}

/**
 * Authenticated readiness, without sending the installation secret to an unknown socket.
 * @param {NativeConfiguration} config
 * @param {number} [timeout]
 * @returns {Promise<BrokerInfo>}
 */
export async function brokerReady(config, timeout = 500) {
  if (!await socketPresent(config)) throw new Error('broker-unavailable');
  const socket = await connectSocket(config.socket, timeout);
  try {
    return await new Promise((resolve, reject) => {
      const nonce = secret();
      const timer = setTimeout(() => finish(new Error('broker-unavailable')), timeout);
      /** @param {Error | BrokerInfo} outcome */
      const finish = outcome => { clearTimeout(timer); stop(); socket.off('close', closed); outcome instanceof Error ? reject(outcome) : resolve(outcome); };
      const closed = () => finish(new Error('broker-unavailable'));
      const stop = readFrames(socket, value => {
        if (!isRecord(value) || value.type !== 'ready' || value.protocol !== PROTOCOL || value.installationId !== config.installationId ||
          value.brokerVersion !== BROKER_VERSION || value.nonce !== nonce || typeof value.pid !== 'number' || !Number.isSafeInteger(value.pid) || value.pid < 1 ||
          !equal(value.proof, readinessProof(config, `broker:${nonce}:${config.installationId}:${BROKER_VERSION}:${value.pid}`))) {
          finish(new Error('broker-incompatible')); return;
        }
        finish({ pid: value.pid, brokerVersion: value.brokerVersion });
      }, () => finish(new Error('broker-incompatible')));
      socket.once('close', closed);
      writeFrame(socket, { type: 'hello', role: 'supervisor', protocol: PROTOCOL, nonce, proof: readinessProof(config, `client:${nonce}`) });
    });
  } finally { socket.destroy(); }
}

/**
 * At most one spawn per caller; the kernel socket bind elects one broker across processes.
 * @param {NativeConfiguration} config
 * @param {StartupOptions} [options]
 */
export function ensureBroker(config, options = {}) {
  const key = JSON.stringify([config.directory, config.installationId, config.hostSecret]);
  const existing = starting.get(key);
  if (existing) return existing;
  const pending = start(config, options).finally(() => { if (starting.get(key) === pending) starting.delete(key); });
  starting.set(key, pending);
  return pending;
}

/**
 * @param {NativeConfiguration} config
 * @param {StartupOptions} [options]
 */
async function start(config, { timeout = 5000, idleTimeout = 30000, executable, worker } = {}) {
  if (await socketPresent(config)) return brokerReady(config, Math.min(timeout, 500));
  // A new native install owns a stable copy; older development installs may use the checkout.
  const installedWorker = join(config.directory, 'runtime/broker-worker.mjs');
  let installed = false;
  try { await lstat(installedWorker); installed = true; } catch (error) { if (!isFileError(error, 'ENOENT')) throw error; }
  executable ??= installed ? join(config.directory, 'runtime/node') : process.execPath;
  worker ??= installed ? installedWorker : fileURLToPath(new URL('./broker-worker.mjs', import.meta.url));
  const child = spawn(executable, [worker, config.directory, String(idleTimeout)], {
    detached: true, stdio: 'ignore', shell: false,
    // No inherited MCP stdout, credentials, model input or dynamic environment hooks.
    env: { PATH: '/usr/bin:/bin', ...(process.env.HOME ? { HOME: process.env.HOME } : {}) },
  });
  let failed = false;
  child.once('error', () => { failed = true; });
  child.unref();
  const end = Date.now() + timeout;
  try {
    while (Date.now() < end) {
      if (failed) throw new Error('broker-runtime-unavailable');
      if (await socketPresent(config)) return await brokerReady(config, Math.min(500, Math.max(1, end - Date.now())));
      if (child.exitCode !== null && child.exitCode > 0) throw new Error('broker-start-failed');
      await delay(25);
    }
    throw new Error('broker-start-timeout');
  } catch (error) {
    // Only terminate our own still-running attempt, never a PID read from disk or another client.
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    throw error;
  }
}
