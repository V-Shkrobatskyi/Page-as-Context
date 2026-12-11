// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
// Resolve the probe from the helper shipped with the installed test package.
const { servePackageSpike } = /** @type {typeof import('../../../helper/src/package-spike-server.mjs')} */ (
  await import(new URL('./helper/src/package-spike-server.mjs', import.meta.url).href)
);
await servePackageSpike(import.meta.url);
