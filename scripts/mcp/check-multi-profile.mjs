// Copyright (c) 2026 Vitalii Shkrobatskyi; SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export function syntheticSharedTab() {
  return { connectionId: 'synthetic_connection_001', tabRef: 'synthetic_tab_000001', windowRef: 'synthetic_window_001',
    mode: 'read-only', activeInWindow: true, lastFocusedTab: true };
}

/** Installed-copy harness. Both endpoints are synthetic; no user browser is touched. */
export async function checkMultiProfile({ call, config, browser, extensionId, profiles, connectSocket, readFrames, writeFrame, resultChunks, protocol }) {
  const previous = await profiles.read(), instanceId = randomUUID();
  const [original] = previous.credentials;
  const list = () => call('list_shared_tabs', {});
  const read = connectionId => call('read_page_context', { connectionId });
  const [originalTab] = (await list()).tabs;
  assert.equal(originalTab.instanceId, original.instanceId);
  const originalContext = (await read(originalTab.connectionId)).context;
  assert.ok(originalContext);
  const plan = await call('prepare_browser_setup', { instanceId, extensionId });
  assert.match(plan.reason, /alongside the existing profiles/u);
  await call('confirm_browser_setup', { requestId: plan.requestId, confirmed: true });
  assert.deepEqual(await profiles.read(), previous);
  const native = await connectSocket(config.socket);
  let approved = false, ready;
  const connected = new Promise(resolve => { ready = resolve; });
  const stop = readFrames(native, message => {
    if (message.type === 'ready') return ready();
    if (message.type !== 'request') return;
    const { tool, arguments: args } = message.request;
    const result = tool === 'pair' ? approved ? { status: 'approved' } : { status: 'pending', code: 'B2C3D4E5' }
      : approved && tool === 'list_shared_tabs' ? { tabs: [syntheticSharedTab()] }
      : approved && tool === 'read_page_context' && args?.connectionId === syntheticSharedTab().connectionId
        ? { context: 'Synthetic second profile' }
        : { tools: ['read_page_context'] };
    for (const chunk of resultChunks(message.id, result)) writeFrame(native, chunk);
  }, () => native.destroy());
  try {
    writeFrame(native, { type: 'hello', role: 'native', protocol, instanceId, browser, caller: browser === 'chrome' ? `chrome-extension://${extensionId}/` : extensionId, secret: config.hostSecret });
    await connected;
    const wait = async status => {
      for (let attempt = 0; attempt < 100; attempt++) {
        const job = await call('get_pairing_status', { requestId: plan.requestId });
        if (job.status === status) return job;
        if (job.status === 'failed') throw new Error(`Second-profile pairing failed: ${job.error}`);
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      throw new Error(`Second-profile pairing did not reach ${status}`);
    };
    assert.equal((await wait('pending')).code, 'B2C3D4E5');
    assert.deepEqual(await profiles.read(), previous);
    assert.deepEqual((await list()).tabs, [originalTab]);
    approved = true; await wait('approved');
    const selected = await profiles.read();
    const [retained, added] = selected.credentials;
    assert.deepEqual(retained, original);
    assert.equal(added.instanceId, instanceId);
    assert.notEqual(added.secret, original.secret);
    const { tabs } = await list();
    assert.deepEqual(tabs.map(tab => tab.instanceId), [original.instanceId, instanceId]);
    assert.deepEqual(tabs[0], originalTab);
    assert.notEqual(tabs[0].connectionId, tabs[1].connectionId);
    assert.equal((await call('resolve_shared_tab', { selector: 'last-focused' })).error, 'ambiguous-tab');
    assert.equal((await read(originalTab.connectionId)).context, originalContext);
    assert.equal((await read(tabs[1].connectionId)).context, 'Synthetic second profile');
    const cancelled = await call('prepare_browser_setup', { instanceId: randomUUID(), extensionId });
    await call('confirm_browser_setup', { requestId: cancelled.requestId, confirmed: true });
    assert.deepEqual(await call('cancel_browser_setup', { requestId: cancelled.requestId }), { requestId: cancelled.requestId, status: 'cancelled' });
    assert.deepEqual(await profiles.read(), selected);
  } finally { stop(); native.destroy(); }
}
