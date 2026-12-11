// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import { toolCatalog } from '../../helper/src/catalog.mjs';
import { inspectChatGPTLoader } from './inspect-chatgpt-loader.mjs';

inspectChatGPTLoader({
  executable: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
  marketplacePath: process.argv[2],
  pluginId: 'page-as-context@page-as-context-desktop',
  pluginName: 'page-as-context',
  serverNames: ['browser-chrome', 'browser-firefox'],
  toolNames: [
    ...toolCatalog().map(tool => tool.name),
    'cancel_browser_setup', 'confirm_browser_setup', 'get_pairing_status', 'prepare_browser_setup', 'setup_status',
  ],
  checkServerVersions: true,
});
