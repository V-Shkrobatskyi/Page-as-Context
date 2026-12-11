// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isRecord } from '../../helper/src/security.mjs';

export function syntheticSharedTab() {
  return { connectionId: 'synthetic_connection_001', tabRef: 'synthetic_tab_000001', windowRef: 'synthetic_window_001',
    mode: 'read-only', activeInWindow: true, lastFocusedTab: true };
}

/**
 * Installed-copy harness. Both endpoints are synthetic; no user browser is touched.
 * @param {object} options
 * @param {(tool: string, args: Record<string, unknown>) => Promise<unknown>} options.call
 * @param {Pick<import('../../helper/src/security.mjs').NativeConfiguration, 'socket' | 'hostSecret'>} options.config
 * @param {string} options.browser
 * @param {string} options.extensionId
 * @param {Pick<ReturnType<typeof import('../../helper/src/profile-store.mjs').profileStore>, 'read'>} options.profiles
 * @param {typeof import('../../helper/src/broker.mjs').connectSocket} options.connectSocket
 * @param {typeof import('../../helper/src/framing.mjs').readFrames} options.readFrames
 * @param {typeof import('../../helper/src/framing.mjs').writeFrame} options.writeFrame
 * @param {typeof import('../../helper/src/framing.mjs').resultChunks} options.resultChunks
 * @param {number} options.protocol
 */
export async function checkMultiProfile({ call, config, browser, extensionId, profiles, connectSocket, readFrames, writeFrame, resultChunks, protocol }) {
  const previous = await profiles.read(), instanceId = randomUUID();
  const [original] = previous.credentials;
  assert.ok(original, 'Expected an existing profile before pairing a second one.');
  /**
   * @param {string} tool
   * @param {Record<string, unknown>} args
   */
  const callTool = async (tool, args) => {
    const result = await call(tool, args);
    assert.ok(isRecord(result), `Expected an object from ${tool}.`);
    return result;
  };
  const list = async () => {
    const { tabs } = await callTool('list_shared_tabs', {});
    assert.ok(Array.isArray(tabs), 'Expected a shared tab list.');
    return tabs.map((/** @type {unknown} */ tab) => {
      assert.ok(isRecord(tab) && typeof tab.instanceId === 'string' && typeof tab.connectionId === 'string',
        'Expected each shared tab to identify its profile and connection.');
      return { ...tab, instanceId: tab.instanceId, connectionId: tab.connectionId };
    });
  };
  /** @param {string} connectionId */
  const read = connectionId => callTool('read_page_context', { connectionId });
  const [originalTab] = await list();
  assert.ok(originalTab, 'Expected a shared tab from the original profile.');
  assert.equal(originalTab.instanceId, original.instanceId);
  const originalContext = (await read(originalTab.connectionId)).context;
  assert.ok(originalContext);
  const plan = await callTool('prepare_browser_setup', { instanceId, extensionId });
  const { requestId, reason } = plan;
  assert.ok(typeof requestId === 'string' && typeof reason === 'string');
  assert.match(reason, /alongside the existing profiles/u);
  await callTool('confirm_browser_setup', { requestId, confirmed: true });
  assert.deepEqual(await profiles.read(), previous);
  const native = await connectSocket(config.socket);
  let approved = false;
  const { promise: connected, resolve: ready, reject } = Promise.withResolvers();
  native.once('close', () => reject(new Error('Second-profile test endpoint disconnected before registration.')));
  const stop = readFrames(native, (/** @type {unknown} */ message) => {
    assert.ok(isRecord(message));
    if (message.type === 'ready') return ready(undefined);
    if (message.type !== 'request') return;
    const { id, request } = message;
    assert.ok(typeof id === 'string' && isRecord(request));
    const { tool, arguments: args } = request;
    const result = tool === 'pair' ? approved ? { status: 'approved' } : { status: 'pending', code: 'B2C3D4E5' }
      : approved && tool === 'list_shared_tabs' ? { tabs: [syntheticSharedTab()] }
      : approved && tool === 'read_page_context' && isRecord(args) && args.connectionId === syntheticSharedTab().connectionId
        ? { context: 'Synthetic second profile' }
        : { tools: ['read_page_context'] };
    for (const chunk of resultChunks(id, result)) writeFrame(native, chunk);
  }, error => { reject(error); native.destroy(); });
  try {
    writeFrame(native, { type: 'hello', role: 'native', protocol, instanceId, browser, caller: browser === 'chrome' ? `chrome-extension://${extensionId}/` : extensionId, secret: config.hostSecret });
    await connected;
    /** @param {'pending' | 'approved'} status */
    const wait = async status => {
      for (let attempt = 0; attempt < 100; attempt++) {
        const job = await callTool('get_pairing_status', { requestId });
        if (job.status === status) return job;
        if (job.status === 'failed') throw new Error(`Second-profile pairing failed: ${job.error}`);
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw new Error(`Second-profile pairing did not reach ${status}`);
    };
    assert.equal((await wait('pending')).code, 'B2C3D4E5');
    assert.deepEqual(await profiles.read(), previous);
    assert.deepEqual(await list(), [originalTab]);
    approved = true; await wait('approved');
    const selected = await profiles.read();
    const [retained, added] = selected.credentials;
    assert.deepEqual(retained, original);
    assert.ok(added);
    assert.equal(added.instanceId, instanceId);
    assert.notEqual(added.secret, original.secret);
    const tabs = await list();
    const [retainedTab, addedTab] = tabs;
    assert.ok(retainedTab && addedTab);
    assert.deepEqual(tabs.map(tab => tab.instanceId), [original.instanceId, instanceId]);
    assert.deepEqual(retainedTab, originalTab);
    assert.notEqual(retainedTab.connectionId, addedTab.connectionId);
    assert.equal((await callTool('resolve_shared_tab', { selector: 'last-focused' })).error, 'ambiguous-tab');
    assert.equal((await read(originalTab.connectionId)).context, originalContext);
    assert.equal((await read(addedTab.connectionId)).context, 'Synthetic second profile');
    const cancelled = await callTool('prepare_browser_setup', { instanceId: randomUUID(), extensionId });
    assert.ok(typeof cancelled.requestId === 'string');
    await callTool('confirm_browser_setup', { requestId: cancelled.requestId, confirmed: true });
    assert.deepEqual(await callTool('cancel_browser_setup', { requestId: cancelled.requestId }), { requestId: cancelled.requestId, status: 'cancelled' });
    assert.deepEqual(await profiles.read(), selected);
  } finally { stop(); native.destroy(); }
}
