// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
// Resolve the helper from the installed package layout.
const { readBrowserPackageArgs, serveBrowserPackage } = /** @type {typeof import('../../../helper/src/package-server.mjs')} */ (
  await import(new URL('./helper/src/package-server.mjs', import.meta.url).href)
);
const args = readBrowserPackageArgs('Select exactly chrome or firefox through the packaged browser server.');
const { browser } = args;
await serveBrowserPackage({
  ...args,
  profilePath: 'github-copilot-app/profiles',
  clientName: 'GitHub Copilot app',
  packageUrl: import.meta.url,
  setupInstructions: `This GitHub Copilot app server is configured for ${browser}. Use a local desktop session on the browser computer; never copy credentials into cloud, SSH or container sessions. For setup, call setup_status, ask for the browser instance ID and extension ID, then prepare_browser_setup. Show the returned changes and obtain explicit user approval before confirm_browser_setup. Keep client confirmation enabled for that mutating tool. Automatic mode connects the bridge; in Manual mode ask the user to click Start helper connection; call get_pairing_status for progress and the code. The user compares the code and approves pairing in the browser. Never approve pairing or page actions for the user. Pairing alone grants no tab access. In Automatic, ask the user to choose AI: Read or Write again in each source tab popup after approval, even if the tab was already shared. To add or reconnect a browser profile, prepare setup for that instance and show the returned reason. Credentials become active after successful pairing. Other profiles stay configured. No tab grants, Write or session approvals transfer. In Manual, pairing alone grants no tab access; the user must connect the selected tab in MCP settings. Use list_shared_tabs or resolve_shared_tab for current Connection IDs; never ask the user to copy them. Never substitute an instance or client ID for a Connection ID. If setup expires, prepare a new request. Never replay a denied action or an action with outcome-unknown. To switch browsers, use the other packaged browser server and complete its setup separately.`,
});
