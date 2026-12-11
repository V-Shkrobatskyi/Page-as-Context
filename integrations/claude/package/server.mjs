// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// Resolve the helper from the installed package layout.
const { defaultDirectory, readPackageVersion, serveBrowserPackage } = /** @type {typeof import('../../../helper/src/package-server.mjs')} */ (
  await import(new URL('./helper/src/package-server.mjs', import.meta.url).href)
);
const { positionals, values } = parseArgs({ allowPositionals: true, options: {
  directory: { type: 'string' }, 'manifest-home': { type: 'string' }, client: { type: 'string', default: 'desktop' },
} });
const [browser] = positionals;
if (positionals.length > 1 || browser !== undefined && browser !== 'chrome' && browser !== 'firefox' || values.client === 'code' && browser === undefined) {
  throw new Error('In the extension configuration, set Browser to exactly chrome or firefox, then restart the extension.');
}
const manifestHome = values['manifest-home'];
if (manifestHome && !values.directory) throw new Error('Isolated manifests require an explicit state directory.');
if (!['desktop', 'code'].includes(values.client)) throw new Error('Invalid Claude entry point.');
const directory = values.directory ?? defaultDirectory();
if (browser === undefined) {
  const { serveDesktopMcp } = await import('./desktop-server.mjs');
  const version = await readPackageVersion(new URL('./manifest.json', import.meta.url));
  await serveDesktopMcp({ directory, version,
    licensePath: fileURLToPath(new URL('./runtime/LICENSE', import.meta.url)),
    installOptions: manifestHome ? { manifestHome } : {} });
} else {
  const codeClient = values.client === 'code';
  await serveBrowserPackage({
    browser, directory, manifestHome,
    profilePath: codeClient ? 'claude-code/profiles' : 'claude/profiles',
    clientName: codeClient ? 'Claude Code' : 'Claude Desktop',
    packageUrl: import.meta.url,
    manifestName: 'manifest.json',
    setupInstructions: `This extension is configured for ${browser}. For setup, call setup_status, ask for the browser instance ID and extension ID, then prepare_browser_setup. Show the returned changes and obtain explicit user approval before confirm_browser_setup. Keep client confirmation enabled for that mutating tool. Automatic mode connects the bridge; in Manual mode ask the user to click Start helper connection; call get_pairing_status for progress and the code. The user compares the code and approves pairing in the browser. Never approve pairing or page actions for the user. Pairing alone grants no tab access. In Automatic, ask the user to choose AI: Read or Write again in each source tab popup after approval, even if the tab was already shared. To add or reconnect a browser profile, prepare setup for that instance and show the returned reason. Credentials become active after successful pairing. Other profiles stay configured. No tab grants, Write or session approvals transfer. In Manual, pairing alone grants no tab access; the user must connect the selected tab in MCP settings. Use list_shared_tabs or resolve_shared_tab for current Connection IDs; never ask the user to copy them. Never substitute an instance or client ID for a Connection ID. If setup expires, prepare a new request. Never replay a denied action or an action with outcome-unknown. To switch browsers, change the extension configuration and restart it.`,
  });
}
