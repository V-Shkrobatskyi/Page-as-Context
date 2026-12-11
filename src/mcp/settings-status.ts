// Copyright (c) 2026 Vitalii Shkrobatskyi
// SPDX-License-Identifier: GPL-3.0-only
import { redactionMode } from '../policy/model';
import { readInstallation } from './hfs-state';
import { MCP_ACTIONS } from './policy';
import { clientKind, UNLIMITED_EXPIRY, type Client, type Grant, type Share, type Source, type PairingRequest } from './session-state';
import type { resolveMcpSettings } from './settings';
import { getMcpTab } from './tab';

interface SettingsStatusSource {
  effective: Awaited<ReturnType<typeof resolveMcpSettings>>;
  source?: Readonly<Source>;
  grants: ReadonlyMap<string, Readonly<Grant>>;
  shares: ReadonlyMap<number, Readonly<Share>>;
  pairing: ReadonlyMap<string, Readonly<PairingRequest>>;
  clients(): Promise<Client[]>;
  identity(): Promise<string>;
  transportStatus(): {
    transport: string;
    paused: boolean;
    transports: { native: string; hfs: string };
    hfsLeaseRetryAt: number | null;
  };
}

/** Projects session state into the response for the extension-owned settings page. */
export async function readMcpSettingsStatus({
  effective, source, grants, shares, pairing, clients, identity, transportStatus,
}: SettingsStatusSource) {
  const selected = source && source.expires > Date.now() ? await getMcpTab(source.tabId).catch(() => undefined) : undefined;
  const selectedTitle = selected && selected.url === source?.url && !selected.incognito && !selected.discarded ? selected.title?.slice(0, 300) || 'Untitled tab' : undefined;
  const connections = await Promise.all([...grants.values()].map(async grant => {
    const tab = await getMcpTab(grant.tabId).catch(() => undefined);
    return { id: grant.id, clientId: grant.clientId, expires: grant.expires, mode: grant.write ? 'read-write' as const : 'read-only' as const,
      ...(tab && !tab.incognito && !tab.discarded ? { tabTitle: tab.title?.slice(0, 300) || 'Untitled tab' } : {}) };
  }));
  const sharedClients = await clients();
  const sharedTabs = await Promise.all([...shares.values()].map(async share => {
    const tab = await getMcpTab(share.tabId).catch(() => undefined);
    return { tabRef: share.ref, mode: share.write ? 'write' as const : 'read' as const, expires: share.expires === UNLIMITED_EXPIRY ? null : share.expires, title: effective.data.includeTitle ? tab?.title?.slice(0, 300) || 'Untitled tab' : 'Shared tab',
      connections: [...grants.values()].filter(grant => grant.tabId === share.tabId && grant.expires > Date.now() && grant.revision === effective.revision).map(grant => ({
        connectionId: grant.id, name: sharedClients.find(client => client.id === grant.clientId)?.name ?? 'AI client', write: grant.write,
        skipPrompts: grant.sessionApproval && effective.sessionApprovalAllowed,
      })) };
  }));
  const instanceId = await identity();
  const state = transportStatus();
  return {
    ok: true as const, sharedTabs, instanceId, browser: import.meta.env.BROWSER, ...state,
    httpClipboardAllowed: effective.snapshot.policy.ClipboardExportAllowed !== false,
    httpClients: (await readInstallation())?.clients.map(({ id, name }) => ({ id, name, approved: sharedClients.some(client => client.id === id && clientKind(client) === 'hfs') })) ?? [],
    settings: effective.settings, preferences: effective.preferences, revision: effective.revision,
    sessionApprovalAllowed: effective.sessionApprovalAllowed, allowedModes: effective.snapshot.policy.McpAllowedModes ?? ['read-only', 'read-write'],
    locked: effective.snapshot.policy.McpSettingsLocked === true || effective.snapshot.policy.UserPreferencesSaveAllowed === false,
    locks: { format: effective.snapshot.policy.ForcedExportFormat !== undefined, compression: effective.snapshot.policy.ForcedCompression !== undefined,
    redaction: redactionMode(effective.snapshot.policy) !== 'user-controlled' },
    allowedFormats: effective.snapshot.policy.AllowedExportFormats ?? ['semantic-text', 'markdown'],
    allowedCompression: effective.snapshot.policy.AllowedCompressionLevels ?? ['without', 'detailed', 'compact', 'maximum'],
    requiredBuiltinFilters: effective.snapshot.policy.RequiredBuiltinFilters ?? [], managedRuleCount: effective.snapshot.policy.ManagedRedactionRules?.length ?? 0,
    testAllowed: effective.snapshot.policy.McpTestAllowed !== false && effective.snapshot.policy.PreviewAllowed !== false,
    copyAllowed: effective.snapshot.policy.ClipboardExportAllowed !== false, saveAllowed: effective.snapshot.policy.FileExportAllowed !== false,
    clients: (await clients()).map(client => ({ id: client.id, ...(client.addedAt !== undefined ? { addedAt: client.addedAt } : {}), transport: clientKind(client), actions: client.actions ?? [...MCP_ACTIONS], shared: client.shared === true, ...(client.name ? { name: client.name } : {}) })),
    pending: [...pairing.values()].filter(value => value.expires > Date.now()).map(value => ({ id: value.id, code: value.code, ...(value.name ? { name: value.name } : {}) })),
    selectedTab: selectedTitle ? { title: selectedTitle } : null, connections,
  };
}

export type McpSettingsStatus = Awaited<ReturnType<typeof readMcpSettingsStatus>>;
