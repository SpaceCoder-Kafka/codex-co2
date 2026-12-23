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
    openBridge: async () => { state.opens++; if (!state.noHandshake) await plugin.start('synthetic-source'); },
  };
  const connection = createDesktopAppConnection({ bridge, launcher, recoveryWaitMs: 20, connectWaitMs: 40, ...options });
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

test('a passive timeout keeps its descriptor and accepts a late authenticated plugin without navigation', async t => {
  const { runtimeDir, bridge, connection, plugin, state } = await fixture(t);
  const before = await readBridgeDescriptor(runtimeDir);
  await connection.check();
  assert.equal(connection.getInfo().state, 'retrying');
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

test('passive retries stop at the limit and retain the last descriptor for a late plugin', { timeout: 3000 }, async t => {
  const { connection, plugin, state } = await fixture(t, { retryDelaysMs: [5, 10] });
  await connection.check();
  assert.equal(connection.getInfo().state, 'retrying');
  await once(connection, 'state-changed');
  assert.equal(connection.getInfo().state, 'connect-required');
  assert.deepEqual([state.rotations, state.opens, state.installs], [2, 0, 0]);
  await plugin.start('synthetic-source');
  assert.equal(connection.connected, true);
});

test('passive retries recheck installation and stop before rotating a disabled plugin', { timeout: 3000 }, async t => {
  const { connection, state } = await fixture(t, { retryDelaysMs: [10, 20] });
  await connection.check();
  state.installation = 'disabled';
  await once(connection, 'state-changed');
  assert.equal(connection.getInfo().state, 'disabled');
  await delay(50);
  assert.deepEqual([state.checks, state.rotations, state.opens, state.installs], [2, 0, 0, 0]);
});

test('a click during backoff takes over and cancels subsequent passive checks', async t => {
  const { connection, state } = await fixture(t, { retryDelaysMs: [50], connectWaitMs: 1000 });
  await connection.check();
  assert.equal(connection.getInfo().state, 'retrying');
  const click = connection.reconnect();
  assert.equal(connection.reconnect(), click);
  await click;
  await delay(80);
  assert.equal(connection.connected, true);
  assert.deepEqual([state.checks, state.rotations, state.opens], [2, 1, 1]);
});

test('service shutdown during backoff cancels pending passive checks', async t => {
  const abort = new AbortController();
  const { connection, state } = await fixture(t, { signal: abort.signal, retryDelaysMs: [10] });
  await connection.check();
  assert.equal(connection.getInfo().state, 'retrying');
  abort.abort();
  await delay(50);
  assert.deepEqual([state.checks, state.rotations, state.opens], [1, 0, 0]);
});

test('an explicit click during passive startup is retained and concurrent clicks open exactly one page', async t => {
  const { connection, state } = await fixture(t);
  const passive = connection.check(), first = connection.reconnect();
  assert.equal(connection.reconnect(), first);
  await Promise.all([passive, first]);
  assert.equal(connection.connected, true);
  assert.equal(state.opens, 1);
  await connection.reconnect(); assert.equal(state.opens, 1);
});

test('a simultaneous manager refresh cannot consume an earlier connection click', async t => {
  const { connection, state } = await fixture(t);
  const click = connection.reconnect(), refresh = connection.check();
  await Promise.all([click, refresh]);
  assert.equal(connection.connected, true);
  assert.equal(state.opens, 1);
});

for (const status of ['install-required', 'update-required']) {
  test(`${status} is reported without opening UI until the local manager connects`, async t => {
    const { connection, state } = await fixture(t);
    state.installation = status;
    await connection.check();
    assert.equal(connection.getInfo().state, status);
    assert.deepEqual([state.installs, state.opens], [0, 0]);
    await connection.reconnect();
    assert.equal(connection.connected, true);
    assert.deepEqual([state.installs, state.opens], [1, 1]);
  });
}

test('disabled or unverifiable plugins revoke existing reads and never open an installation or connection page', async t => {
  const { connection, state, plugin } = await fixture(t);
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

test('a connection page timeout retains the listener for a late native handshake', async t => {
  const { connection, state, plugin } = await fixture(t);
  state.noHandshake = true;
  await assert.rejects(connection.reconnect(), { code: 'desktop_bridge_connect_timeout' });
  assert.equal(connection.getInfo().state, 'connect-required');
  await plugin.start('synthetic-source');
  assert.equal(connection.connected, true);
  assert.equal(state.opens, 1);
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
  assert.equal(connection.connected, true);
  assert.equal(state.installs, 2);
  assert.equal(state.opens, 1);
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
