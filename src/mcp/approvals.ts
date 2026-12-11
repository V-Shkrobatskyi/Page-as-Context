// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import { browser } from 'wxt/browser';
import type { Grant } from './session-state';

export type ApprovalDecision = 'allowed' | 'approval-denied' | 'approval-timeout' | 'approval-unavailable';

interface PendingApproval {
  grant: Grant;
  action: string;
  target: string;
  expires: number;
  tabId?: number;
  answer(allow: boolean, reason?: Exclude<ApprovalDecision, 'allowed'>): void;
}

const approvalUrl = (id: string) => browser.runtime.getURL('/mcp-approval.html') + '#' + id;

/** Owns pending prompts, their browser tabs, and cancellation. The controller still authorizes answers. */
export function createMcpApprovals() {
  const pending = new Map<string, PendingApproval>();

  const request = (grant: Grant, action: string, target: string, signal: AbortSignal, windowId?: number): Promise<ApprovalDecision> => new Promise(resolve => {
    const id = crypto.randomUUID();
    const answer = (allow: boolean, reason: Exclude<ApprovalDecision, 'allowed'> = 'approval-denied') => {
      const approval = pending.get(id);
      if (!approval) return;
      pending.delete(id); clearTimeout(timer); signal.removeEventListener('abort', abort);
      if (approval.tabId !== undefined) void browser.tabs.remove(approval.tabId).catch(() => {});
      resolve(allow ? 'allowed' : reason);
    };
    const abort = () => answer(false), timer = setTimeout(() => answer(false, 'approval-timeout'), 45000);
    const approval: PendingApproval = { grant, action, target, expires: Date.now() + 45000, answer };
    pending.set(id, approval); signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) { answer(false); return; }
    void browser.tabs.create({ url: approvalUrl(id), active: true, ...(windowId === undefined ? {} : { windowId }) }).then(tab => {
      if (!pending.has(id)) { if (tab.id !== undefined) void browser.tabs.remove(tab.id).catch(() => {}); return; }
      approval.tabId = tab.id;
      if (tab.windowId !== undefined) void browser.windows?.update(tab.windowId, { focused: true }).catch(() => {});
    }, () => answer(false, 'approval-unavailable'));
  });

  return {
    request,
    get: (id: string) => pending.get(id),
    cancelWhere(matches: (approval: PendingApproval) => boolean) {
      for (const approval of [...pending.values()]) if (matches(approval)) approval.answer(false);
    },
    cancelForNavigation(tabId: number, url: string) {
      for (const [id, approval] of pending) {
        if (approval.tabId === tabId && url !== approvalUrl(id)) approval.answer(false);
      }
    },
  };
}
