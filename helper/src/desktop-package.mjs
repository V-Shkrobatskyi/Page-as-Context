// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
import { readFile, lstat, readdir, mkdir, cp, chmod, rename, unlink, rmdir } from 'node:fs/promises';
import { join, resolve, isAbsolute } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { privateDirectory, privateJson, createPrivateJson, isFileError, isRecord } from './security.mjs';

export const PLUGIN = 'page-as-context', MARKETPLACE = 'page-as-context-desktop';
/** @typedef {(args: string[]) => Promise<string>} CodexCommand */
/** @typedef {{ format: 1, version: string, releases?: string[] }} Deployment */

/** @param {Uint8Array} bytes */
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
/** @param {string} path */
const exists = async path => { try { return await lstat(path); } catch (error) { if (!isFileError(error, 'ENOENT')) throw error; } };
/**
 * @param {unknown} value
 * @returns {value is string}
 */
const validVersion = value => typeof value === 'string' && /^\d+\.\d+\.\d+$/u.test(value);
/**
 * @param {unknown} value
 * @returns {value is Deployment}
 */
function validDeployment(value) {
  return isRecord(value) && value.format === 1 && validVersion(value.version) &&
    (value.releases === undefined || Array.isArray(value.releases) && value.releases.every(validVersion));
}

/**
 * @param {string} path
 * @param {unknown} value
 */
export async function atomicPrivateJson(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await createPrivateJson(temporary, value);
  try { await rename(temporary, path); } catch (error) { await unlink(temporary); throw error; }
}
/**
 * @param {string} root
 * @param {string} [prefix]
 * @returns {Promise<string[]>}
 */
async function tree(root, prefix = '') {
  const files = [];
  for (const name of (await readdir(root)).sort()) {
    const path = join(root, name), stat = await lstat(path);
    if (stat.isSymbolicLink() || !stat.isFile() && !stat.isDirectory()) throw new Error('unsafe-package-entry');
    if (stat.isDirectory()) files.push(...await tree(path, `${prefix}${name}/`));
    else files.push(`${prefix}${name}`);
  }
  return files;
}
/** @param {string} root */
export async function verifyPackage(root) {
  root = resolve(root);
  if (!(await lstat(root)).isDirectory()) throw new Error('unsafe-package');
  const indexBytes = await readFile(join(root, 'PACKAGE.json'));
  const index = /** @type {unknown} */ (JSON.parse(indexBytes.toString('utf8')));
  if (!isRecord(index) || index.format !== 1 || !validVersion(index.version) || index.platform !== 'darwin' ||
    index.arch !== 'arm64' || !isRecord(index.files)) throw new Error('invalid-package');
  const files = Object.fromEntries(Object.entries(index.files).map(([path, checksum]) => {
    if (isAbsolute(path) || path.includes('\\') || path.split('/').some(part => !part || part === '.' || part === '..') ||
      typeof checksum !== 'string' || !/^[a-f0-9]{64}$/u.test(checksum)) throw new Error('invalid-package-path');
    return /** @type {const} */ ([path, checksum]);
  }));
  const paths = Object.keys(files).sort();
  if (JSON.stringify((await tree(root)).filter(path => path !== 'PACKAGE.json').sort()) !== JSON.stringify(paths)) throw new Error('package-inventory-mismatch');
  for (const path of paths) if (sha256(await readFile(join(root, path))) !== files[path]) throw new Error('package-checksum-mismatch');
  const manifest = /** @type {unknown} */ (JSON.parse(await readFile(join(root, 'plugins', PLUGIN, 'plugin.json'), 'utf8')));
  if (!isRecord(manifest) || manifest.name !== PLUGIN || manifest.version !== index.version) throw new Error('invalid-package-identity');
  return { ...index, version: index.version, files, digest: sha256(indexBytes) };
}
/** @param {string} version */
export function catalog(version) {
  if (!validVersion(version)) throw new Error('invalid-version');
  return { name: MARKETPLACE, interface: { displayName: 'Page as Context' }, plugins: [{ name: PLUGIN,
    source: { source: 'local', path: `./releases/${version}/plugins/${PLUGIN}` },
    policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Productivity' }] };
}
/** @returns {CodexCommand} */
export function codexRunner(executable = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex') {
  return async args => {
    try {
      const result = await promisify(execFile)(executable, args, { timeout: 30000, maxBuffer: 1024 * 1024, env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' } });
      return result.stdout;
    } catch { throw new Error('chatgpt-command-failed'); }
  };
}
/**
 * @param {string} root
 * @param {string} directory
 */
export async function stagePackage(root, directory) {
  const index = await verifyPackage(root);
  const base = await privateDirectory(join(directory, 'chatgpt'));
  const releases = await privateDirectory(join(base, 'releases'));
  const target = join(releases, index.version);
  if (await exists(target)) {
    if ((await verifyPackage(target)).digest !== index.digest) throw new Error('version-already-used');
    return { index, target };
  }
  const stage = join(releases, `.stage-${randomUUID()}`);
  await mkdir(stage, { mode: 0o700 });
  await cp(root, stage, { recursive: true, force: false, errorOnExist: true });
  for (const path of await tree(stage)) await chmod(join(stage, path), path.endsWith('/runtime/node') ? 0o700 : 0o600);
  /** @param {string} path */
  async function privateDirs(path) { await chmod(path, 0o700); for (const name of await readdir(path)) if ((await lstat(join(path, name))).isDirectory()) await privateDirs(join(path, name)); }
  await privateDirs(stage);
  if ((await verifyPackage(stage)).digest !== index.digest) throw new Error('staging-failed');
  await rename(stage, target);
  return { index, target };
}
/**
 * @param {CodexCommand} run
 * @param {string} base
 */
async function ownMarketplace(run, base) {
  const result = /** @type {unknown} */ (JSON.parse(await run(['plugin', 'marketplace', 'list', '--json'])));
  if (!isRecord(result) || !Array.isArray(result.marketplaces)) throw new Error('invalid-marketplace-list');
  let owned = false;
  for (const entry of result.marketplaces) {
    if (!isRecord(entry) || typeof entry.name !== 'string') throw new Error('invalid-marketplace-list');
    if (entry.name !== MARKETPLACE) continue;
    if (typeof entry.root !== 'string' || !entry.root || resolve(entry.root) !== resolve(base)) throw new Error('marketplace-name-in-use');
    owned = true;
  }
  return owned;
}
/**
 * @param {CodexCommand} run
 * @param {string} base
 */
async function refreshLocalMarketplace(run, base) {
  // The CLI upgrade command only supports Git sources. Re-register this owned
  // local source through supported commands; the recovery journal covers gaps.
  await ownMarketplace(run, base);
  await run(['plugin', 'marketplace', 'remove', MARKETPLACE]);
  await run(['plugin', 'marketplace', 'add', base]);
}
/**
 * @param {string} directory
 * @param {{ run?: CodexCommand }} [options]
 */
export async function recoverDesktopPackage(directory, { run = codexRunner() } = {}) {
  const base = await privateDirectory(join(directory, 'chatgpt'));
  const journalPath = join(base, 'plugin-update.json');
  if (!await exists(journalPath)) return false;
  const journal = /** @type {unknown} */ (await privateJson(journalPath));
  if (!isRecord(journal) || journal.format !== 1 || !validVersion(journal.nextVersion)) throw new Error('invalid-update-journal');
  const { previous, previousCatalog, nextVersion } = journal;
  if (previous != null && !validDeployment(previous) ||
    previousCatalog != null && (!previous || JSON.stringify(previousCatalog) !== JSON.stringify(catalog(previous.version)))) throw new Error('invalid-update-journal');
  const catalogPath = join(base, '.agents/plugins/marketplace.json');
  const current = /** @type {unknown} */ (await exists(catalogPath) ? await privateJson(catalogPath) : undefined);
  if (current !== undefined && JSON.stringify(current) !== JSON.stringify(catalog(nextVersion)) &&
    (previousCatalog == null || JSON.stringify(current) !== JSON.stringify(previousCatalog))) throw new Error('marketplace-changed');
  const registered = await ownMarketplace(run, base);
  if (previousCatalog != null) {
    await atomicPrivateJson(catalogPath, previousCatalog);
    if (registered) await refreshLocalMarketplace(run, base);
    else await run(['plugin', 'marketplace', 'add', base]);
    await run(['plugin', 'add', `${PLUGIN}@${MARKETPLACE}`, '--json']);
  } else {
    if (registered) {
      await run(['plugin', 'remove', `${PLUGIN}@${MARKETPLACE}`, '--json']).catch(() => {});
      await run(['plugin', 'marketplace', 'remove', MARKETPLACE]);
    }
    if (current !== undefined) await unlink(catalogPath);
  }
  const recordPath = join(base, 'deployment.json');
  if (previous) await atomicPrivateJson(recordPath, previous);
  else if (await exists(recordPath)) {
    const record = /** @type {unknown} */ (await privateJson(recordPath));
    if (!validDeployment(record) || record.version !== nextVersion) throw new Error('deployment-changed');
    await unlink(recordPath);
  }
  await unlink(journalPath);
  return true;
}
/**
 * @param {string} root
 * @param {string} directory
 * @param {{ run?: CodexCommand, fault?: (point: 'catalog' | 'installed') => void | Promise<void> }} [options]
 */
export async function installDesktopPackage(root, directory, { run = codexRunner(), fault = () => {} } = {}) {
  await recoverDesktopPackage(directory, { run });
  const { index, target } = await stagePackage(root, directory);
  const base = await privateDirectory(join(directory, 'chatgpt'));
  const recordPath = join(base, 'deployment.json');
  const previous = /** @type {unknown} */ (await exists(recordPath) ? await privateJson(recordPath) : undefined);
  if (previous !== undefined && !validDeployment(previous)) throw new Error('invalid-deployment');
  const catalogDir = join(base, '.agents/plugins'); await mkdir(catalogDir, { recursive: true, mode: 0o700 });
  const catalogPath = join(catalogDir, 'marketplace.json');
  const oldCatalog = /** @type {unknown} */ (await exists(catalogPath) ? await privateJson(catalogPath) : undefined);
  if (oldCatalog !== undefined && (!previous || JSON.stringify(oldCatalog) !== JSON.stringify(catalog(previous.version)))) throw new Error('marketplace-changed');
  const alreadyRegistered = await ownMarketplace(run, base);
  await createPrivateJson(join(base, 'plugin-update.json'), { format: 1, nextVersion: index.version, previous: previous ?? null, previousCatalog: oldCatalog ?? null });
  await atomicPrivateJson(catalogPath, catalog(index.version));
  try {
    await fault('catalog');
    if (!alreadyRegistered) await run(['plugin', 'marketplace', 'add', base]);
    else await refreshLocalMarketplace(run, base);
    await run(['plugin', 'add', `${PLUGIN}@${MARKETPLACE}`, '--json']);
    await fault('installed');
    await atomicPrivateJson(recordPath, { format: 1, version: index.version, digest: index.digest,
      releases: [...new Set([...(previous?.releases ?? []), index.version])], enabled: true });
    await unlink(join(base, 'plugin-update.json'));
    return { version: index.version, packagePath: target, restartRequired: true };
  } catch (error) {
    try { await recoverDesktopPackage(directory, { run }); }
    catch { throw new Error('plugin-rollback-needs-retry'); }
    throw error;
  }
}
/**
 * @param {string} directory
 * @param {{ run?: CodexCommand, removeFiles?: boolean }} [options]
 */
export async function removeDesktopPackage(directory, { run = codexRunner(), removeFiles = false } = {}) {
  await recoverDesktopPackage(directory, { run });
  const base = await privateDirectory(join(directory, 'chatgpt'));
  const recordPath = join(base, 'deployment.json');
  const record = /** @type {unknown} */ (await privateJson(recordPath));
  if (!validDeployment(record) || !record.releases) throw new Error('invalid-deployment');
  const catalogPath = join(base, '.agents/plugins/marketplace.json');
  if (JSON.stringify(await privateJson(catalogPath)) !== JSON.stringify(catalog(record.version))) throw new Error('marketplace-changed');
  const registered = await ownMarketplace(run, base);
  if (removeFiles) for (const version of record.releases) await verifyPackage(join(base, 'releases', version));
  if (registered) { await run(['plugin', 'remove', `${PLUGIN}@${MARKETPLACE}`, '--json']); await run(['plugin', 'marketplace', 'remove', MARKETPLACE]); }
  await unlink(catalogPath);
  if (removeFiles) {
    // Verify first, remove exact inventory entries only, then empty directories.
    for (const version of record.releases) {
      const root = join(base, 'releases', version), index = await verifyPackage(root);
      for (const path of Object.keys(index.files)) await unlink(join(root, path));
      await unlink(join(root, 'PACKAGE.json'));
      /** @param {string} path */
      async function emptyDirs(path) { for (const name of await readdir(path)) await emptyDirs(join(path, name)); await rmdir(path); }
      await emptyDirs(root);
    }
  }
  await atomicPrivateJson(recordPath, { ...record, enabled: false, ...(removeFiles ? { releases: [] } : {}) });
  return { removed: true, bridgeRetained: true, credentialsRetained: true, restartRequired: true };
}
