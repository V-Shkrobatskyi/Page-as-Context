// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @param {string} name
 */
export function requireObject(value, name) {
  assert.ok(isObject(value), `Expected ${name} to be an object.`);
  return value;
}

/**
 * @param {string} text
 * @param {string} name
 */
export function jsonObject(text, name) {
  return requireObject(JSON.parse(text), name);
}

/** @param {Record<string, unknown>} manifest */
export function verifyNoEagerAccess(manifest) {
  for (const name of ['host_permissions', 'content_scripts']) {
    const field = manifest[name];
    assert.ok(field === undefined || Array.isArray(field) && field.length === 0, `Unexpected manifest ${name}.`);
  }
}
