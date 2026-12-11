// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { jsonObject } from '../browser-check-data.mjs';

/** @typedef {{ resolve: (value: unknown) => void, reject: (error: Error) => void, timer: ReturnType<typeof setTimeout>, method: string }} PendingCommand */
export class Protocol {
  /** @type {Map<number, PendingCommand>} */
  #pending = new Map();
  /** @type {Set<(method: string, params: unknown, sessionId?: string) => void>} */
  #events = new Set();
  #next = 0;
  #socket;
  /**
   * @param {WebSocket} socket
   * @param {boolean} detailedErrors
   */
  constructor(socket, detailedErrors = false) {
    this.#socket = socket;
    socket.addEventListener('message', ({ data }) => {
      let message;
      try {
        if (typeof data !== 'string') throw new Error('Expected a text reply');
        message = jsonObject(data, 'browser protocol message');
      } catch {
        this.#failPending(new Error('Invalid browser protocol message'));
        socket.close();
        return;
      }
      const { id } = message;
      if (typeof id !== 'number') {
        if (typeof message.method === 'string') {
          const sessionId = typeof message.sessionId === 'string' ? message.sessionId : undefined;
          for (const listener of this.#events) listener(message.method, message.params, sessionId);
        }
        return;
      }
      const job = this.#pending.get(id);
      if (!job) return;
      this.#pending.delete(id);
      clearTimeout(job.timer);
      if (message.error || message.type === 'error') {
        const detail = typeof message.message === 'string' ? message.message : '';
        const error = detailedErrors ? `${job.method}: ${JSON.stringify(message.error)} ${detail}` : `Browser command failed: ${job.method}`;
        job.reject(new Error(error));
      } else job.resolve(message.result);
    });
    socket.addEventListener('close', () => {
      this.#events.clear();
      this.#failPending(new Error('Browser disconnected'));
    });
  }
  /** @param {Error} error */
  #failPending(error) {
    for (const job of this.#pending.values()) { clearTimeout(job.timer); job.reject(error); }
    this.#pending.clear();
  }
  /**
   * @param {string} url
   * @param {{ detailedErrors?: boolean }} [options]
   */
  static async connect(url, { detailedErrors = false } = {}) {
    const socket = new WebSocket(url);
    const listeners = new AbortController();
    const { signal } = listeners;
    let timer;
    try {
      await new Promise((resolve, reject) => {
        const fail = () => reject(new Error('Could not connect to browser protocol'));
        socket.addEventListener('open', () => resolve(undefined), { once: true, signal });
        socket.addEventListener('error', fail, { once: true, signal });
        socket.addEventListener('close', fail, { once: true, signal });
        timer = setTimeout(() => reject(new Error('Browser protocol connection timed out')), 15000);
      });
      return new Protocol(socket, detailedErrors);
    } catch (error) {
      socket.close();
      throw error;
    } finally { clearTimeout(timer); listeners.abort(); }
  }
  /**
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @param {string} [sessionId]
   * @returns {Promise<ReturnType<typeof JSON.parse>>}
   */
  send(method, params = {}, sessionId) {
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      if (this.#socket.readyState !== WebSocket.OPEN) { reject(new Error('Browser disconnected')); return; }
      const payload = JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) });
      const timer = setTimeout(() => { this.#pending.delete(id); reject(new Error(`Browser timeout: ${method}`)); }, 15_000);
      this.#pending.set(id, { resolve, reject, timer, method });
      try { this.#socket.send(payload); }
      catch (error) { clearTimeout(timer); this.#pending.delete(id); reject(error); }
    });
  }
  /** @param {(method: string, params: unknown, sessionId?: string) => void} listener */
  onEvent(listener) {
    this.#events.add(listener);
    return () => this.#events.delete(listener);
  }
  close() {
    this.#events.clear();
    this.#failPending(new Error('Browser disconnected'));
    this.#socket.close();
  }
}

/**
 * @param {string} browser
 * @param {string} profile
 * @param {string} [binary]
 * @param {{ detailedErrors?: boolean, sitePerProcess?: boolean, chromeExtensionDebugging?: boolean }} [options]
 */
export async function launch(browser, profile, binary, { detailedErrors, sitePerProcess = false, chromeExtensionDebugging = true } = {}) {
  if (browser !== 'chrome' && browser !== 'firefox') throw new Error('Unsupported test browser');
  const defaults = process.platform === 'darwin'
    ? { chrome: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', firefox: '/Applications/Firefox.app/Contents/MacOS/firefox' }
    : { chrome: 'google-chrome', firefox: 'firefox' };
  const args = browser === 'chrome'
    ? ['--headless=new', `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      ...(sitePerProcess ? ['--site-per-process'] : []), ...(chromeExtensionDebugging ? ['--enable-unsafe-extension-debugging'] : []), 'about:blank']
    : ['--headless', '--no-remote', '--remote-allow-system-access', '--profile', profile, '--remote-debugging-port', '0', 'about:blank'];
  let diagnostics = '';
  // Firefox now requires this explicit opt-in for extension-origin test pages.
  // Only the isolated process launched with the supplied temporary profile gets it.
  const child = spawn(binary ?? defaults[browser], args, { stdio: ['ignore', 'pipe', 'pipe'],
    ...(browser === 'firefox' ? { env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' } } : {}) });
  child.stderr.on('data', bytes => { diagnostics = (diagnostics + bytes.toString()).slice(-8000); });
  let exited = false;
  const { promise: exit, resolve: onExit } = Promise.withResolvers();
  child.once('close', () => { exited = true; onExit(undefined); });
  const stop = async () => {
    if (exited) return;
    child.kill('SIGTERM');
    const deadline = new AbortController();
    try { await Promise.race([exit, delay(3000, undefined, { signal: deadline.signal }).then(() => { child.kill('SIGKILL'); })]); }
    finally { deadline.abort(); }
  };
  try {
    /** @type {Promise<string>} */
    const started = new Promise((resolve, reject) => {
      let output = ''; const timer = setTimeout(() => reject(new Error(`${browser} startup timed out`)), 20000);
      child.once('error', () => { clearTimeout(timer); reject(new Error(`${browser} launch failed`)); });
      child.once('exit', () => { clearTimeout(timer); reject(new Error(`${browser} exited during startup`)); });
      /** @param {Buffer} bytes */
      const data = bytes => {
        output = (output + bytes.toString()).slice(-8000);
        const match = output.match(browser === 'chrome' ? /DevTools listening on (ws:\/\/[^\s]+)/u : /WebDriver BiDi listening on (ws:\/\/[^\s]+)/u);
        if (match?.[1]) { clearTimeout(timer); resolve(match[1]); }
      };
      child.stdout.on('data', data); child.stderr.on('data', data);
    });
    const url = await started;
    return { protocol: await Protocol.connect(browser === 'firefox' ? `${url.replace(/\/$/u, '')}/session` : url, { detailedErrors }), stop,
      diagnostics: () => diagnostics.split('\n').filter(line => /native|host|error/iu.test(line)).slice(-10).join('\n') };
  } catch (error) { await stop(); throw error; }
}
