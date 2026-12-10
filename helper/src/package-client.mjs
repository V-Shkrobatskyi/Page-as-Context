// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import { WRITE_TOOL_ACTIONS } from './catalog.mjs';
import { configuration, defaultDirectory, idValid } from './security.mjs';
import { managedClient } from './managed-client.mjs';
import { profileStore } from './profile-store.mjs';

// The prefix binds a browser-issued reference to its credential and survives MCP restarts.
const PREFIX_LENGTH = 22;
const profilePrefix = credential => createHmac('sha256', credential.secret)
  .update(`${credential.browser}:${credential.instanceId}:${credential.credentialId}`).digest('base64url').slice(0, PREFIX_LENGTH);
const scoped = (prefix, id) => `${prefix}_${id}`;
const tabNotShared = { error: 'tab-not-shared', instructions: 'Choose Read or Write in the extension popup on the requested tab, then run list_shared_tabs.' };

export const BROWSER_PROFILE_INSTRUCTIONS = 'Multiple paired profiles of the selected browser can be used together. Discovery includes the profile instance ID with each tab. When tab selection is ambiguous, use the user’s intended profile and tab or ask them to choose. Use the current connection ID for that tab.';

function scopeTabs(route, tabs) {
  return tabs.map(tab => ({
    ...tab,
    instanceId: route.instanceId,
    tabRef: scoped(route.prefix, tab.tabRef),
    windowRef: scoped(route.prefix, tab.windowRef),
    connectionId: scoped(route.prefix, tab.connectionId),
  }));
}

async function discover(routes, request) {
  const results = await Promise.allSettled(routes.map(async route => {
    const result = await route.client.request(request);
    const key = request.tool === 'list-tools' ? 'tools' : 'tabs';
    if (!Array.isArray(result?.[key])) throw new Error('not-connected');
    return key === 'tools' ? result.tools : scopeTabs(route, result.tabs);
  }));
  const available = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
  if (!available.length) throw new Error('not-connected');
  const unavailableProfiles = routes.filter((_, index) => results[index].status === 'rejected').map(route => route.instanceId);
  return { values: available.flat(), unavailableProfiles };
}

/** Refresh the configured routes before every request. A targeted request has exactly one destination. */
export function packageClient(browser, directory = defaultDirectory(), profileDirectory = join(directory, 'chatgpt/profiles'), dependencies = {}) {
  const profiles = profileStore(browser, profileDirectory);
  const createClient = dependencies.managedClient ?? managedClient;
  const getConfiguration = dependencies.configuration ?? configuration;
  let revision, closed = false, refreshing = Promise.resolve();
  const routes = new Map();
  const listeners = new Set();
  const notify = () => { for (const listener of listeners) listener(); };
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
  const destination = value => {
    if (!idValid(value) || value[PREFIX_LENGTH] !== '_') return {};
    const id = value.slice(PREFIX_LENGTH + 1);
    if (!idValid(id)) return {};
    return { route: routes.get(value.slice(0, PREFIX_LENGTH)), id };
  };
  return {
    onToolsChanged(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    refresh,
    async request(request) {
      await refresh();
      if (closed || !routes.size) throw new Error('not-connected');
      const { tool, arguments: args = {} } = request;
      if (tool === 'list-tools') {
        const { values } = await discover([...routes.values()], request);
        return { tools: [...new Set(values)] };
      }
      if (tool === 'resolve_shared_tab' && args.tabRef) {
        const { route, id } = destination(args.tabRef);
        if (!route) return tabNotShared;
        const result = await route.client.request({ tool, arguments: { tabRef: id } });
        return Array.isArray(result?.tabs) ? { ...result, tabs: scopeTabs(route, result.tabs) } : result;
      }
      if (tool === 'list_shared_tabs' || tool === 'resolve_shared_tab') {
        const { values, unavailableProfiles } = await discover([...routes.values()], { tool: 'list_shared_tabs', arguments: {} });
        const availability = unavailableProfiles.length ? { partial: true, unavailableProfiles } : {};
        if (tool === 'list_shared_tabs') return { tabs: values, ...availability };
        const tabs = args.selector === 'last-focused' ? values.filter(tab => tab.lastFocusedTab)
          : args.selector === 'active-per-window' ? values.filter(tab => tab.activeInWindow) : values;
        if (!tabs.length) return { ...tabNotShared, ...availability };
        if (args.selector !== 'active-per-window' && tabs.length > 1) return { error: 'ambiguous-tab', tabs, ...availability };
        return { tabs, ...availability };
      }
      const { route, id } = destination(args.connectionId);
      if (!route) return {
        error: 'not-connected', instructions: 'Run list_shared_tabs to obtain a current connection ID.',
        ...(Object.hasOwn(WRITE_TOOL_ACTIONS, tool) ? { operationId: args.operationId, status: 'rejected' } : {}),
      };
      const result = await route.client.request({ tool, arguments: { ...args, connectionId: id } });
      return result?.connectionId === id ? { ...result, connectionId: args.connectionId } : result;
    },
    close() { closed = true; listeners.clear(); for (const route of routes.values()) remove(route); },
  };
}
