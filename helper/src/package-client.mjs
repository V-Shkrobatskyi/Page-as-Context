// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import { isWriteTool } from './catalog.mjs';
import { configuration, defaultDirectory, idValid, isRecord } from './security.mjs';
import { managedClient } from './managed-client.mjs';
import { profileStore } from './profile-store.mjs';

/** @typedef {import('./client.mjs').Credential} Credential */
/** @typedef {import('./client.mjs').BridgeRequest} BridgeRequest */
/**
 * @typedef {object} ProfileClient
 * @property {(request: BridgeRequest) => Promise<unknown>} request
 * @property {(listener: () => void) => () => void} onToolsChanged
 * @property {() => void} close
 */
/** @typedef {{ prefix: string, instanceId: string, client: ProfileClient, unwatch: () => void }} ProfileRoute */
/**
 * @typedef {Record<string, unknown> & { tabRef: string, windowRef: string, connectionId: string, activeInWindow?: unknown, lastFocusedTab?: unknown }} SharedTab
 */
/**
 * @typedef {object} ClientDependencies
 * @property {typeof configuration} [configuration]
 * @property {(config: import('./security.mjs').NativeConfiguration, credential: Credential) => ProfileClient} [managedClient]
 */

// The prefix binds a browser-issued reference to its credential and survives MCP restarts.
const PREFIX_LENGTH = 22;
/** @param {Credential} credential */
const profilePrefix = credential => createHmac('sha256', credential.secret)
  .update(`${credential.browser}:${credential.instanceId}:${credential.credentialId}`).digest('base64url').slice(0, PREFIX_LENGTH);
/**
 * @param {string} prefix
 * @param {string} id
 */
const scoped = (prefix, id) => `${prefix}_${id}`;
const tabNotShared = { error: 'tab-not-shared', instructions: 'Choose Read or Write in the extension popup on the requested tab, then run list_shared_tabs.' };

export const BROWSER_PROFILE_INSTRUCTIONS = 'Multiple paired profiles of the selected browser can be used together. Discovery includes the profile instance ID with each tab. When tab selection is ambiguous, use the user’s intended profile and tab or ask them to choose. Use the current connection ID for that tab.';

/**
 * @param {unknown} tab
 * @returns {tab is SharedTab}
 */
const isSharedTab = tab => isRecord(tab) && idValid(tab.tabRef) && idValid(tab.windowRef) && idValid(tab.connectionId);

/**
 * @param {ProfileRoute} route
 * @param {unknown[]} tabs
 */
function scopeTabs(route, tabs) {
  if (!tabs.every(isSharedTab)) throw new Error('not-connected');
  return tabs.map(tab => ({
    ...tab,
    instanceId: route.instanceId,
    tabRef: scoped(route.prefix, tab.tabRef),
    windowRef: scoped(route.prefix, tab.windowRef),
    connectionId: scoped(route.prefix, tab.connectionId),
  }));
}

/**
 * @template T
 * @param {ProfileRoute[]} routes
 * @param {BridgeRequest} request
 * @param {(route: ProfileRoute, result: unknown) => T[]} collect
 */
async function discover(routes, request, collect) {
  const results = await Promise.all(routes.map(async route => {
    try { return { values: collect(route, await route.client.request(request)) }; }
    catch { return { unavailable: route.instanceId }; }
  }));
  const available = results.flatMap(result => result.values ? [result.values] : []);
  if (!available.length) throw new Error('not-connected');
  return { values: available.flat(), unavailableProfiles: results.flatMap(result => result.unavailable ? [result.unavailable] : []) };
}

/**
 * Refresh the configured routes before every request. A targeted request has exactly one destination.
 * @param {string} browser
 * @param {string} [directory]
 * @param {string} [profileDirectory]
 * @param {ClientDependencies} [dependencies]
 */
export function packageClient(browser, directory = defaultDirectory(), profileDirectory = join(directory, 'chatgpt/profiles'), dependencies = {}) {
  const profiles = profileStore(browser, profileDirectory);
  const createClient = dependencies.managedClient ?? managedClient;
  const getConfiguration = dependencies.configuration ?? configuration;
  /** @type {string | null | undefined} */
  let revision;
  let closed = false, refreshing = Promise.resolve();
  /** @type {Map<string, ProfileRoute>} */
  const routes = new Map();
  /** @type {Set<() => void>} */
  const listeners = new Set();
  const notify = () => { for (const listener of listeners) listener(); };
  /** @param {ProfileRoute} route */
  const remove = route => { route.unwatch(); route.client.close(); routes.delete(route.prefix); };
  const refresh = () => {
    const next = refreshing.then(async () => {
      if (closed) throw new Error('not-connected');
      const { revision: nextRevision, credentials } = await profiles.read();
      if (closed) throw new Error('not-connected');
      if (revision === nextRevision) return;
      const desired = new Map(credentials.map(credential => [profilePrefix(credential), credential]));
      const additions = [...desired].filter(([prefix]) => !routes.has(prefix));
      if (additions.length) {
        const config = await getConfiguration(directory);
        if (closed) throw new Error('not-connected');
        for (const [prefix, credential] of additions) {
          const client = createClient(config, credential);
          routes.set(prefix, { prefix, instanceId: credential.instanceId, client, unwatch: client.onToolsChanged(notify) });
        }
      }
      for (const route of routes.values()) if (!desired.has(route.prefix)) remove(route);
      revision = nextRevision;
      notify();
    });
    refreshing = next.catch(() => {});
    return next;
  };
  /** @param {unknown} value */
  const destination = value => {
    if (!idValid(value) || value[PREFIX_LENGTH] !== '_') return undefined;
    const id = value.slice(PREFIX_LENGTH + 1);
    if (!idValid(id)) return undefined;
    const route = routes.get(value.slice(0, PREFIX_LENGTH));
    return route ? { route, id } : undefined;
  };
  return {
    /** @param {() => void} listener */
    onToolsChanged(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    refresh,
    /** @param {BridgeRequest} request */
    async request(request) {
      await refresh();
      if (closed || !routes.size) throw new Error('not-connected');
      const { tool, arguments: args = {} } = request;
      if (tool === 'list-tools') {
        const { values } = await discover([...routes.values()], request, (_route, result) => {
          if (!isRecord(result) || !Array.isArray(result.tools) || !result.tools.every(tool => typeof tool === 'string')) throw new Error('not-connected');
          return result.tools;
        });
        return { tools: [...new Set(values)] };
      }
      if (tool === 'resolve_shared_tab' && args.tabRef) {
        const target = destination(args.tabRef);
        if (!target) return tabNotShared;
        const { route, id } = target;
        const result = await route.client.request({ tool, arguments: { tabRef: id } });
        return isRecord(result) && Array.isArray(result.tabs) ? { ...result, tabs: scopeTabs(route, result.tabs) } : result;
      }
      if (tool === 'list_shared_tabs' || tool === 'resolve_shared_tab') {
        const { values, unavailableProfiles } = await discover([...routes.values()], { tool: 'list_shared_tabs', arguments: {} }, (route, result) => {
          if (!isRecord(result) || !Array.isArray(result.tabs)) throw new Error('not-connected');
          return scopeTabs(route, result.tabs);
        });
        const availability = unavailableProfiles.length ? { partial: true, unavailableProfiles } : {};
        if (tool === 'list_shared_tabs') return { tabs: values, ...availability };
        const tabs = args.selector === 'last-focused' ? values.filter(tab => tab.lastFocusedTab === true)
          : args.selector === 'active-per-window' ? values.filter(tab => tab.activeInWindow === true) : values;
        if (!tabs.length) return { ...tabNotShared, ...availability };
        if (args.selector !== 'active-per-window' && tabs.length > 1) return { error: 'ambiguous-tab', tabs, ...availability };
        return { tabs, ...availability };
      }
      const target = destination(args.connectionId);
      if (!target) return {
        error: 'not-connected', instructions: 'Run list_shared_tabs to obtain a current connection ID.',
        ...(isWriteTool(tool) ? { operationId: args.operationId, status: 'rejected' } : {}),
      };
      const { route, id } = target;
      const result = await route.client.request({ tool, arguments: { ...args, connectionId: id } });
      return isRecord(result) && result.connectionId === id ? { ...result, connectionId: args.connectionId } : result;
    },
    close() { closed = true; listeners.clear(); for (const route of routes.values()) remove(route); },
  };
}
