// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import type { CompressionLevel } from '../core/contracts';
import { prepareExport } from '../core/export';
import type { SemanticTree } from '../core/model';
import { boundedScopeTree, projectFillScope, SCOPE_MAX_BYTES, type FillScopeRequest, type ScopeInfo } from './fill-scoped';
import type { resolveMcpSettings } from './settings';
import { projectTargetRead, unavailableTarget, TARGET_MAX_BYTES, type TargetReadRequest, type TargetReadInfo } from './targeted-read';

interface CaptureOutputOptions {
  effective: Pick<Awaited<ReturnType<typeof resolveMcpSettings>>, 'preferences' | 'filters' | 'data'>;
  compression: CompressionLevel;
  partial: boolean;
  responseReserveBytes: number;
  fillScope?: FillScopeRequest;
  targetRead?: TargetReadRequest;
}

/** Renders a captured tree with the same data controls across full, scoped, and targeted responses. */
export function renderMcpCapture(tree: SemanticTree, {
  effective, compression, partial, responseReserveBytes, fillScope, targetRead,
}: CaptureOutputOptions) {
  let projected: SemanticTree | undefined;
  const render = (source: SemanticTree, observeTree?: (tree: SemanticTree) => void) =>
    prepareExport(source, compression, effective.preferences.format, effective.preferences.redactSensitiveData,
      effective.filters, effective.data, { profile: 'agent-context' }, observeTree);
  let output = render(tree, sanitized => { projected = targetRead ? sanitized : boundedScopeTree(sanitized); });
  const fullOutput = output;
  let scope: ScopeInfo | undefined;
  if (fillScope) {
    const selected = projectFillScope(projected ?? { schemaVersion: 1, root: { role: 'page', children: [] } }, fillScope);
    scope = selected.scope;
    if (!projected || partial) scope = { ...scope, kind: 'full', omitted: 'none', fallbackReason: partial ? 'capture-partial' : 'comparison-unavailable-or-limit' };
    if (scope.kind === 'scoped') {
      output = render(selected.tree);
      if (new TextEncoder().encode(JSON.stringify(JSON.stringify(output.serialized.content))).length + 2048 > SCOPE_MAX_BYTES) {
        output = fullOutput; scope = { ...scope, kind: 'full', omitted: 'none', fallbackReason: 'scoped-response-limit' };
        delete scope.parentTag; delete scope.parentSummaryOnly; delete scope.relatedRegionRemoved;
      }
    }
  }
  let target: TargetReadInfo | undefined;
  if (targetRead) {
    const source = projected ?? { schemaVersion: 1, root: { role: 'page', children: [] } };
    let selection = compression === 'maximum' || !projected
      ? unavailableTarget(source, compression === 'maximum' ? 'semantic-compression-unavailable' : 'projection-unavailable', partial)
      : projectTargetRead(source, targetRead, partial);
    output = render(selection.tree); target = selection.info;
    const boundedBytes = new TextEncoder().encode(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify({ target, context: output.serialized.content }) }] })).length + 2048 + responseReserveBytes;
    if (boundedBytes > TARGET_MAX_BYTES) {
      selection = unavailableTarget(source, 'target-response-limit', partial);
      output = render(selection.tree); target = selection.info;
      // Candidate details and all action refs are absent on an unavailable result.
    }
  }
  if (scope?.kind === 'full') { delete scope.parentTag; delete scope.parentSummaryOnly; delete scope.relatedRegionRemoved; }
  return { output, projected, scope, target };
}
