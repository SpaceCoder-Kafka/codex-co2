import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createDesktopAppBridge } from '../lib/desktop-app-bridge.mjs';
import { createDesktopAppConnection } from '../lib/desktop-app-connection.mjs';
import { attachDesktopApp } from '../lib/desktop-app-adapter.mjs';
import { createDesktopBridgeController, readBridgeDescriptor } from '../plugins/co2-desktop-bridge/server.mjs';

async function fixture(t, options = {}) {
  const runtimeDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'co2-passive-bridge-')));
  const bridge = createDesktopAppBridge({ runtimeDir });
  await bridge.ready;
  const state = { installation: 'ready', checks: 0, installs: 0, opens: 0, rotations: 0, reads: 0, failChecks: 0 };
  const rotate = bridge.reconnect;
  bridge.reconnect = () => { state.rotations++; return rotate(); };
  const plugin = createDesktopBridgeController({ runtimeDir, pollMs: 5, nativeRequest: async method => {
    assert.equal(method, 'tools/list', 'connection setup cannot read conversations or send input');
    state.reads++;
    if (state.reads <= state.failChecks) throw Object.assign(new Error('synthetic IPC unavailable'), { code: 'desktop_ipc_unavailable' });
    return { tools: [{ name: 'read_thread' }] };
  } });
  const launcher = {
    checkInstallation: async () => { state.checks++; if (state.error) throw state.error; return state.installation; },
    ensureInstalled: async () => { state.installs++; state.installation = 'ready'; },
    openBridge: async () => { state.opens++; assert.fail('connection must never navigate to an App'); },
  };
  const connection = createDesktopAppConnection({ bridge, launcher, recoveryWaitMs: 20, ...options });
  t.after(async () => { await connection.close(); await plugin.close(); await fs.rm(runtimeDir, { recursive: true, force: true }); });
  return { runtimeDir, bridge, plugin, connection, launcher, state };
}

test('healthy and concurrently checked bridges reuse the connection without any UI or credential rotation', async t => {
  const { connection, plugin, state } = await fixture(t);
  await plugin.start('synthetic-source');
  const first = connection.check();
  assert.equal(connection.check(), first);
  await first;
  assert.equal(connection.connected, true);
  let disconnects = 0; connection.on('disconnected', () => disconnects++);
  await connection.check();
  const click = connection.reconnect(); assert.equal(connection.reconnect(), click); await click;
  assert.deepEqual([state.opens, state.installs, state.rotations, disconnects], [0, 0, 0, 0]);
});

test('an explicit legacy refresh reopens the plugin, preserves reads, and publishes the negotiated capability', async t => {
  const { runtimeDir, bridge, connection, launcher, state } = await fixture(t);
  const descriptor = await readBridgeDescriptor(runtimeDir);
  const request = http.request({ hostname: '127.0.0.1', port: descriptor.port, method: 'POST', path: '/bridge/connect', headers: {
    Authorization: 'Bearer ' + descriptor.token, 'X-Co2-Generation': descriptor.generation, 'Content-Type': 'application/x-ndjson',
  } });
  request.on('error', () => {});
  t.after(() => request.destroy());
  request.write(JSON.stringify({ protocol: 1, type: 'hello', itemPaging: true, generation: descriptor.generation,
    sourceThreadId: 'previous-process' }) + '\n');
  await bridge.waitConnected({ timeoutMs: 1000 });
  await connection.check(); await connection.check();
  assert.equal(connection.getInfo().forkSupport, 'legacy');
  assert.equal(connection.connected, true);
  assert.equal(state.opens, 0);
  const changes = []; connection.on('state-changed', () => changes.push(connection.getInfo().forkSupport));
  launcher.openBridge = async () => { state.opens++; throw new Error('synthetic open failure'); };
  await assert.rejects(connection.reconnect(), /synthetic open failure/);
  assert.equal(connection.connected, true);
  assert.equal(bridge.sourceThreadId, 'previous-process');
  const plugin = createDesktopBridgeController({ runtimeDir, nativeRequest: async method => {
    assert.equal(method, 'tools/list');
    return { tools: [{ name: 'read_thread' }, { name: 'fork_thread', inputSchema: { properties: {
      threadId: { type: 'string' }, environment: { anyOf: [{ properties: { type: { const: 'same-directory' } } }] },
    } } }] };
  } });
  t.after(() => plugin.close());
  launcher.openBridge = async () => { state.opens++; await plugin.start('new-process'); };
  await Promise.all([connection.reconnect(), connection.reconnect()]);
  assert.equal(connection.supportsFork, true);
  assert.equal(connection.getInfo().forkSupport, 'native');
  assert.deepEqual(changes, ['native']);
  assert.equal(bridge.sourceThreadId, 'new-process');
  await connection.reconnect();
  assert.deepEqual([state.opens, state.rotations, state.installs], [2, 0, 0]);
  await connection.close();
  assert.equal(bridge.eventEmitter.listenerCount('capabilities-changed'), 0);
});

test('a passive timeout keeps its descriptor and accepts a late authenticated plugin without navigation', async t => {
  const { runtimeDir, bridge, connection, plugin, state } = await fixture(t);
  const before = await readBridgeDescriptor(runtimeDir);
  await connection.check();
  assert.equal(connection.getInfo().state, 'connect-required');
  assert.deepEqual(await readBridgeDescriptor(runtimeDir), before);
  const ready = once(connection, 'connected');
  await plugin.start('synthetic-source'); await ready;
  assert.equal(connection.getInfo().state, 'connected');
  assert.equal(bridge.sourceThreadId, 'synthetic-source');
  assert.deepEqual([state.opens, state.installs, state.rotations], [0, 0, 0]);
  await connection.close();
  await assert.rejects(readBridgeDescriptor(runtimeDir), { code: 'ENOENT' });
});

test('temporary Desktop IPC failures recover with fresh generations and no manager action', { timeout: 3000 }, async t => {
  const { connection, plugin, state } = await fixture(t, { recoveryWaitMs: 60, retryDelaysMs: [10, 20, 30] });
  state.failChecks = 2;
  await assert.rejects(plugin.start('synthetic-source'), { code: 'desktop_ipc_unavailable' });
  const states = [];
  connection.on('state-changed', () => states.push(connection.getInfo().state));
  const ready = once(connection, 'connected');
  await connection.check();
  await ready;
  assert.deepEqual(states, ['recovering', 'retrying', 'connected']);
  assert.deepEqual([state.checks, state.reads, state.rotations, state.opens, state.installs], [3, 3, 2, 0, 0]);
  await connection.close();
  assert.equal(connection.getInfo().state, 'closed', 'a finishing handshake cannot override shutdown');
});

test('a fresh plugin with no caller skips futile rotations and still accepts a late App', { timeout: 3000 }, async t => {
  const { connection, plugin, state } = await fixture(t, { retryDelaysMs: [5, 10] });
  await connection.check();
  assert.equal(connection.getInfo().state, 'connect-required');
  await delay(80);
  assert.deepEqual([state.checks, state.rotations, state.opens, state.installs], [1, 0, 0, 0]);
  // A late caller starts the retry clock. Let the real loopback handshake
  // finish before advancing past the fixture's 5 ms retry deadline.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await plugin.start('synthetic-source');
  t.mock.timers.tick(80);
  assert.equal(connection.connected, true);
  assert.equal(state.rotations, 0);
});

test('a late caller resumes the remaining retry budget when the initial native request fails', { timeout: 3000 }, async t => {
  const { connection, plugin, state } = await fixture(t, { recoveryWaitMs: 60, retryDelaysMs: [10] });
  await connection.check();
  assert.equal(connection.getInfo().state, 'connect-required');
  state.failChecks = 1;
  const ready = once(connection, 'connected');
  await assert.rejects(plugin.start('synthetic-source'), { code: 'desktop_ipc_unavailable' });
  await ready;
  assert.deepEqual([state.reads, state.rotations, state.opens], [2, 1, 0]);
});

async function recoveringFixture(t, options) {
  const result = await fixture(t, { recoveryWaitMs: 60, ...options });
  result.state.failChecks = 1;
  const hint = once(result.bridge.eventEmitter, 'source-context');
  await assert.rejects(result.plugin.start('synthetic-source'), { code: 'desktop_ipc_unavailable' });
  await hint;
  await result.connection.check();
  assert.equal(result.connection.getInfo().state, 'retrying');
  return result;
}

test('passive retries recheck installation and stop before rotating a disabled plugin', async t => {
  const { connection, state } = await recoveringFixture(t, { retryDelaysMs: [10, 20] });
  state.installation = 'disabled';
  await once(connection, 'state-changed');
  assert.equal(connection.getInfo().state, 'disabled');
  await delay(50);
  assert.deepEqual([state.checks, state.rotations, state.opens, state.installs], [2, 0, 0, 0]);
});

test('a click during backoff takes over and cancels subsequent passive checks', async t => {
  const { connection, state } = await recoveringFixture(t, { retryDelaysMs: [50] });
  await connection.reconnect({ openBridge: true });
  assert.equal(connection.getInfo().state, 'retrying');
  const click = connection.reconnect();
  assert.equal(connection.reconnect(), click);
  await click;
  await delay(80);
  assert.equal(connection.connected, true);
  assert.deepEqual([state.checks, state.rotations, state.opens], [2, 1, 0]);
});

test('service shutdown during backoff cancels pending passive checks', async t => {
  const abort = new AbortController();
  const { state } = await recoveringFixture(t, { signal: abort.signal, retryDelaysMs: [10] });
  abort.abort();
  await delay(50);
  assert.deepEqual([state.checks, state.rotations, state.opens], [1, 0, 0]);
});

test('concurrent clicks during passive startup trigger one silent retry', async t => {
  const { connection, state } = await fixture(t);
  const passive = connection.check(), first = connection.reconnect();
  assert.equal(connection.reconnect(), first);
  await Promise.all([passive, first]);
  assert.equal(connection.getInfo().state, 'connect-required');
  assert.deepEqual([state.checks, state.rotations, state.opens], [2, 1, 0]);
});

test('a simultaneous manager refresh cannot consume an earlier connection click', async t => {
  const { connection, state } = await fixture(t);
  const click = connection.reconnect(), refresh = connection.check();
  await Promise.all([click, refresh]);
  assert.equal(connection.getInfo().state, 'connect-required');
  assert.deepEqual([state.checks, state.rotations, state.opens], [2, 1, 0]);
});

for (const status of ['install-required', 'update-required']) {
  test(`${status} is reported without opening UI until the local manager connects`, async t => {
    const { connection, state, plugin } = await fixture(t);
    state.installation = status;
    await connection.check();
    assert.equal(connection.getInfo().state, status);
    assert.deepEqual([state.installs, state.opens], [0, 0]);
    await connection.reconnect();
    assert.equal(connection.getInfo().state, 'connect-required');
    assert.deepEqual([state.installs, state.opens], [1, 0]);
    await plugin.start('synthetic-source');
    assert.equal(connection.connected, true);
    assert.deepEqual([state.installs, state.opens], [1, 0]);
  });
}

test('disabled or unverifiable plugins revoke existing reads and never open an installation or connection page', async t => {
  const { connection, state, plugin } = await fixture(t, { recoveryWaitMs: 1000 });
  await plugin.start('synthetic-source'); await connection.check();
  let disconnected = 0; connection.on('disconnected', () => disconnected++);
  state.installation = 'disabled';
  await connection.check();
  assert.equal(connection.getInfo().state, 'disabled');
  assert.equal(disconnected, 1);
  assert.throws(() => connection.selectThread('synthetic-selected'), /尚未连接/);
  assert.throws(() => connection.readPage('synthetic-selected', {}), /尚未连接/);
  await assert.rejects(connection.reconnect(), /已停用/);
  state.error = new Error('synthetic source verification failure');
  await connection.check();
  assert.equal(connection.getInfo().state, 'unavailable');
  await assert.rejects(connection.reconnect(), /source verification failure/);
  assert.deepEqual([state.opens, state.installs], [0, 0]);
  state.error = null; state.installation = 'ready';
  await connection.check();
  assert.equal(connection.connected, true);
  assert.equal(state.opens, 0);
});

test('updating a plugin already connected at startup requires a fresh handshake without opening the status page', async t => {
  const { connection, state, plugin } = await fixture(t, { recoveryWaitMs: 1000 });
  await plugin.start('synthetic-source');
  state.installation = 'update-required';
  await connection.check();
  assert.equal(connection.connected, false);
  await connection.reconnect();
  assert.equal(connection.connected, true);
  assert.deepEqual([state.installs, state.rotations, state.opens], [1, 1, 0]);
});

test('a premature page request is ignored and a late native handshake is accepted', async t => {
  const { connection, state, plugin } = await fixture(t, { retryDelaysMs: [] });
  await connection.reconnect({ openBridge: true });
  assert.equal(state.checks, 0);
  await connection.check();
  assert.equal(connection.getInfo().state, 'connect-required');
  await plugin.start('synthetic-source');
  assert.equal(connection.connected, true);
  assert.equal(state.opens, 0);
});

test('closing during passive recovery cancels a queued interactive request and removes its waiters', async t => {
  const { connection, bridge, state } = await fixture(t, { recoveryWaitMs: 10000 });
  const waiting = new Promise(resolve => connection.on('state-changed', () => {
    if (connection.getInfo().state === 'recovering') resolve();
  }));
  const passive = connection.check(); await waiting;
  const clicked = connection.reconnect();
  const rejected = assert.rejects(clicked, { code: 'desktop_bridge_closed' });
  const closing = connection.close(); assert.equal(connection.close(), closing);
  await Promise.all([passive, rejected, closing]);
  assert.equal(bridge.eventEmitter.listenerCount('connected'), 0);
  assert.equal(bridge.eventEmitter.listenerCount('disconnected'), 0);
  assert.equal(state.opens, 0);
});

test('a same-generation socket loss rotates once and recovers through the live plugin without navigation', async t => {
  const { runtimeDir, bridge, connection, plugin, state } = await fixture(t, { recoveryWaitMs: 1000 });
  const descriptor = await readBridgeDescriptor(runtimeDir);
  let drop;
  // Only the synthetic stream is proxied; dropping it leaves the manager's
  // generation unchanged, matching a transport loss rather than a restart.
  const proxy = http.createServer((request, response) => {
    const upstream = http.request({ hostname: '127.0.0.1', port: descriptor.port, path: request.url,
      method: request.method, headers: { ...request.headers, host: `127.0.0.1:${descriptor.port}` } });
    upstream.on('error', () => response.destroy()); request.on('error', () => upstream.destroy());
    upstream.on('response', stream => { response.writeHead(stream.statusCode, stream.headers); stream.pipe(response); stream.on('error', () => response.destroy()); });
    request.pipe(upstream);
    drop = () => { upstream.destroy(); response.destroy(); };
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { proxy.close(resolve); proxy.closeAllConnections(); }));
  await fs.writeFile(path.join(runtimeDir, 'desktop-app-bridge.json'), JSON.stringify({ ...descriptor, port: proxy.address().port }), { mode: 0o600 });
  await plugin.start('synthetic-source'); await connection.check();
  let disconnected = 0; connection.on('disconnected', () => disconnected++);
  const recovered = once(connection, 'connected');
  drop(); await recovered;
  assert.equal(disconnected, 1);
  assert.equal(state.rotations, 1);
  assert.equal(state.opens, 0);
  assert.equal(bridge.sourceThreadId, 'synthetic-source');
  assert.notEqual((await readBridgeDescriptor(runtimeDir)).generation, descriptor.generation);
});

test('passive adapter startup exposes only catalog metadata and waits for connection before selection', async t => {
  const { connection, state } = await fixture(t);
  const id = '11111111-1111-4111-8111-111111111111';
  const adapter = await attachDesktopApp({ bridge: connection, deferConnection: true,
    catalog: { contains: async () => true, list: async () => [{ id, name: 'Synthetic catalog entry' }] },
    queue: { submit: async () => assert.fail('no message may be submitted') } });
  t.after(() => adapter.close());
  await connection.check();
  assert.equal((await adapter.listThreads())[0].id, id);
  await assert.rejects(adapter.selectThread(id), { code: 'DESKTOP_APP_DISCONNECTED' });
  assert.equal(state.reads, 0);
  assert.equal(state.opens, 0);
});

test('failed bridge upgrades preserve their update action and structural failure without granting reads', async t => {
  const { connection, launcher, state } = await fixture(t);
  state.installation = 'update-required';
  const diagnostics = []; connection.on('diagnostic', event => diagnostics.push(event));
  launcher.ensureInstalled = async () => {
    state.installs++;
    throw Object.assign(new Error('synthetic private installation output'), { code: 'DESKTOP_BRIDGE_UPDATE_FAILED' });
  };
  await connection.check();
  await assert.rejects(connection.reconnect(), { code: 'DESKTOP_BRIDGE_UPDATE_FAILED' });
  assert.equal(connection.getInfo().state, 'update-required');
  assert.equal(connection.connected, false);
  assert.throws(() => connection.readPage('synthetic-selected', {}), { code: 'DESKTOP_APP_DISCONNECTED' });
  assert.equal(diagnostics.length, 1);
  const { durationMs, ...failure } = diagnostics[0];
  assert.ok(Number.isInteger(durationMs) && durationMs >= 0);
  assert.deepEqual(failure, { event: 'plugin-failure', plugin: 'co2-desktop-bridge', code: 'DESKTOP_BRIDGE_UPDATE_FAILED', phase: 'upgrade' });
  assert.doesNotMatch(JSON.stringify(diagnostics), /private installation output/);
  launcher.ensureInstalled = async () => { state.installs++; state.installation = 'ready'; };
  await connection.reconnect();
  assert.equal(connection.getInfo().state, 'connect-required');
  assert.equal(state.installs, 2);
  assert.equal(state.opens, 0);
});

test('a pending first installation retains the install action while an unverified source remains unavailable', async t => {
  const { connection, launcher, state } = await fixture(t);
  state.installation = 'install-required';
  launcher.ensureInstalled = async () => { throw Object.assign(new Error('Confirmation pending'), { code: 'DESKTOP_BRIDGE_INSTALL_PENDING' }); };
  await assert.rejects(connection.reconnect(), { code: 'DESKTOP_BRIDGE_INSTALL_PENDING' });
  assert.equal(connection.getInfo().state, 'install-required');
  launcher.ensureInstalled = async () => { throw Object.assign(new Error('Source changed'), { code: 'DESKTOP_BRIDGE_SOURCE_CONFLICT' }); };
  await assert.rejects(connection.reconnect(), { code: 'DESKTOP_BRIDGE_SOURCE_CONFLICT' });
  assert.equal(connection.getInfo().state, 'unavailable');
  assert.equal(state.opens, 0);
});

test('a restart loses the caller, while a manager retry alone never opens a page', { timeout: 3000 }, async t => {
  const { connection, plugin, bridge, state } = await fixture(t, { recoveryWaitMs: 60, retryDelaysMs: [5, 10] });
  await plugin.start('synthetic-source');
  await connection.check();
  assert.equal(connection.connected, true);
  const needsPage = new Promise(resolve => connection.on('state-changed', () => {
    if (connection.getInfo().state === 'connect-required') resolve();
  }));
  await plugin.close();
  await needsPage;
  assert.equal(bridge.hasSourceContext, false);
  assert.deepEqual([state.rotations, state.opens, state.installs], [1, 0, 0]);
  await connection.reconnect();
  await delay(50);
  assert.equal(connection.getInfo().state, 'connect-required');
  assert.deepEqual([state.rotations, state.opens, state.installs], [2, 0, 0]);
});

test('only a separate click after the silent probe opens one page for a missing caller', { timeout: 3000 }, async t => {
  const { connection, state, launcher, plugin } = await fixture(t, { retryDelaysMs: [10], connectWaitMs: 1000 });
  launcher.openBridge = async () => { state.opens++; await plugin.start('synthetic-new-source'); };
  await connection.check();
  assert.equal(state.opens, 0);
  assert.equal(connection.getInfo().state, 'connect-required');
  const first = connection.reconnect({ openBridge: true });
  assert.equal(connection.reconnect({ openBridge: true }), first);
  await first;
  await connection.reconnect({ openBridge: true });
  assert.equal(connection.connected, true);
  assert.deepEqual([state.opens, state.rotations, state.installs], [1, 1, 0]);
});

test('a live plugin with unavailable native IPC blocks the page until the plugin really exits', { timeout: 3000 }, async t => {
  const { connection, plugin, state, bridge } = await fixture(t, { retryDelaysMs: [10], recoveryWaitMs: 80 });
  state.failChecks = 10;
  await assert.rejects(plugin.start('synthetic-source'), { code: 'desktop_ipc_unavailable' });
  await connection.check();
  await once(connection, 'state-changed');
  assert.equal(bridge.hasSourceContext, true);
  assert.equal(connection.getInfo().state, 'retry-required');
  await connection.reconnect({ openBridge: true });
  assert.equal(state.opens, 0);
  await plugin.close();
  await connection.reconnect();
  assert.equal(bridge.hasSourceContext, false);
  assert.equal(connection.getInfo().state, 'connect-required');
  state.installation = 'install-required';
  await connection.reconnect({ openBridge: true });
  assert.equal(connection.getInfo().state, 'install-required');
  assert.deepEqual([state.opens, state.installs], [0, 0]);
});

for (const succeeds of [true, false]) {
  test('the last probe cancels navigation when a caller returns, native IPC succeeds: ' + succeeds, async t => {
    const { connection, bridge, plugin, state } = await fixture(t, { retryDelaysMs: [] });
    await connection.check();
    assert.equal(connection.getInfo().state, 'connect-required');
    const rotate = bridge.reconnect;
    bridge.reconnect = async () => {
      await rotate();
      const hint = once(bridge.eventEmitter, 'source-context');
      state.failChecks = succeeds ? 0 : 1;
      const resumed = plugin.start('synthetic-source');
      if (succeeds) await resumed;
      else await assert.rejects(resumed, { code: 'desktop_ipc_unavailable' });
      await hint;
    };
    await connection.reconnect({ openBridge: true });
    assert.equal(connection.getInfo().state, succeeds ? 'connected' : 'retry-required');
    assert.equal(state.opens, 0);
  });
}

for (const returnThreadId of [undefined, 'selected']) {
  test('manual bridge snapshots the target before opening and returns once: ' + (returnThreadId ?? 'latest'), async t => {
    const calls = [];
    let latest = 'recent';
    const catalog = { async returnTarget(id) { calls.push(['lookup', id]); return id ?? latest; } };
    const { connection, launcher, plugin } = await fixture(t, { catalog,
      openThread: async id => { calls.push(['return', id, connection.connected]); } });
    launcher.openBridge = async () => {
      calls.push(['page']);
      latest = 'new-background-turn';
      await plugin.start('synthetic-source');
    };
    await connection.check();
    await connection.reconnect();
    assert.deepEqual(calls, []);
    const click = connection.reconnect({ openBridge: true, returnThreadId });
    assert.equal(connection.reconnect({ openBridge: true, returnThreadId: 'other' }), click);
    await click;
    await connection.check();
    await connection.reconnect({ openBridge: true });
    const target = returnThreadId ?? 'recent';
    assert.deepEqual(calls, [['lookup', returnThreadId], ['page'], ['lookup', target], ['return', target, true]]);
  });
}

for (const scenario of ['archived', 'index-error', 'navigation-error', 'late', 'resumed', 'timeout']) {
  test('bridge return is optional and scoped to a timely page handshake: ' + scenario, async t => {
    const opened = [];
    const catalog = { async returnTarget(id) {
      if (scenario === 'index-error') throw new Error('no index');
      if (scenario === 'resumed') await plugin.start('synthetic-source');
      return id && scenario === 'archived' ? null : 'recent';
    } };
    const { connection, launcher, plugin, state } = await fixture(t, { catalog, connectWaitMs: 40,
      openThread: async id => { opened.push(id); throw new Error('link rejected'); } });
    launcher.openBridge = async () => {
      state.opens++;
      if (scenario === 'timeout') return;
      await plugin.start('synthetic-source');
      if (scenario === 'late') {
        const now = Date.now();
        t.mock.method(Date, 'now', () => now + 11000);
      }
    };
    await connection.check();
    const click = connection.reconnect({ openBridge: true });
    if (scenario === 'timeout') {
      await assert.rejects(click, { code: 'desktop_bridge_connect_timeout' });
      await plugin.start('synthetic-source');
    } else await click;
    assert.equal(connection.connected, true);
    assert.equal(state.opens, scenario === 'resumed' ? 0 : 1);
    assert.deepEqual(opened, scenario === 'navigation-error' ? ['recent'] : []);
  });
}
