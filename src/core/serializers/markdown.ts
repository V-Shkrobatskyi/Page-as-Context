// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only

import type { ExportPresentation } from '../contracts';
import { renderAgentHeader } from './agent-header';
import { renderExportAttribution } from './attribution';
import type { SemanticNode, SemanticTree } from '../model';
import { renderNodeAttributes, textTreeSerializer } from './text-tree';

export const {
  serialize: serializeMarkdown,
  countCharacters: countMarkdownCharacters,
  measureEncoding: measureMarkdownEncoding,
} = textTreeSerializer('markdown', renderMarkdownHeader, renderNode);

export function renderMarkdownHeader(tree: SemanticTree, lines: string[], attribution = renderExportAttribution(), options: ExportPresentation = {}): void {
  if (renderAgentHeader(tree, lines, options, true)) return;
  if (tree.sourceUrl === undefined && tree.capturedAt === undefined) {
    if (tree.title !== undefined) lines.push(`# ${escapeText(tree.title)}`, '');
    return;
  }

  lines.push(`**Page:** ${escapeText(tree.title ?? 'Untitled page')}`);
  lines.push(`**URL:** ${code(tree.sourceUrl ?? 'Unavailable')}`);
  if (tree.selectedElementTag !== undefined) lines.push(`**Element:** Selected block ${code(`<${tree.selectedElementTag}>`)}`);
  lines.push(`**Browser:** ${escapeText(tree.browser ?? 'Unavailable')}`);
  lines.push(`**Captured:** ${escapeText(tree.capturedAt ?? 'Unavailable')}`);
  lines.push(attribution, '');
}

function renderNode(node: SemanticNode): string {
  const attributes = renderNodeAttributes(node, code);
  const label = node.name === undefined ? '' : ` — ${escapeText(node.name)}`;
  const detail = attributes.length === 0 ? '' : ` (${attributes.join(', ')})`;
  return `- **${escapeText(node.role)}**${label}${detail}`;
}

function escapeText(value: string): string {
  return value.replace(/[\\`*_{}[\]()<>#+\-.!|]/gu, '\\$&').replace(/\r?\n/gu, ' ');
}

function code(value: string): string {
  const text = value.replace(/\r\n?|\n/gu, ' ');
  if (!text) return '""';
  let longest = 0;
  for (const match of text.matchAll(/`+/gu)) longest = Math.max(longest, match[0].length);
  const fence = '`'.repeat(longest + 1);
  // CommonMark ignores backslash escapes inside code spans. A longer fence
  // keeps arbitrary content inert; padding avoids merging with edge backticks
  // and preserves significant leading/trailing spaces after normalization.
  const pad = text.startsWith('`') || text.endsWith('`') ||
    text.startsWith(' ') && text.endsWith(' ') && /[^ ]/u.test(text) ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}
