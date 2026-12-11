// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import type { ActionOutcome, ActionSnapshot, IssuedTarget } from '../adapters/actions/contract';
import type { SemanticTree } from '../core/model';
import { technicalEvent } from '../diagnostics/client';
import type { ApprovalDecision } from './approvals';
import { executeBatch } from './batch';
import { readMcpContext } from './capture';
import { waitForFillObservation, type FillScopeRequest } from './fill-scoped';
import type { actionArguments, BatchCommand, OperationLedger, Receipt } from './operations';
import type { Grant } from './session-state';

interface WriteSession {
  grant: Grant;
  signal: AbortSignal;
  sessionApprovalAllowed: boolean;
  ledger: OperationLedger;
  busyTabs: Set<number>;
  snapshots: ReadonlyMap<string, ActionSnapshot>;
  authorize(): void;
  validate(): Promise<void>;
  approve(action: string, target: IssuedTarget): Promise<ApprovalDecision>;
  capture(fillScope?: FillScopeRequest, collectScopeTree?: boolean): Promise<Awaited<ReturnType<typeof readMcpContext>> & { connectionId: string }>;
  disposeSnapshot(): void;
  invalidateTabSnapshots(): void;
  refreshActivity(): void;
}

export function runBatchWrite(batch: BatchCommand, {
  grant, signal, sessionApprovalAllowed, ledger, busyTabs, snapshots, validate, approve, capture, invalidateTabSnapshots, refreshActivity,
}: WriteSession) {
  return ledger.execute(grant.id, batch, async () => {
    const reject = (error: string): Receipt => ({ operationId: batch.operationId, status: 'rejected', error,
      actions: batch.actions.map((_, index) => ({ index, status: 'not-started' })) });
    if (grant.busy || busyTabs.has(grant.tabId)) return reject('connection-busy');
    const initial = snapshots.get(grant.id);
    if (!initial || initial.snapshotId !== batch.snapshotId) return reject('stale-snapshot');
    grant.busy = true; busyTabs.add(grant.tabId);
    try {
      return await executeBatch(batch, initial, { signal, validate,
        async approve(item, target) {
          if (grant.sessionApproval && sessionApprovalAllowed) return 'allowed';
          return approve(item.action, target);
        },
        async capture() {
          const payload = await capture(undefined, true), snapshot = snapshots.get(grant.id)!;
          const tree = snapshot.scopeTree; snapshot.scopeTree = undefined;
          return { payload, snapshot, tree };
        },
        invalidate: invalidateTabSnapshots,
        applied() { refreshActivity(); technicalEvent({ code: 'mcp-write', result: 'success', reason: 'none' }); },
      });
    } finally { grant.busy = false; busyTabs.delete(grant.tabId); }
  });
}

export function runSingleWrite(action: ReturnType<typeof actionArguments>, {
  grant, signal, sessionApprovalAllowed, ledger, busyTabs, snapshots, authorize, validate, approve, capture,
  disposeSnapshot, invalidateTabSnapshots, refreshActivity,
}: WriteSession) {
  return ledger.execute(grant.id, action, async () => {
    const receipt = (outcome: ActionOutcome) => ({ operationId: action.operationId, status: outcome.status, ...(outcome.error ? { error: outcome.error } : {}) });
    if (grant.busy || busyTabs.has(grant.tabId)) return receipt({ status: 'rejected', error: 'connection-busy' });
    grant.busy = true; busyTabs.add(grant.tabId);
    const snapshot = snapshots.get(grant.id);
    let actionStarted = false, actionOutcome: ActionOutcome | undefined;
    try {
      if (!snapshot || snapshot.snapshotId !== action.snapshotId || snapshot.expires <= Date.now() || !snapshot.targets.has(action.elementRef)) return receipt({ status: 'rejected', error: 'stale-snapshot' });
      await validate();
      if (!grant.sessionApproval || !sessionApprovalAllowed) {
        const target = snapshot.targets.get(action.elementRef)!;
        const approval = await approve(action.action, target);
        if (approval !== 'allowed') return receipt({ status: 'rejected', error: approval });
      }
      await validate();
      let before: SemanticTree | undefined, baselineRef = action.elementRef;
      if (action.action === 'fill' && action.responseMode === 'scoped') {
        // Collect an operation-local baseline. Long-lived action snapshots keep
        // only node identities/refs, never a retained copy of form contents.
        let temporary: ActionSnapshot | undefined;
        try {
          await readMcpContext(grant.tabId, authorize, false, signal, undefined, {
            owner: 'fill-scope-' + crypto.randomUUID(), write: true, expires: grant.expires, collectScopeTree: true,
            retain: value => { temporary = value; },
          });
          const identity = snapshot.targets.get(action.elementRef)?.captureIdentity;
          const target = identity && [...(temporary?.targets.values() ?? [])].find(value => value.captureIdentity === identity);
          if (target) { before = temporary?.scopeTree; baselineRef = target.ref; }
        } catch { await validate(); }
        finally { if (temporary) { temporary.scopeTree = undefined; temporary.dispose(); } }
        await validate();
      }
      actionStarted = true;
      const outcome = actionOutcome = await snapshot.run(action, signal, validate);
      invalidateTabSnapshots();
      technicalEvent({ code: 'mcp-write', result: outcome.status === 'applied' ? 'success' : 'error', reason: outcome.status === 'applied' ? 'none' : 'failed' });
      if (outcome.status !== 'applied') return receipt(outcome);
      refreshActivity();
      try {
        const scoped = action.action === 'fill' && action.responseMode === 'scoped';
        if (scoped || action.action === 'click') { await waitForFillObservation(signal); await validate(); }
        const result = await capture(scoped ? { before, elementRef: baselineRef, parentTag: outcome.parentTag } : undefined);
        return { ...receipt(outcome), snapshotId: result.snapshotId, snapshot: result };
      }
      catch { return { ...receipt(outcome), snapshotUnavailable: 'post-action-capture-unavailable' }; }
    } catch {
      if (actionOutcome?.status === 'applied') return { ...receipt(actionOutcome), snapshotUnavailable: 'post-action-capture-unavailable' };
      if (actionOutcome) return receipt(actionOutcome);
      return receipt(actionStarted ? { status: 'outcome-unknown', error: 'outcome-unknown' }
        : { status: 'rejected', error: signal.aborted ? 'approval-denied' : 'policy-blocked' });
    }
    finally { if (snapshots.get(grant.id) === snapshot) disposeSnapshot(); grant.busy = false; busyTabs.delete(grant.tabId); }
  });
}
