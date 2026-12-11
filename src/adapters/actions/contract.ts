// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import type { SemanticTree } from '../../core/model';
export type ActionCommand = { action: 'click' | 'fill' | 'select-option' | 'set-checked'; snapshotId: string; elementRef: string; text?: string; responseMode?: 'full' | 'scoped'; checked?: boolean; optionRef?: string };
export type ActionOutcome = { status: 'applied' | 'rejected' | 'outcome-unknown'; error?: string; parentTag?: string };
export interface ActionLease { owner: string; snapshotId: string; expires: number }
export interface IssuedTarget { ref: string; role: string; name?: string; placeholder?: string; captureIdentity?: string }
export interface ActionSnapshot {
  snapshotId: string;
  owner: string;
  tabId: number;
  expires: number;
  targets: Map<string, IssuedTarget>;
  scopeTree?: SemanticTree;
  /** Remove adapter addresses omitted by the sanitized response before retention. */
  retainOnly?: (refs: string[]) => Promise<void>;
  run: (command: ActionCommand, signal: AbortSignal, authorize: () => Promise<void>) => Promise<ActionOutcome>;
  dispose: () => void;
}

export const ACTION_ROLES = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio', 'switch', 'option']);

export function actionLeaseDelay(lease: ActionLease): number {
  return Math.max(1, Math.min(lease.expires - Date.now(), 480 * 60000));
}

export function hasCurrentActionTargets(lease: ActionLease, targets: ActionSnapshot['targets'], command: ActionCommand): boolean {
  if (lease.expires <= Date.now() || command.snapshotId !== lease.snapshotId || !targets.has(command.elementRef)) return false;
  return !command.optionRef || targets.has(command.optionRef);
}
