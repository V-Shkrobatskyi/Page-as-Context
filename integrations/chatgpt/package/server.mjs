// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
import { parseArgs } from 'node:util';

// Resolve the helper from the installed package layout.
const { serveBrowserPackage } = /** @type {typeof import('../../../helper/src/package-server.mjs')} */ (
  await import(new URL('./helper/src/package-server.mjs', import.meta.url).href)
);
const { positionals, values } = parseArgs({ allowPositionals: true, options: { directory: { type: 'string' }, 'manifest-home': { type: 'string' } } });
const [browser] = positionals;
if (positionals.length !== 1 || browser === undefined) throw new Error('Select chrome or firefox.');
if (values['manifest-home'] && !values.directory) throw new Error('Isolated manifests require an explicit state directory.');
await serveBrowserPackage({
  browser,
  directory: values.directory,
  manifestHome: values['manifest-home'],
  profilePath: 'chatgpt/profiles',
  clientName: 'ChatGPT',
  packageUrl: import.meta.url,
});
