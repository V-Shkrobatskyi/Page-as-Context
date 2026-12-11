// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import type { SemanticNode } from '../core/model';

export function collectSemanticNodes(root: SemanticNode): SemanticNode[] {
  const nodes: SemanticNode[] = [];
  const stack = [root];
  while (stack.length) {
    const node = stack.pop()!;
    nodes.push(node);
    for (const child of node.children) stack.push(child);
  }
  return nodes;
}
