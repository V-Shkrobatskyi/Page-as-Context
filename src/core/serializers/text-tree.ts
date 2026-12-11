// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only

import type { ExportPresentation, SerializedContext } from '../contracts';
import type { NodeStates, SemanticNode, SemanticTree } from '../model';
import { renderExportAttribution } from './attribution';
import { createEncodingCounter } from './maximum-cost';

type RenderHeader = (tree: SemanticTree, lines: string[], attribution: string, options: ExportPresentation) => void;
type RenderNode = (node: SemanticNode) => string;

/** Use the same lines for export, exact character counts and encoding estimates. */
export function textTreeSerializer(format: 'markdown' | 'semantic-text', renderHeader: RenderHeader, renderNode: RenderNode) {
  function render(tree: SemanticTree, attribution: string, options: ExportPresentation, lines?: string[], measure?: (line: string) => void): number {
    const headers = lines ?? [];
    renderHeader(tree, headers, attribution, options);
    let characters = 0;
    for (const line of headers) {
      characters += line.length + 1;
      measure?.(line);
    }

    function visit(node: SemanticNode, depth: number): void {
      const line = `${'  '.repeat(depth)}${renderNode(node)}`;
      lines?.push(line);
      measure?.(line);
      characters += line.length + 1;
      for (const child of node.children) visit(child, depth + 1);
    }
    visit(tree.root, 0);
    return characters;
  }

  return {
    serialize(tree: SemanticTree, attribution = renderExportAttribution(), options: ExportPresentation = {}): SerializedContext {
      const lines: string[] = [];
      const characterCount = render(tree, attribution, options, lines);
      return { format, content: `${lines.join('\n')}\n`, characterCount };
    },
    measureEncoding(tree: SemanticTree, attribution = renderExportAttribution(), options: ExportPresentation = {}): { characters: number; cost: number } {
      const counter = createEncodingCounter();
      const characters = render(tree, attribution, options, undefined, counter.add);
      return { characters, cost: counter.total() };
    },
    countCharacters(tree: SemanticTree, attribution = renderExportAttribution(), options: ExportPresentation = {}): number {
      return render(tree, attribution, options);
    },
  };
}

const stateOrder: readonly (keyof NodeStates)[] = [
  'checked', 'selected', 'expanded', 'disabled', 'required', 'focusable', 'readOnly', 'focused',
];

export function renderNodeAttributes(node: SemanticNode, encodeValue: (value: string) => string): string[] {
  const attributes: string[] = [];
  if (node.actionRef !== undefined) attributes.push(`ref=${encodeValue(node.actionRef)}`);
  if (node.placeholder !== undefined) attributes.push(`placeholder=${encodeValue(node.placeholder)}`);
  if (node.description !== undefined) attributes.push(`description=${encodeValue(node.description)}`);
  if (node.errorMessage !== undefined) attributes.push(`errorMessage=${encodeValue(node.errorMessage)}`);
  if (node.value !== undefined) attributes.push(`value=${encodeValue(node.value)}`);
  for (const state of stateOrder) {
    const value = node.states?.[state];
    if (value !== undefined) attributes.push(`${state === 'readOnly' ? 'readonly' : state}=${value}`);
  }
  if (node.level !== undefined) attributes.push(`level=${node.level}`);
  if (node.href !== undefined) attributes.push(`href=${encodeValue(node.href)}`);
  return attributes;
}
