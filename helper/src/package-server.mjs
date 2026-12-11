// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { browserSetup } from './browser-setup.mjs';
import { serveMcp } from './mcp.mjs';
import { packageClient } from './package-client.mjs';
import { defaultDirectory, isRecord } from './security.mjs';

export { defaultDirectory };

/** @param {string} selectionError */
export function readBrowserPackageArgs(selectionError) {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    directory: { type: 'string' }, 'manifest-home': { type: 'string' },
  } });
  const [browser] = positionals;
  if (positionals.length !== 1 || browser !== 'chrome' && browser !== 'firefox') throw new Error(selectionError);
  if (values['manifest-home'] && !values.directory) throw new Error('Isolated manifests require an explicit state directory.');
  return { browser, directory: values.directory, manifestHome: values['manifest-home'] };
}

/** @param {URL} path */
export async function readPackageVersion(path) {
  const manifest = /** @type {unknown} */ (JSON.parse(await readFile(path, 'utf8')));
  if (!isRecord(manifest) || typeof manifest.version !== 'string' || !manifest.version) throw new Error('Invalid package manifest version.');
  return manifest.version;
}

/**
 * Start a browser-scoped packaged server with its own profile store and setup tools.
 * @param {object} options
 * @param {string} options.browser
 * @param {string} [options.directory]
 * @param {string} [options.manifestHome]
 * @param {string} options.profilePath
 * @param {string} options.clientName
 * @param {string} options.packageUrl
 * @param {string} [options.manifestName]
 * @param {string} [options.setupInstructions]
 */
export async function serveBrowserPackage({ browser, directory = defaultDirectory(), manifestHome, profilePath, clientName, packageUrl,
  manifestName = 'plugin.json', setupInstructions }) {
  const version = await readPackageVersion(new URL(manifestName, packageUrl));
  const profileDirectory = join(directory, profilePath);
  const bridge = packageClient(browser, directory, profileDirectory);
  const setup = browserSetup({ browser, directory, profileDirectory, onActivated: () => bridge.refresh(),
    clientName: `${clientName} — ${browser === 'chrome' ? 'Chrome' : 'Firefox'}`,
    licensePath: fileURLToPath(new URL('./runtime/LICENSE', packageUrl)),
    installOptions: manifestHome ? { manifestHome } : {},
  });
  return serveMcp(undefined, undefined, process.stdin, process.stdout, false, { bridge, setup, version, setupInstructions });
}
