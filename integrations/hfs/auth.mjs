// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
/** @typedef {import('./auth.mjs').AuthScope} AuthScope */
/** @typedef {ReturnType<typeof import('./auth.mjs').createAuthentication>} Authentication */

/** Shared Web Crypto implementation. The provider secret never crosses the network. */
export function createAuthentication(cryptoApi = globalThis.crypto) {
  /** @param {string} value */
  const encode = value => new TextEncoder().encode(value);
  /** @param {ArrayBuffer | Uint8Array} bytes */
  const hex = bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
  const random = () => hex(cryptoApi.getRandomValues(new Uint8Array(32)));
  /** @type {Map<string, Promise<CryptoKey>>} */
  const keys = new Map();
  /** @param {string} secret */
  const key = async secret => {
    const cached = keys.get(secret);
    if (cached) return cached;
    if (keys.size >= 8) keys.clear();
    const imported = cryptoApi.subtle.importKey('raw', encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
    keys.set(secret, imported);
    return imported;
  };
  /**
   * @param {string} direction
   * @param {string} path
   * @param {AuthScope} scope
   * @param {unknown} body
   */
  const bytes = (direction, path, scope, body) => encode(JSON.stringify([1, direction, path, scope.instanceId, scope.leaseId, scope.nonce, scope.time, body]));
  /** @type {Authentication['sign']} */
  const sign = async (secret, direction, path, scope, body) => hex(await cryptoApi.subtle.sign('HMAC', await key(secret), bytes(direction, path, scope, body)));
  /** @type {Authentication['verify']} */
  const verify = async (secret, direction, path, scope, body, mac) => {
    if (typeof mac !== 'string' || !/^[a-f0-9]{64}$/u.test(mac)) return false;
    const signature = Uint8Array.from(mac.match(/../gu) ?? [], value => parseInt(value, 16));
    return cryptoApi.subtle.verify('HMAC', await key(secret), signature, bytes(direction, path, scope, body));
  };
  /** @type {Authentication['hash']} */
  const hash = async value => hex(await cryptoApi.subtle.digest('SHA-256', encode(value)));
  return { random, sign, verify, hash };
}
