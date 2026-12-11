// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only

import { readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { assertSemanticNode } from '@/tests/helpers/assert-semantic-node';
import { fixtureDirectory, readJsonFixture, readSemanticFixture } from '@/tests/helpers/fixture-files';

const rawDirectory = resolve(fixtureDirectory, 'raw-ax');
const semanticDirectory = resolve(fixtureDirectory, 'semantic');
const scenarios = ['basic-page', 'form', 'tabs', 'accordion', 'table', 'dialog', 'checked-tristate'] as const;

describe('fixture corpus', () => {
  it('contains exactly the required raw and semantic scenarios', async () => {
    const [rawFiles, semanticFiles] = await Promise.all([
      readdir(rawDirectory),
      readdir(semanticDirectory),
    ]);
    const expected = scenarios.map((scenario) => `${scenario}.json`).sort();

    expect(rawFiles.filter((file) => file.endsWith('.json')).sort()).toEqual(expected);
    expect(semanticFiles.filter((file) => file.endsWith('.json')).sort()).toEqual(expected);
  });

  for (const scenario of scenarios) {
    it(`has valid raw AX and normalized semantic data for ${scenario}`, async () => {
      const [raw, tree] = await Promise.all([
        readJsonFixture(resolve(rawDirectory, `${scenario}.json`)),
        readSemanticFixture(resolve(semanticDirectory, `${scenario}.json`)),
      ]);

      expect(raw).toEqual(expect.objectContaining({ nodes: expect.any(Array) }));
      expect((raw as { nodes: unknown[] }).nodes.length).toBeGreaterThan(0);

      expect(tree.schemaVersion).toBe(1);
      assertSemanticNode(tree.root);
    });
  }
});
