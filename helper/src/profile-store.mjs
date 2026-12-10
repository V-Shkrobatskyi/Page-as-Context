// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
import { lstat, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { privateDirectory, privateJson, createPrivateJson, idValid, secret, PROTOCOL } from './security.mjs';
import { validateCredential } from './client.mjs';

const missing = error => error.code === 'ENOENT';
const MAX_PROFILES = 64; // Keep the index within privateJson's file size limit.
async function checkDirectory(path) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error('unsafe-directory');
}

/** All mutations are called under withSetupLock. Discovery never creates files. */
export function profileStore(browser, directory) {
  if (!['chrome', 'firefox'].includes(browser)) throw new Error('invalid-browser');
  const root = join(directory, browser), activePath = join(root, 'active.json');
  const credentialPath = credential => {
    validateCredential(credential);
    if (credential.browser !== browser) throw new Error('invalid-credential');
    return join(root, 'instances', credential.instanceId, `${credential.credentialId}.json`);
  };
  async function read() {
    let pointer;
    try {
      await checkDirectory(directory); await checkDirectory(root);
      pointer = await privateJson(activePath);
    } catch (error) {
      if (!missing(error)) throw error;
      let credential;
      try { await checkDirectory(directory); credential = await privateJson(join(directory, `${browser}.json`)); }
      catch (error) { if (missing(error)) return { revision: null, credentials: [] }; throw error; }
      credentialPath(credential);
      return { revision: `legacy:${credential.credentialId}`, credentials: [credential] };
    }
    const entries = pointer?.version === 1 ? [pointer] : pointer?.version === 2 ? pointer.profiles : undefined;
    if (!idValid(pointer?.revision) || !Array.isArray(entries) || !entries.length || entries.length > MAX_PROFILES ||
      entries.some(entry => !idValid(entry?.instanceId) || !idValid(entry?.credentialId)) ||
      new Set(entries.map(entry => entry.instanceId)).size !== entries.length) throw new Error('invalid-profile');
    // The index is the commit record. Pending and superseded files are never discovered.
    await checkDirectory(join(root, 'instances'));
    const credentials = await Promise.all(entries.map(async ({ instanceId, credentialId }) => {
      await checkDirectory(join(root, 'instances', instanceId));
      const credential = await privateJson(join(root, 'instances', instanceId, `${credentialId}.json`));
      credentialPath(credential);
      if (credential.instanceId !== instanceId || credential.credentialId !== credentialId) throw new Error('invalid-profile');
      return credential;
    }));
    return { revision: pointer.revision, credentials };
  }
  async function save(credential) {
    const path = credentialPath(credential);
    for (const dir of [directory, root, join(root, 'instances'), join(root, 'instances', credential.instanceId)]) await privateDirectory(dir);
    try { await createPrivateJson(path, credential); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = await privateJson(path);
      if (JSON.stringify(existing) !== JSON.stringify(credential)) throw new Error('invalid-profile');
    }
  }
  return {
    read,
    async stage(instanceId) {
      if (!idValid(instanceId)) throw new Error('invalid-credential');
      const { credentials } = await read();
      if (credentials.length >= MAX_PROFILES && !credentials.some(value => value.instanceId === instanceId)) throw new Error('profile-limit');
      const credential = { protocol: PROTOCOL, browser, instanceId, credentialId: randomUUID(), secret: secret() };
      await save(credential); return credential;
    },
    async activate(credential, expectedRevision, signal) {
      const { revision, credentials } = await read();
      if (revision !== expectedRevision) throw new Error('profile-changed');
      const stored = await privateJson(credentialPath(credential));
      if (JSON.stringify(stored) !== JSON.stringify(credential)) throw new Error('invalid-profile');
      const retained = credentials.filter(value => value.instanceId !== credential.instanceId);
      if (retained.length >= MAX_PROFILES) throw new Error('profile-limit');
      if (revision?.startsWith('legacy:') && retained.length) await save(retained[0]);
      const profiles = [...retained, stored].map(({ instanceId, credentialId }) => ({ instanceId, credentialId }));
      const temporary = join(root, `.active-${randomUUID()}.json`);
      try {
        await createPrivateJson(temporary, { version: 2, revision: randomUUID(), profiles });
        signal?.throwIfAborted();
        await rename(temporary, activePath);
      } finally { await unlink(temporary).catch(error => { if (!missing(error)) throw error; }); }
    },
    async discard(credential) {
      const { credentials } = await read();
      if (credentials.some(value => value.instanceId === credential.instanceId && value.credentialId === credential.credentialId)) return;
      await unlink(credentialPath(credential)).catch(error => { if (!missing(error)) throw error; });
    },
  };
}
