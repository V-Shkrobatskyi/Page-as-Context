// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { SemanticTree } from '@/src/core';

export const fixtureDirectory = fileURLToPath(new URL('../fixtures/', import.meta.url));

export async function readJsonFixture(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8'));
}

export async function readSemanticFixture(path: string): Promise<SemanticTree> {
  return await readJsonFixture(path) as SemanticTree;
}
