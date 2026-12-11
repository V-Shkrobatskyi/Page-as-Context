// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
import { lstat, unlink, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { manifestDirectories } from './install.mjs';
import { inspectNative, stopOwnedBroker } from './runtime-lifecycle.mjs';
import { createPrivateJson, privateJson, HOST_NAME, isFileError, isRecord, validCaller } from './security.mjs';
import { atomicPrivateJson } from './desktop-package.mjs';

/** @typedef {{ platform?: NodeJS.Platform, manifestHome?: string }} RegistrationOptions */

/** @param {string} path */
const exists = async path => { try { await lstat(path); return true; } catch (error) { if (isFileError(error, 'ENOENT')) return false; throw error; } };
/**
 * @param {unknown} a
 * @param {unknown} b
 */
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Called only under the shared setup lock and after explicit user confirmation.
 * @param {string} directory
 * @param {RegistrationOptions} [options]
 */
export async function recoverBrowserRegistration(directory, options = {}) {
  const journalPath = join(directory, 'browser-registration.json');
  if (!await exists(journalPath)) return;
  const value = /** @type {unknown} */ (await privateJson(journalPath));
  if (!isRecord(value)) throw new Error('registration-changed');
  const { browser, caller, manifest, previousRecord, previousConfig, phase } = value;
  if (browser !== 'chrome' && browser !== 'firefox') throw new Error('registration-changed');
  const path = join(manifestDirectories(options.platform, options.manifestHome)[browser], `${HOST_NAME}.json`);
  const launcher = join(directory, 'native-host.mjs');
  if (value.path !== path || !validCaller(caller) || !isRecord(manifest) || manifest.path !== launcher || manifest.name !== HOST_NAME ||
    !isRecord(previousRecord) || previousRecord.launcher !== launcher || !isRecord(previousConfig) || !Array.isArray(previousConfig.callers) ||
    !Array.isArray(previousRecord.paths) || previousRecord.paths.includes(path) || previousConfig.callers.includes(caller)) throw new Error('registration-changed');
  if (phase !== 'committed') {
    if (await exists(path)) {
      if (!same(await privateJson(path), manifest)) throw new Error('registration-changed');
      await unlink(path);
    }
    await atomicPrivateJson(join(directory, 'config.json'), previousConfig);
    await atomicPrivateJson(join(directory, 'installation.json'), previousRecord);
  }
  await unlink(journalPath);
}

/**
 * @param {string} directory
 * @param {string} browser
 * @param {string} caller
 * @param {RegistrationOptions} [options]
 */
export async function addBrowserRegistration(directory, browser, caller, options = {}) {
  await recoverBrowserRegistration(directory, options);
  const { config, record } = await inspectNative(directory);
  if (config.callers.includes(caller)) return;
  if ((browser !== 'chrome' && browser !== 'firefox') || !validCaller(caller) || (browser === 'chrome') !== caller.startsWith('chrome-extension://') ||
    config.callers.some(value => value.startsWith('chrome-extension://') === caller.startsWith('chrome-extension://'))) throw new Error('browser-registration-required');
  const manifestDirectory = manifestDirectories(options.platform, options.manifestHome)[browser];
  const path = join(manifestDirectory, `${HOST_NAME}.json`);
  if (await exists(path)) throw new Error('registration-changed');
  await stopOwnedBroker(config);
  const manifest = { name: HOST_NAME, description: 'Page as Context local bridge', path: record.launcher, type: 'stdio',
    ...(browser === 'chrome' ? { allowed_origins: [caller] } : { allowed_extensions: [caller] }) };
  const previousConfig = await privateJson(join(directory, 'config.json'));
  const journalPath = join(directory, 'browser-registration.json');
  const journal = { browser, caller, path, manifest, previousConfig, previousRecord: record, phase: 'prepared' };
  await createPrivateJson(journalPath, journal);
  try {
    // Browser-owned parent directories need not be private; only our manifest is private.
    await mkdir(manifestDirectory, { recursive: true, mode: 0o700 });
    await createPrivateJson(path, manifest);
    await atomicPrivateJson(join(directory, 'config.json'), { ...previousConfig, callers: [...previousConfig.callers, caller] });
    await atomicPrivateJson(join(directory, 'installation.json'), { ...record, paths: [...record.paths, path] });
    await atomicPrivateJson(journalPath, { ...journal, phase: 'committed' });
    await unlink(journalPath);
  } catch (error) { await recoverBrowserRegistration(directory, options); throw error; }
}
