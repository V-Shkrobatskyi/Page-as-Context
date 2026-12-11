// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, cp, lstat, mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { jsonObject, requireObject } from '../browser-check-data.mjs';

export const packageRepo = fileURLToPath(new URL('../../', import.meta.url));

// Pinned official Node archive. Builders use the archive provided by the caller.
export const packagedNode = {
  version: '24.10.0',
  platform: 'darwin',
  arch: 'arm64',
  archiveSha256: 'fbc3d6e1e1d962450d058e918214373872cc4c46e08673f31c35932afac4a8c5',
};

/** @param {Uint8Array} bytes */
export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** @param {string} archive */
export async function verifyNodeArchive(archive) {
  if (sha256(await readFile(archive)) !== packagedNode.archiveSha256) throw new Error('Official Node archive checksum mismatch.');
}

/**
 * @param {string} archive
 * @param {string} plugin
 */
export async function stageNodeRuntime(archive, plugin) {
  const runtime = join(plugin, 'runtime');
  const archiveRoot = `node-v${packagedNode.version}-${packagedNode.platform}-${packagedNode.arch}`;
  await mkdir(runtime, { recursive: true });
  execFileSync('/usr/bin/tar', ['-xzf', archive, '-C', runtime, '--strip-components=2', `${archiveRoot}/bin/node`]);
  execFileSync('/usr/bin/tar', ['-xzf', archive, '-C', runtime, '--strip-components=1', `${archiveRoot}/LICENSE`]);
  await chmod(join(runtime, 'node'), 0o755);
}

/**
 * @param {string} repo
 * @param {string} plugin
 * @param {boolean} [includeSource]
 */
export async function stagePackageHelper(repo, plugin, includeSource = true) {
  const source = join(repo, 'helper');
  const destination = join(plugin, 'helper');
  await mkdir(destination);
  for (const name of ['package.json', 'package-lock.json', 'LICENSE', 'MCP_SDK_LICENSE', 'THIRD_PARTY_NOTICES.txt']) {
    await copyFile(join(source, name), join(destination, name));
  }
  if (includeSource) await cp(join(source, 'src'), join(destination, 'src'), { recursive: true });
  execFileSync('npm', ['ci', '--prefix', destination, '--omit=dev', '--ignore-scripts', '--bin-links=false', '--offline', '--no-audit', '--no-fund'], { stdio: 'pipe' });
}

/** @param {string} plugin */
export async function helperDependencies(plugin) {
  const lock = jsonObject(await readFile(join(plugin, 'helper/package-lock.json'), 'utf8'), 'helper package lock');
  const packages = requireObject(lock.packages, 'helper lock packages');
  return Object.entries(packages).filter(([path]) => path).map(([path, value]) => {
    const { version, license, integrity } = requireObject(value, `helper lock entry ${path}`);
    return { path, version, license, integrity };
  });
}

/** @param {string} path */
export async function readPackageManifest(path) {
  return jsonObject(await readFile(path, 'utf8'), `package manifest ${path}`);
}

/**
 * @param {string} root
 * @param {string} [prefix]
 * @returns {Promise<string[]>}
 */
export async function listPackageFiles(root, prefix = '') {
  const files = [];
  for (const name of (await readdir(root)).sort()) {
    const path = join(root, name), relative = prefix + name;
    const entry = await lstat(path);
    if (entry.isDirectory()) files.push(...await listPackageFiles(path, `${relative}/`));
    else if (entry.isFile()) files.push(relative);
    else throw new Error(`Unsafe package entry: ${relative}`);
  }
  return files;
}

/** @param {string} root */
export async function packageInventory(root) {
  /** @type {Record<string, string>} */
  const hashes = Object.create(null);
  for (const path of await listPackageFiles(root)) hashes[path] = sha256(await readFile(join(root, path)));
  return hashes;
}
