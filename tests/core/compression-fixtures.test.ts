// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only

import { readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { assertSemanticNode } from '@/tests/helpers/assert-semantic-node';
import { fixtureDirectory, readSemanticFixture } from '@/tests/helpers/fixture-files';

const inputDirectory = resolve(fixtureDirectory, 'compression-input');
const detailedDirectory = resolve(fixtureDirectory, 'compression-expected', 'detailed');
const compactDirectory = resolve(fixtureDirectory, 'compression-expected', 'compact');

describe('compression fixture corpus', () => {
  it('pairs each input with detailed and compact targets', async () => {
    const [inputs, detailed, compact] = await Promise.all([
      readdir(inputDirectory),
      readdir(detailedDirectory),
      readdir(compactDirectory),
    ]);
    const json = (files: string[]) => files.filter((file) => file.endsWith('.json')).sort();

    expect(json(detailed)).toEqual(json(inputs));
    expect(json(compact)).toEqual(json(inputs));
  });

  for (const scenario of ['noise-baseline', 'interactive-safety'] as const) {
    it(`keeps valid tree contracts in ${scenario}`, async () => {
      const [input, detailed, compact] = await Promise.all([
        readSemanticFixture(resolve(inputDirectory, `${scenario}.json`)),
        readSemanticFixture(resolve(detailedDirectory, `${scenario}.json`)),
        readSemanticFixture(resolve(compactDirectory, `${scenario}.json`)),
      ]);

      expect(input.schemaVersion).toBe(1);
      expect(detailed.schemaVersion).toBe(1);
      expect(compact.schemaVersion).toBe(1);
      assertSemanticNode(input.root);
      assertSemanticNode(detailed.root);
      assertSemanticNode(compact.root);
    });
  }
});
