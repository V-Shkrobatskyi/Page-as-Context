// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
import { lstat, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { privateDirectory, privateJson, createPrivateJson, idValid, isFileError, isRecord, secret, PROTOCOL } from './security.mjs';
import { validateCredential } from './client.mjs';

/** @typedef {import('./client.mjs').Credential} Credential */
/** @typedef {Pick<Credential, 'instanceId' | 'credentialId'>} ProfileRef */
const MAX_PROFILES = 64; // Keep the index within privateJson's file size limit.
/** @param {string} path */
async function checkDirectory(path) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error('unsafe-directory');
}

/**
 * @param {unknown} entry
 * @returns {entry is ProfileRef}
 */
const isProfileRef = entry => isRecord(entry) && idValid(entry.instanceId) && idValid(entry.credentialId);

/**
 * All mutations are called under withSetupLock. Discovery never creates files.
 * @param {string} browser
 * @param {string} directory
 */
export function profileStore(browser, directory) {
  if (browser !== 'chrome' && browser !== 'firefox') throw new Error('invalid-browser');
  const root = join(directory, browser), activePath = join(root, 'active.json');
  /** @param {unknown} credential */
  const checkedCredential = credential => {
    validateCredential(credential);
    if (credential.browser !== browser) throw new Error('invalid-credential');
    return credential;
  };
  /** @param {Credential} value */
  const credentialPath = value => {
    const credential = checkedCredential(value);
    return join(root, 'instances', credential.instanceId, `${credential.credentialId}.json`);
  };
  /** @returns {Promise<{ revision: string | null, credentials: Credential[] }>} */
  async function read() {
    /** @type {unknown} */
    let pointer;
    try {
      await checkDirectory(directory); await checkDirectory(root);
      pointer = await privateJson(activePath);
    } catch (error) {
      if (!isFileError(error, 'ENOENT')) throw error;
      let stored;
      try { await checkDirectory(directory); stored = await privateJson(join(directory, `${browser}.json`)); }
      catch (error) { if (isFileError(error, 'ENOENT')) return { revision: null, credentials: [] }; throw error; }
      const credential = checkedCredential(stored);
      return { revision: `legacy:${credential.credentialId}`, credentials: [credential] };
    }
    if (!isRecord(pointer) || !idValid(pointer.revision)) throw new Error('invalid-profile');
    const entries = pointer.version === 1 ? [pointer] : pointer.version === 2 ? pointer.profiles : undefined;
    if (!Array.isArray(entries) || !entries.length || entries.length > MAX_PROFILES || !entries.every(isProfileRef) ||
      new Set(entries.map(entry => entry.instanceId)).size !== entries.length) throw new Error('invalid-profile');
    // The index is the commit record. Pending and superseded files are never discovered.
    await checkDirectory(join(root, 'instances'));
    const credentials = await Promise.all(entries.map(async ({ instanceId, credentialId }) => {
      await checkDirectory(join(root, 'instances', instanceId));
      const credential = checkedCredential(await privateJson(join(root, 'instances', instanceId, `${credentialId}.json`)));
      if (credential.instanceId !== instanceId || credential.credentialId !== credentialId) throw new Error('invalid-profile');
      return credential;
    }));
    return { revision: pointer.revision, credentials };
  }
  /** @param {Credential} credential */
  async function save(credential) {
    const path = credentialPath(credential);
    for (const dir of [directory, root, join(root, 'instances'), join(root, 'instances', credential.instanceId)]) await privateDirectory(dir);
    try { await createPrivateJson(path, credential); }
    catch (error) {
      if (!isFileError(error, 'EEXIST')) throw error;
      const existing = await privateJson(path);
      if (JSON.stringify(existing) !== JSON.stringify(credential)) throw new Error('invalid-profile');
    }
  }
  return {
    read,
    /** @param {string} instanceId */
    async stage(instanceId) {
      if (!idValid(instanceId)) throw new Error('invalid-credential');
      const { credentials } = await read();
      if (credentials.length >= MAX_PROFILES && !credentials.some(value => value.instanceId === instanceId)) throw new Error('profile-limit');
      /** @type {Credential} */
      const credential = { protocol: PROTOCOL, browser, instanceId, credentialId: randomUUID(), secret: secret() };
      await save(credential); return credential;
    },
    /**
     * @param {Credential} credential
     * @param {string | null} expectedRevision
     * @param {AbortSignal} [signal]
     */
    async activate(credential, expectedRevision, signal) {
      const { revision, credentials } = await read();
      if (revision !== expectedRevision) throw new Error('profile-changed');
      const stored = /** @type {unknown} */ (await privateJson(credentialPath(credential)));
      if (JSON.stringify(stored) !== JSON.stringify(credential)) throw new Error('invalid-profile');
      const retained = credentials.filter(value => value.instanceId !== credential.instanceId);
      if (retained.length >= MAX_PROFILES) throw new Error('profile-limit');
      const [legacy] = retained;
      if (revision?.startsWith('legacy:') && legacy) await save(legacy);
      const profiles = [...retained, credential].map(({ instanceId, credentialId }) => ({ instanceId, credentialId }));
      const temporary = join(root, `.active-${randomUUID()}.json`);
      try {
        await createPrivateJson(temporary, { version: 2, revision: randomUUID(), profiles });
        signal?.throwIfAborted();
        await rename(temporary, activePath);
      } finally { await unlink(temporary).catch(error => { if (!isFileError(error, 'ENOENT')) throw error; }); }
    },
    /** @param {Credential} credential */
    async discard(credential) {
      const { credentials } = await read();
      if (credentials.some(value => value.instanceId === credential.instanceId && value.credentialId === credential.credentialId)) return;
      await unlink(credentialPath(credential)).catch(error => { if (!isFileError(error, 'ENOENT')) throw error; });
    },
  };
}
