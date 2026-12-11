// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import { mkdir, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { manifestDirectories } from '../../helper/src/install.mjs';
import { HOST_NAME, privateJson } from '../../helper/src/security.mjs';
import { requireObject } from '../browser-check-data.mjs';

/**
 * Register a unique fixture alias without modifying the normal Firefox host manifest.
 * @param {string[]} manifests
 * @param {string} name
 */
export async function registerFirefoxProbeHost(manifests, name) {
  assert.ok(name !== HOST_NAME && /^[a-z0-9_]+(?:\.[a-z0-9_]+)+$/u.test(name), 'Expected a distinct Firefox fixture host name');
  const [installedManifest] = manifests;
  assert.ok(installedManifest, 'Firefox helper did not create a native manifest');
  const manifest = requireObject(await privateJson(installedManifest), 'Firefox native manifest');
  const hosts = manifestDirectories().firefox;
  await mkdir(hosts, { recursive: true });
  const path = join(hosts, `${name}.json`);
  const file = await open(path, 'wx', 0o600);
  try {
    try { await file.writeFile(JSON.stringify({ ...manifest, name })); }
    finally { await file.close(); }
  } catch (error) {
    await unlink(path);
    throw error;
  }
  return path;
}
