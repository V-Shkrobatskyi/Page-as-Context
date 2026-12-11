// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import { inspectChatGPTLoader } from './inspect-chatgpt-loader.mjs';

inspectChatGPTLoader({
  executable: 'codex',
  marketplacePath: process.argv[2],
  pluginId: 'page-as-context-package-spike@page-as-context-local',
  pluginName: 'page-as-context-package-spike',
  serverNames: ['page-as-context-package-spike'],
  toolNames: ['package_probe', 'transport_probe'],
});
