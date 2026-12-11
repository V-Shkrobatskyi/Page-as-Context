// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import { MCP_WRITE_TIMEOUTS, WRITE_TOOL_ACTIONS } from '../../helper/src/catalog.mjs';
import { createAuthentication } from './auth.mjs';

/** @typedef {import('./relay.mjs').RelayContext} RelayContext */
/** @typedef {import('../../src/mcp/dispatcher').HttpReply} HttpReply */
/** @typedef {import('../../src/mcp/dispatcher').HttpCommand | { type: 'cancel', ticket: string }} RelayEvent */
/** @typedef {ReturnType<typeof setTimeout>} Timer */
/** @typedef {Record<string, unknown>} JsonObject */

/**
 * @typedef {object} Job
 * @property {string} ticket
 * @property {string} clientId
 * @property {string} secret
 * @property {string | undefined} sessionId
 * @property {string | undefined} protocol
 * @property {JsonObject} body
 * @property {boolean} control
 * @property {string} method
 * @property {number} deadline
 * @property {Timer} timer
 * @property {RelayContext['res']} res
 * @property {() => void} closed
 * @property {number} size
 * @property {(result: HttpReply) => void} resolve
 * @property {boolean} dispatched
 */

/**
 * @typedef {object} Provider
 * @property {string} instanceId
 * @property {string} leaseId
 * @property {string} generation
 * @property {Map<string, string>} clients
 * @property {Map<string, Job>} jobs
 * @property {Set<string>} cancels
 * @property {Timer} [timer]
 * @property {number} [expires]
 * @property {() => void} [waiter]
 */

/**
 * Self-contained HFS middleware factory, embedded verbatim in generated server_code.
 * @param {import('./relay.mjs').RelayConfig} config
 */
export function createRelay(config, cryptoApi = globalThis.crypto) {
  const auth = createAuthentication(cryptoApi);
  const prefix = '/pac/v1', maxResponse = 4 * 1024 * 1024, maxMemory = 16 * 1024 * 1024;
  /** @type {Map<string, Provider>} */
  const instances = new Map();
  /** @type {Map<string, { instanceId: string, expires: number }>} */
  const challenges = new Map();
  /** @type {Map<string, number>} */
  const replay = new Map();
  let memory = 0, reading = 0, pendingTotal = 0, closed = false;
  /**
   * @param {unknown} value
   * @returns {value is string}
   */
  const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{16,80}$/u.test(value);
  /** @param {unknown} value */
  const byteLength = value => new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value)).length;
  /** @param {Provider} provider */
  const wake = provider => { if (provider.waiter) provider.waiter(); };
  /**
   * @param {Provider} provider
   * @param {string} ticket
   * @param {HttpReply} result
   */
  const finish = (provider, ticket, result, cancel = false) => {
    const job = provider.jobs.get(ticket);
    if (!job) return false;
    provider.jobs.delete(ticket); memory -= job.size; pendingTotal--; clearTimeout(job.timer); job.res.off('close', job.closed);
    if (cancel && job.dispatched) {
      if (provider.cancels.size < 64) provider.cancels.add(ticket);
      else { job.resolve(result); drop(provider); return true; }
      wake(provider);
    }
    job.resolve(result); return true;
  };
  /** @param {Provider} provider */
  const drop = provider => {
    if (instances.get(provider.instanceId) !== provider) return;
    instances.delete(provider.instanceId); clearTimeout(provider.timer);
    for (const ticket of [...provider.jobs.keys()]) finish(provider, ticket, { status: 503 });
    wake(provider);
  };
  /** @param {Provider} provider */
  const renew = provider => {
    clearTimeout(provider.timer);
    provider.timer = setTimeout(() => drop(provider), 45000);
    provider.expires = Date.now() + 45000;
  };
  /** @param {Provider} provider */
  const take = provider => {
    /** @type {RelayEvent[]} */
    const events = Array.from(provider.cancels, ticket => ({ type: 'cancel', ticket }));
    provider.cancels.clear();
    for (const job of provider.jobs.values()) {
      if (job.dispatched || events.length >= 8) continue;
      job.dispatched = true;
      events.push({ type: 'request', protocolVersion: 1, instanceId: provider.instanceId, leaseId: provider.leaseId, generation: provider.generation,
        ticket: job.ticket, clientId: job.clientId, credentialSecret: job.secret, method: job.method, sessionId: job.sessionId,
        protocol: job.protocol, deadline: job.deadline, payload: job.body });
    }
    return events;
  };
  /**
   * @param {unknown} value
   * @returns {value is JsonObject}
   */
  const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  /**
   * @param {RelayContext} ctx
   * @param {number} limit
   * @returns {Promise<JsonObject>}
   */
  const readBody = async (ctx, limit) => {
    const length = Number(ctx.get('content-length'));
    if (reading + memory + limit > maxMemory) throw Object.assign(new Error(), { status: 429 });
    if (length > limit) throw Object.assign(new Error(), { status: 413 });
    reading += limit;
    let size = 0, chunks = [];
    const timer = setTimeout(() => ctx.req.destroy(), 10000);
    try {
      for await (const chunk of ctx.req) {
        size += chunk.length;
        if (size > limit) throw Object.assign(new Error(), { status: 413 });
        chunks.push(chunk);
      }
      // HFS supplies Node Buffers; reject invalid UTF-8 rather than repairing bytes.
      const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
      if (!isObject(body)) throw new Error();
      return body;
    } finally { reading -= limit; clearTimeout(timer); }
  };
  /** @param {unknown} error */
  const bodyErrorStatus = error => isObject(error) && typeof error.status === 'number' ? error.status : 400;
  /** @param {RelayContext} ctx */
  const middleware = async ctx => {
    // This dedicated installation exposes no files, HFS administration or forwarding.
    ctx.stop(); ctx.set('Cache-Control', 'no-store'); ctx.set('X-Content-Type-Options', 'nosniff');
    const origin = ctx.get('origin');
    const providerPath = ctx.path.startsWith(prefix + '/provider/');
    if (closed || ctx.host !== new URL(config.endpoint).host || ctx.querystring ||
      origin && (!providerPath || !/^(chrome-extension:\/\/[a-p]{32}|moz-extension:\/\/[a-f0-9-]{36})$/u.test(origin))) { ctx.status = 403; return; }
    if (ctx.path === prefix + '/health' && ctx.method === 'GET') { ctx.body = { relayProtocol: 1, configSchema: 1, compatibleHfs: '3.3.4' }; return; }
    if (!ctx.path.startsWith(prefix + '/')) { ctx.status = 404; return; }
    if (providerPath) {
      if (ctx.method !== 'POST') { ctx.status = 405; return; }
      if (ctx.get('content-type').split(';')[0]?.trim() !== 'application/json') { ctx.status = 415; return; }
      let body; try { body = await readBody(ctx, ctx.path.endsWith('/reply') ? maxResponse + 65536 : 65536); } catch (error) { ctx.status = bodyErrorStatus(error); return; }
      const scope = { instanceId: ctx.get('x-pac-instance'), leaseId: ctx.get('x-pac-lease'), nonce: ctx.get('x-pac-nonce'), time: Number(ctx.get('x-pac-time')) };
      /** @param {number} status */
      const respond = async (status, value = {}) => {
        ctx.status = status; ctx.body = value;
        ctx.set('x-pac-mac', await auth.sign(config.providerSecret, 'response', ctx.path, scope, { status, body: value }));
      };
      for (const [nonce, expires] of replay) if (expires <= Date.now()) replay.delete(nonce);
      if (!validId(scope.instanceId) || !/^[a-f0-9]{64}$/u.test(scope.nonce) || !Number.isSafeInteger(scope.time) || Math.abs(Date.now() - scope.time) > 30000 ||
        !await auth.verify(config.providerSecret, 'request', ctx.path, scope, body, ctx.get('x-pac-mac'))) { ctx.status = 401; return; }
      if (replay.has(scope.nonce) || replay.size >= 4096) { await respond(409); return; }
      replay.set(scope.nonce, Date.now() + 65000);
      if (ctx.path === prefix + '/provider/challenge') {
        for (const [nonce, value] of challenges) if (value.expires < Date.now()) challenges.delete(nonce);
        if (challenges.size >= 64) { await respond(429); return; }
        const challenge = auth.random(); challenges.set(challenge, { instanceId: scope.instanceId, expires: Date.now() + 10000 });
        await respond(200, { protocolVersion: 1, challenge }); return;
      }
      if (ctx.path === prefix + '/provider/register') {
        if (typeof body.challenge !== 'string') { await respond(400); return; }
        const challenge = challenges.get(body.challenge); challenges.delete(body.challenge);
        if (!challenge || challenge.instanceId !== scope.instanceId || challenge.expires < Date.now() || body.protocolVersion !== 1 || !validId(body.generation)) { await respond(400); return; }
        if (instances.has(scope.instanceId)) { await respond(409); return; }
        if (instances.size >= 16) { await respond(429); return; }
        /** @type {Provider} */
        const provider = { instanceId: scope.instanceId, leaseId: auth.random(), generation: body.generation, clients: new Map(), jobs: new Map(), cancels: new Set() };
        instances.set(scope.instanceId, provider); renew(provider);
        await respond(200, { protocolVersion: 1, leaseId: provider.leaseId }); return;
      }
      const provider = instances.get(scope.instanceId);
      if (!provider || provider.leaseId !== scope.leaseId) { await respond(410); return; }
      renew(provider);
      if (ctx.path === prefix + '/provider/control') {
        if (body.disconnect === true) { drop(provider); await respond(200); return; }
        if (!Array.isArray(body.clients) || body.clients.length > 32) { await respond(400); return; }
        /** @type {Map<string, string>} */
        const clients = new Map();
        for (const client of body.clients) {
          if (!isObject(client) || !validId(client.id) || typeof client.hash !== 'string' || !/^[a-f0-9]{64}$/u.test(client.hash) || clients.has(client.id)) {
            await respond(400); return;
          }
          clients.set(client.id, client.hash);
        }
        for (const job of [...provider.jobs.values()]) if (clients.get(job.clientId) !== provider.clients.get(job.clientId)) finish(provider, job.ticket, { status: 401 }, true);
        provider.clients = clients; await respond(200); return;
      }
      if (ctx.path === prefix + '/provider/poll') {
        if (provider.waiter) { await respond(409); return; }
        let events = take(provider);
        if (!events.length) {
          /** @type {Promise<void>} */
          const wait = new Promise(resolve => {
            const done = () => { clearTimeout(timer); provider.waiter = undefined; ctx.res.off('close', done); resolve(); };
            const timer = setTimeout(done, 20000); provider.waiter = done; ctx.res.once('close', done);
          });
          await wait;
        }
        if (!events.length) events = take(provider);
        if (instances.get(scope.instanceId) !== provider) { await respond(410); return; }
        await respond(200, { events }); return;
      }
      if (ctx.path === prefix + '/provider/reply') {
        const { ticket, status, sessionId } = body;
        const job = typeof ticket === 'string' ? provider.jobs.get(ticket) : undefined;
        if (!job || !job.dispatched) { await respond(404); return; }
        if (typeof status !== 'number' || ![200, 202, 204, 400, 401, 403, 404, 405, 406, 409, 413, 429, 500, 503, 504].includes(status) || byteLength(body.body ?? {}) > maxResponse ||
          sessionId !== undefined && !validId(sessionId)) { await respond(400); return; }
        finish(provider, job.ticket, { status, body: body.body, sessionId }); await respond(200); return;
      }
      await respond(404); return;
    }
    const match = /^\/pac\/v1\/mcp\/([a-zA-Z0-9_-]{16,80})\/([a-zA-Z0-9_-]{16,80})$/u.exec(ctx.path);
    const instanceId = match?.[1], clientId = match?.[2];
    if (!instanceId || !clientId) { ctx.status = 404; return; }
    const provider = instances.get(instanceId);
    const secret = ctx.get('authorization').replace(/^Bearer /u, '');
    if (!/^[a-zA-Z0-9_-]{43}$/u.test(secret)) { ctx.status = 401; return; }
    if (!provider) { ctx.status = 503; return; }
    if (provider.clients.get(clientId) !== await auth.hash(secret)) { ctx.status = 401; return; }
    if (!['POST', 'DELETE'].includes(ctx.method)) { ctx.set('Allow', 'POST, DELETE'); ctx.status = 405; return; }
    if (ctx.method === 'POST' && (!ctx.get('accept').split(',').some(type => type.trim().split(';')[0] === 'application/json') || !ctx.get('accept').includes('text/event-stream'))) { ctx.status = 406; return; }
    const sessionId = ctx.get('mcp-session-id') || undefined, protocol = ctx.get('mcp-protocol-version') || undefined;
    if (sessionId && !validId(sessionId) || protocol && protocol !== '2025-11-25') { ctx.status = 400; return; }
    /** @type {JsonObject} */
    let body = {};
    if (ctx.method === 'POST') {
      if (ctx.get('content-type').split(';')[0]?.trim() !== 'application/json') { ctx.status = 415; return; }
      try { body = await readBody(ctx, 65536); } catch (error) { ctx.status = bodyErrorStatus(error); return; }
    }
    // All limits apply to UTF-8 wire bytes. No unbounded queue while a provider is absent.
    const size = byteLength(body) + 1024;
    const jobs = [...provider.jobs.values()];
    const control = ctx.method === 'DELETE' || body.method === 'notifications/cancelled';
    const clientJobs = jobs.filter(job => job.clientId === clientId);
    const overloaded = control
      ? pendingTotal >= 80 || jobs.filter(job => job.control).length >= 16 || clientJobs.filter(job => job.control).length >= 2
      : pendingTotal >= 64 || jobs.filter(job => !job.control).length >= 32 || clientJobs.filter(job => !job.control).length >= 4;
    if (overloaded || memory + size + maxResponse > maxMemory) { ctx.status = 429; return; }
    if (sessionId && body.id !== undefined && clientJobs.some(job => job.sessionId === sessionId && job.body.id === body.id)) { ctx.status = 409; return; }
    if (ctx.res.destroyed) { ctx.status = 499; return; }
    const toolName = body.method === 'tools/call' && isObject(body.params) ? body.params.name : undefined;
    const write = typeof toolName === 'string' && Object.hasOwn(WRITE_TOOL_ACTIONS, toolName);
    const ticket = auth.random(), deadline = Date.now() + (write ? MCP_WRITE_TIMEOUTS.hfs : 20000);
    /** @type {HttpReply} */
    const result = await new Promise(resolve => {
      const timer = setTimeout(() => finish(provider, ticket, { status: 504 }, true), deadline - Date.now());
      const onClose = () => finish(provider, ticket, { status: 499 }, true);
      ctx.res.once('close', onClose); memory += size; pendingTotal++;
      provider.jobs.set(ticket, { ticket, clientId, secret, sessionId, protocol, body, control, method: ctx.method, deadline, timer, res: ctx.res, closed: onClose, size, resolve, dispatched: false });
      wake(provider);
    });
    // Explicit null suppresses Koa's default status text for bodyless MCP replies.
    if (result.status === 202 || result.status === 204) ctx.body = null;
    else if (result.body !== undefined) ctx.body = result.body;
    // Set status last: Koa's null body setter may otherwise change 202 to 204.
    ctx.status = result.status;
    if (result.sessionId) ctx.set('MCP-Session-Id', result.sessionId);
  };
  return { middleware, unload() { closed = true; for (const provider of [...instances.values()]) drop(provider); challenges.clear(); replay.clear(); } };
}
