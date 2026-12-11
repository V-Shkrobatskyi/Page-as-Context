// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
// The installed plugin includes the helper sources and their locked dependencies.
export const { createDesktopServer, serveDesktopMcp } = /** @type {typeof import('../../../helper/src/claude-desktop-server.mjs')} */ (
  await import(new URL('./helper/src/claude-desktop-server.mjs', import.meta.url).href)
);
