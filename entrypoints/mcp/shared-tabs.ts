// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import type { McpSettingsStatus } from '@/src/mcp/settings-status';

type SharedTabsStatus = Pick<McpSettingsStatus, 'sharedTabs' | 'locked' | 'sessionApprovalAllowed' | 'paused' | 'transport'>;

interface SharedTabActions {
  run(task: () => Promise<void>): Promise<void>;
  setSkipPrompts(tabRef: string, connectionId: string, skip: boolean): Promise<void>;
  unshare(tabRef: string): Promise<void>;
}

export function updateSharedTabCountdowns(table: HTMLElement) {
  for (const cell of table.querySelectorAll<HTMLTableCellElement>('[data-expires]')) {
    const remaining = Math.max(0, Number(cell.dataset.expires) - Date.now());
    const text = remaining < 60000 ? `${Math.ceil(remaining / 1000)} sec` : `${Math.ceil(remaining / 60000)} min`;
    if (cell.textContent !== text) { cell.textContent = text; cell.setAttribute('aria-label', `Auto-disconnect in ${text}`); }
  }
}

export function renderSharedTabs(table: HTMLElement, result: SharedTabsStatus, actions: SharedTabActions) {
  table.replaceChildren(...(result.sharedTabs ?? []).map(tab => {
    const row = document.createElement('tr'), title = document.createElement('td'), mode = document.createElement('td'), remaining = document.createElement('td'), action = document.createElement('td');
    title.textContent = tab.title; mode.textContent = tab.mode === 'write' ? 'Write' : 'Read';
    const approvals = document.createElement('td'); approvals.className = 'shared-tab-approvals';
    for (const connection of tab.connections ?? []) {
      const label = document.createElement('label'), checkbox = document.createElement('input'), name = document.createElement('span');
      label.className = 'shared-client-approval'; checkbox.type = 'checkbox'; checkbox.checked = connection.skipPrompts;
      checkbox.disabled = result.locked || !result.sessionApprovalAllowed || !connection.write || result.paused || result.transport !== 'ready';
      name.textContent = connection.name;
      checkbox.setAttribute('aria-label', `Skip prompts for ${connection.name} in ${tab.title}`);
      checkbox.addEventListener('change', () => {
        checkbox.disabled = true;
        void actions.run(async () => {
          try { await actions.setSkipPrompts(tab.tabRef, connection.connectionId, checkbox.checked); }
          catch (error) { checkbox.checked = connection.skipPrompts; throw error; }
        });
      });
      label.append(checkbox, name); approvals.append(label);
    }
    if (!approvals.childElementCount) approvals.textContent = '—';
    remaining.className = 'shared-tab-remaining';
    if (tab.expires === null) { remaining.textContent = 'Unlimited'; remaining.setAttribute('aria-label', 'Auto-disconnect: Unlimited'); }
    else { remaining.dataset.expires = String(tab.expires); remaining.title = `Expires ${new Date(tab.expires).toLocaleString()}`; }
    const off = document.createElement('button'); off.type = 'button'; off.textContent = 'Off';
    off.addEventListener('click', () => void actions.run(() => actions.unshare(tab.tabRef)));
    action.append(off);
    row.append(title, mode, approvals, remaining, action); return row;
  }));
}
