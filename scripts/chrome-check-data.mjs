// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import { requireObject } from './browser-check-data.mjs';

/**
 * @template T
 * @param {() => Promise<T>} read
 * @param {string} [description]
 */
export async function poll(read, description = 'Probe target') {
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await read();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`${description} did not complete in time.`);
}

/**
 * @param {unknown} value
 * @param {string} name
 */
export function expectText(value, name) {
  assert.ok(typeof value === 'string', `Expected ${name} to be a string`);
  return value;
}

/** @param {Record<string, unknown>} response */
export function evaluationValue(response) {
  assert.equal(response.exceptionDetails, undefined, 'Chrome evaluation failed');
  return requireObject(response.result, 'Chrome evaluation result').value;
}

/**
 * @param {unknown} root
 * @param {string} id
 */
export function findDomNode(root, id) {
  const queue = [root];
  for (let index = 0; index < queue.length; index++) {
    const node = requireObject(queue[index], 'CDP DOM node');
    const { attributes, children, shadowRoots } = node;
    if (Array.isArray(attributes) && attributes.some((value, offset) => offset % 2 === 0 && value === 'id' && attributes[offset + 1] === id)) return node;
    if (Array.isArray(children)) queue.push(...children);
    if (Array.isArray(shadowRoots)) queue.push(...shadowRoots);
  }
}

/** @param {Record<string, unknown>} response */
export function targetInfos(response) {
  const { targetInfos: targets } = response;
  assert.ok(Array.isArray(targets), 'Expected a CDP target list');
  return targets.map((/** @type {unknown} */ value) => {
    const target = requireObject(value, 'CDP target');
    return {
      targetId: expectText(target.targetId, 'target ID'),
      url: expectText(target.url, 'target URL'),
      type: expectText(target.type, 'target type'),
    };
  });
}
