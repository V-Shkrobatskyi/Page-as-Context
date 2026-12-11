// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only

import type { ExportPresentation } from '../contracts';
import { renderAgentHeader } from './agent-header';
import { renderExportAttribution } from './attribution';
import type { SemanticNode, SemanticTree } from '../model';
import { renderNodeAttributes, textTreeSerializer } from './text-tree';

const SAFE_ROLE = /^\p{L}[\p{L}\p{N}_-]*$/u;

export const {
  serialize: serializeSemanticText,
  countCharacters: countSemanticTextCharacters,
  measureEncoding: measureSemanticTextEncoding,
} = textTreeSerializer('semantic-text', renderSemanticTextHeader, renderNode);

export function renderSemanticTextHeader(tree: SemanticTree, lines: string[], attribution = renderExportAttribution(), options: ExportPresentation = {}): void {
  if (renderAgentHeader(tree, lines, options)) return;
  if (tree.sourceUrl === undefined && tree.capturedAt === undefined) return;

  lines.push(`Page: ${headerValue(tree.title, 'Untitled page')}`);
  lines.push(`URL: ${headerValue(tree.sourceUrl, 'Unavailable')}`);
  if (tree.selectedElementTag !== undefined) lines.push(`Element: Selected block <${headerValue(tree.selectedElementTag, '')}>`);
  lines.push(`Browser: ${headerValue(tree.browser, 'Unavailable')}`);
  lines.push(`Captured: ${headerValue(tree.capturedAt, 'Unavailable')}`);
  lines.push(attribution, '');
}

function headerValue(value: string | undefined, fallback: string): string {
  return (value ?? fallback).replace(/\r?\n/gu, ' ');
}

function renderNode(node: SemanticNode): string {
  const fields = [renderRole(node.role)];
  if (node.name !== undefined) fields.push(quote(node.name));

  const attributes = renderNodeAttributes(node, quote);
  if (attributes.length > 0) fields.push(`[${attributes.join(', ')}]`);

  return fields.join(' ');
}

function renderRole(role: string): string {
  return SAFE_ROLE.test(role) ? role : `role=${quote(role)}`;
}

function quote(value: string): string {
  return JSON.stringify(value)
    .replace(/\u2028/gu, '\\u2028')
    .replace(/\u2029/gu, '\\u2029');
}
