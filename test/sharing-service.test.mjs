import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { SharingService, runtimePaths } from '../lib/sharing-service.mjs';
import { paths, prepare, writeJson } from '../lib/runtime.mjs';
import { randomUUID } from 'node:crypto';
import { secret } from '../lib/host.mjs';
import { createDesktopAppLauncher, ensureCodexAgentPlugin } from '../lib/desktop-app-launcher.mjs';
import { createDesktopAppConnection } from '../lib/desktop-app-connection.mjs';
import { openDiagnostics } from '../lib/diagnostics.mjs';

async function fixture(t, failures = 0) {
  const root = await fs.mkdtemp('/tmp/co2-service-');
  const binary = path.join(root, 'fake-codex');
  await fs.writeFile(binary, '#!/bin/sh\necho "codex-cli 0.163.0"\n', { mode: 0o700 });
  const calls = [], counts = { tunnel: 0 }, owner = { url: 'http://127.0.0.1:1/#owner=synthetic',
    close: async () => { calls.push('owner-close'); }, revokeAll: () => { calls.push('revoke'); } };
  let ownerOptions;
  const service = new SharingService({ mode: 'host', resourceRoot: root, runtimeDir: path.join(root, '.coop'), cliPath: binary, lazyPublic: true }, {
    start: async () => { calls.push('backend'); },
    startOwner: async options => { ownerOptions = options; calls.push('owner'); return owner; },
    startDesktopBridge: async () => ({ launcher: 'synthetic', close: async () => { calls.push('bridge-close'); } }),
    startRelay: async () => { calls.push('relay'); return { url: 'http://127.0.0.1:1', registrationUrl: 'http://127.0.0.1:2',
      guestProbeId: randomUUID(), setAllowedOrigins() {}, close: async () => calls.push('relay-close') }; },
    startTunnel: async () => { counts.tunnel++; if (counts.tunnel <= failures) throw new Error('offline'); return { url: 'https://synthetic.example', close: async () => calls.push('tunnel-close') }; },
    checkHealth: async () => ({ ok: true }),
  });
  const services = [service];
  t.after(async () => { for (const instance of services) await instance.close(); await fs.rm(root, { recursive: true, force: true }); });
  return { root, service, services, calls, counts, get ownerOptions() { return ownerOptions; } };
}

test('desktop starts locally, creates one lazy public connection, and exit preserves the backend', async t => {
  const f = await fixture(t); await f.service.start();
  assert.deepEqual(f.calls, ['backend', 'owner']);
  assert.equal(f.counts.tunnel, 0);
  const results = await Promise.all([f.ownerOptions.ensureRelay(), f.ownerOptions.ensureRelay()]);
  assert.deepEqual(results, ['https://synthetic.example', 'https://synthetic.example']); assert.equal(f.counts.tunnel, 1);
  await f.service.close();
  assert.ok(f.calls.indexOf('revoke') < f.calls.indexOf('tunnel-close'));
  assert.ok(!f.calls.includes('backend-stop'));
  await assert.rejects(fs.stat(path.join(f.root, '.coop/sharing.lock')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(f.root, '.coop/host-service.json')), { code: 'ENOENT' });
});

test('shutdown attempts all cleanup but never reports stopped when a resource cannot close', async () => {
  const service = new SharingService({ mode: 'host' });
  const calls = [], phases = [];
  service.on('status', status => phases.push(status.phase));
  service.cleanup.push(() => calls.push('lease-released'));
  service.cleanup.push(() => { calls.push('tunnel-close-failed'); throw new Error('Synthetic tunnel close failure'); });
  service.cleanup.push(() => calls.push('manager-closed'));
  await assert.rejects(service.close(), /Synthetic tunnel close failure/);
  assert.deepEqual(calls, ['manager-closed', 'tunnel-close-failed', 'lease-released']);
  assert.equal(phases.includes('stopped'), false);
});

test('host reloads sharing limit and Agent approval after service restart without starting public access', async t => {
  const f = await fixture(t); await f.service.start();
  assert.deepEqual(f.ownerOptions.managerSettings.get(), { shareLimit: 10, forkByDefault: false, autoAdmitVisitors: false, autoAdmitAgents: false, messageApproval: { visitor: false, agent: true } });
  await f.ownerOptions.managerSettings.setShareLimit(null);
  await f.ownerOptions.managerSettings.setAutoAdmitAgents(true);
  await f.ownerOptions.managerSettings.setMessageApproval('agent', false);
  await f.service.close();
  let settings;
  const restarted = new SharingService(f.service.options, { ...f.service.dependencies,
    startOwner: async options => { settings = options.managerSettings.get(); return { url: 'http://127.0.0.1:1', revokeAll() {}, close: async () => {} }; } });
  f.services.push(restarted); await restarted.start();
  assert.deepEqual(settings, { shareLimit: null, forkByDefault: false, autoAdmitVisitors: false, autoAdmitAgents: true, messageApproval: { visitor: false, agent: false } });
  assert.equal(f.counts.tunnel, 0);
});

test('host wires private author evidence through service restart without opening a conversation or public relay', async t => {
  const f = await fixture(t); await f.service.start();
  const evidence = { sequence: 0, entries: [], submissions: [] };
  f.ownerOptions.authorHistory.remember('selected-synthetic-thread', evidence); await f.service.close();
  let recovered;
  const restarted = new SharingService(f.service.options, { ...f.service.dependencies,
    startOwner: async options => { recovered = options.authorHistory.get('selected-synthetic-thread'); return { url: 'http://127.0.0.1:1', revokeAll() {}, close: async () => {} }; } });
  f.services.push(restarted); await restarted.start();
  assert.deepEqual(recovered, evidence); assert.equal(f.counts.tunnel, 0);
});

test('failed public startup is retryable and does not prevent the local management service', async t => {
  const f = await fixture(t, 1); await f.service.start();
  await assert.rejects(f.ownerOptions.ensureRelay(), /offline/);
  assert.equal(f.service.status.phase, 'ready');
  assert.equal(await f.ownerOptions.ensureRelay(), 'https://synthetic.example'); assert.equal(f.counts.tunnel, 2);
});

test('desktop keeps one Quick Tunnel through DNS fallback and rechecks without interrupting an online share', async t => {
  const f = await fixture(t), progress = [], origin = 'https://synthetic-tunnel.trycloudflare.com';
  const { service } = f;
  const start = service.dependencies.startTunnel;
  service.dependencies.startTunnel = async (...args) => ({ ...await start(...args), url: origin });
  let checked = 0;
  service.dependencies.checkHealth = async (url, options) => {
    assert.equal(url, origin);
    assert.ok(options.guestProbeId && options.quickTunnel);
    options.onDnsFallback();
    options.onDnsFallback();
    return ++checked === 1 ? { ok: false, reason: 'ENOTFOUND' } : { ok: true };
  };
  await service.start();
  service.owner.setConnection = current => progress.push(current);
  assert.equal(await f.ownerOptions.ensureRelay(false), origin);
  await f.ownerOptions.checkConnection(false);
  assert.equal(checked, 3);
  assert.equal(f.counts.tunnel, 1);
  assert.equal(service.connection.state, 'online');
  assert.equal(progress.filter(c => c.stage === 'dns-check').length, 1);
  assert.ok(progress.every(c => !['unavailable', 'stopped'].includes(c.state) && c.stage !== 'dns-retry'));
  const raw = await fs.readFile((await service.collectDiagnostics()).path, 'utf8');
  assert.doesNotMatch(raw, /synthetic-tunnel|trycloudflare/);
  assert.equal(JSON.parse(raw).events.filter(v => v.event === 'public-tunnel' && v.fallback === 'cloudflare-dns').length, 1);
});

test('only pure DNS failure rotates an unpublished Quick Tunnel, once per shared startup', { timeout: 20000 }, async t => {
  await Promise.all(['dns', 'mixed', 'named', 'cancel'].map(async scenario => {
    const f = await fixture(t), addresses = [], closes = [], allowed = [], progress = [];
    const service = f.service, { startRelay } = service.dependencies;
    service.options.publicHealthTimeoutMs = 5500;
    if (scenario === 'named') Object.assign(service.options, { tunnelTokenFile: '/synthetic/token', origin: 'https://fixed.invalid' });
    service.dependencies.startRelay = async options => ({
      ...await startRelay(options), setAllowedOrigins: list => allowed.push([...list]),
    });
    let closing;
    service.dependencies.startTunnel = async () => {
      const url = service.options.origin ?? `https://attempt-${addresses.length}.invalid`;
      addresses.push(url);
      return { url, close: async () => {
        closes.push(url);
        if (scenario === 'cancel') closing = service.close();
      } };
    };
    let checks = 0;
    service.dependencies.checkHealth = async () => ({
      ok: false, reason: ++checks === 1 && scenario === 'mixed' ? 'HTTP 502' : 'ENOTFOUND',
    });
    await service.start();
    service.owner.setConnection = value => progress.push(value);
    const failures = await Promise.allSettled([f.ownerOptions.ensureRelay(false), f.ownerOptions.ensureRelay(false)]);
    assert.ok(failures.every(result => result.status === 'rejected'));
    assert.equal(failures[0].reason, failures[1].reason);
    assert.equal(addresses.length, scenario === 'dns' ? 2 : 1, scenario);
    assert.deepEqual(closes, addresses);
    assert.deepEqual(allowed, addresses.flatMap(url => [[url], []]));
    assert.equal(progress.filter(v => v.stage === 'dns-retry').length, scenario === 'dns' ? 1 : 0);
    assert.equal(f.calls.filter(call => call === 'relay').length, 1);
    if (scenario === 'cancel') { await closing; return; }
    assert.equal(failures[0].reason.code, 'PUBLIC_HEALTH_TIMEOUT');
    assert.equal(service.connection.reason, 'dns');
    assert.equal(service.connection.state, 'unavailable');
    assert.ok(!service.tunnel && !service.monitor);
    if (scenario === 'dns') {
      const raw = await fs.readFile((await service.collectDiagnostics()).path, 'utf8');
      assert.doesNotMatch(raw, /attempt-\d|\.invalid/);
      const events = JSON.parse(raw).events.filter(v => v.event === 'public-tunnel' && v.phase === 'failed');
      assert.deepEqual(events.map(v => v.code), ['PUBLIC_DNS_UNRESOLVED', 'PUBLIC_HEALTH_TIMEOUT']);
      assert.equal(events[0].failures, 4);
      service.dependencies.checkHealth = async () => ({ ok: true });
      assert.equal(await f.ownerOptions.ensureRelay(false), 'https://attempt-2.invalid');
    }
  }));
});

test('public readiness timeout during retry reports the failed probe, releases the tunnel and permits a fresh check', { timeout: 6000 }, async t => {
  const f = await fixture(t);
  f.service.options.publicHealthTimeoutMs = 80;
  const observations = [];
  f.service.dependencies.checkHealth = async () => ({ ok: false, reason: 'ENOTFOUND' });
  await f.service.start();
  f.service.owner.setConnection = value => observations.push(value);
  await assert.rejects(f.ownerOptions.ensureRelay(), { code: 'PUBLIC_HEALTH_TIMEOUT', message: /DNS/, reason: 'dns', failures: 1 });
  assert.deepEqual(observations.slice(0, 2), [
    { state: 'connecting', stage: 'tunnel' }, { state: 'connecting', stage: 'health', timeoutMs: 80 },
  ]);
  assert.equal(f.service.connection.state, 'unavailable');
  assert.equal(f.service.status.phase, 'ready');
  assert.equal(f.service.status.public, false);
  assert.equal(f.calls.filter(call => call === 'tunnel-close').length, 1);
  const raw = await fs.readFile((await f.service.collectDiagnostics()).path, 'utf8');
  const events = JSON.parse(raw).events.filter(event => event.event === 'public-tunnel');
  assert.ok(events.some(event => event.phase === 'checking' && event.reason === 'dns'));
  assert.ok(events.some(event => event.phase === 'failed' && event.code === 'PUBLIC_HEALTH_TIMEOUT'
    && event.reason === 'dns' && event.failures === 1 && event.scenario === 'relay'));
  assert.doesNotMatch(raw, /synthetic\.example|ABORT_ERR/);
  f.service.dependencies.checkHealth = async () => ({ ok: true });
  await f.ownerOptions.checkConnection();
  assert.equal(f.counts.tunnel, 2);
  assert.equal(f.service.connection.state, 'online');
});

test('first public startup rejects an exited tunnel despite a late successful health response; explicit rebuild retries', async t => {
  const f = await fixture(t), children = [];
  let entered, finishHealth;
  const healthPending = new Promise(resolve => { entered = resolve; });
  f.service.dependencies.startTunnel = async (_url, options) => {
    const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
    children.push(child); f.counts.tunnel++;
    options.onSpawn(child);
    return { child, url: 'https://synthetic.example', close: async () => {
      f.calls.push('tunnel-close');
      if (child.exitCode == null) { child.exitCode = 0; child.emit('exit', 0, null); }
    } };
  };
  f.service.dependencies.checkHealth = () => new Promise(resolve => { finishHealth = resolve; entered(); });
  await f.service.start();
  const connecting = f.ownerOptions.ensureRelay();
  const rejected = assert.rejects(connecting, { code: 'PUBLIC_TUNNEL_EXITED' });
  await healthPending;
  children[0].exitCode = 23; children[0].emit('exit', 23, null);
  finishHealth({ ok: true });
  await rejected;
  assert.equal(f.service.connection.state, 'unavailable');
  assert.equal(f.service.status.public, false);
  assert.equal(f.service.tunnel, undefined);
  assert.equal(f.counts.tunnel, 1, 'startup failure never silently creates a replacement');
  assert.equal(f.calls.filter(call => call === 'tunnel-close').length, 1);
  const report = JSON.parse(await fs.readFile((await f.service.collectDiagnostics()).path));
  const events = report.events.filter(event => event.event === 'public-tunnel');
  assert.ok(events.some(event => event.phase === 'failed' && event.exitCode === 23 && event.code === 'PUBLIC_TUNNEL_EXITED'));
  assert.equal(events.some(event => event.phase === 'ready'), false, 'a dead tunnel cannot become ready');
  f.service.dependencies.checkHealth = async () => ({ ok: true });
  await f.ownerOptions.rebuildRelay();
  assert.equal(f.counts.tunnel, 2);
  assert.equal(f.service.connection.state, 'online');
  assert.equal(f.service.tunnel.child, children[1]);
});

test('a tunnel already exited at handoff and an exit during DNS grace never enter health polling', { timeout: 6000 }, async t => {
  for (const phase of ['handoff', 'dns-grace']) {
    const f = await fixture(t);
    f.service.options.quickTunnelDnsGraceMs = 10000;
    const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
    let spawned, probes = 0;
    const started = new Promise(resolve => { spawned = resolve; });
    f.service.dependencies.startTunnel = async (_url, options) => {
      f.counts.tunnel++;
      if (phase === 'handoff') child.exitCode = 23;
      else options.onSpawn(child);
      spawned();
      return { child, url: 'https://synthetic.example', close: async () => { f.calls.push('tunnel-close'); } };
    };
    f.service.dependencies.checkHealth = async () => { probes++; return { ok: true }; };
    await f.service.start();
    const connecting = f.ownerOptions.ensureRelay();
    const rejected = assert.rejects(connecting, { code: 'PUBLIC_TUNNEL_EXITED' });
    await started;
    if (phase === 'dns-grace') { child.exitCode = 23; child.emit('exit', 23, null); }
    await rejected;
    assert.equal(probes, 0, phase);
    assert.equal(f.service.connection.state, 'unavailable', phase);
    assert.equal(f.calls.filter(call => call === 'tunnel-close').length, 1, phase);
  }
});

test('a fresh Quick Tunnel waits before its first DNS probe and closes when cancelled during that wait', async t => {
  const f = await fixture(t);
  f.service.options.quickTunnelDnsGraceMs = 10000;
  let registered, probes = 0;
  const ready = new Promise(resolve => { registered = resolve; });
  const startTunnel = f.service.dependencies.startTunnel;
  f.service.dependencies.startTunnel = async (...args) => {
    const tunnel = await startTunnel(...args);
    registered();
    return tunnel;
  };
  f.service.dependencies.checkHealth = async () => { probes++; return { ok: true }; };
  await f.service.start();
  const start = f.ownerOptions.ensureRelay();
  const rejected = assert.rejects(start, { name: 'AbortError' });
  await ready;
  await f.service.close();
  await rejected;
  assert.equal(probes, 0);
  assert.equal(f.calls.filter(call => call === 'tunnel-close').length, 1);
});

test('an explicitly selected existing home preserves its socket; default app homes use a short socket', async t => {
  const root = await fs.mkdtemp('/tmp/co2-paths-'); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const p = paths(root); await prepare(p); await writeJson(p.stateFile, { codexHome: p.codexHome, socketPath: p.socketPath });
  assert.equal((await runtimePaths(root, p.runtimeDir)).socketPath, p.socketPath);
  await fs.unlink(p.stateFile);
  assert.equal((await runtimePaths(root, p.runtimeDir)).socketPath, path.join(await fs.realpath(p.runtimeDir), 'rpc.sock'));
  await assert.rejects(runtimePaths(root, path.join(root, '.codex')), /absolute .coop/);
});

test('selected runtimes cannot redirect authentication or history into another home', async t => {
  const root = await fs.mkdtemp('/tmp/co2-alias-'); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const runtimeDir = path.join(root, '.coop'); await fs.mkdir(runtimeDir);
  const other = path.join(root, 'unrelated-home'); await fs.mkdir(other);
  await fs.symlink(other, path.join(runtimeDir, 'home'));
  await assert.rejects(runtimePaths(root, runtimeDir), /must not be symlinked/);
  assert.deepEqual(await fs.readdir(other), []);
});

test('attach startup bypasses CLI resolution, backend creation, isolated home and Desktop launcher', async t => {
  const f = await fixture(t); f.service.options.attach = true;
  f.service.options.cliPath = '/does-not-exist/never-execute';
  f.service.dependencies.attachDesktop = async () => ({ rpcFactory: async () => {}, listThreads: async () => [], selectThread: async () => {}, close: () => f.calls.push('detach') });
  const info = await f.service.start();
  assert.equal(info.attached, true); assert.equal(info.desktopLauncher, null);
  assert.deepEqual(f.calls, ['owner']); assert.equal(f.ownerOptions.attached, true);
  await assert.rejects(fs.stat(path.join(f.root, '.coop/home')), { code: 'ENOENT' });
  await f.service.close(); assert.ok(f.calls.includes('detach')); assert.ok(!f.calls.includes('backend'));
});

test('attach failure starts no backend, owner, bridge or public relay and releases the lease', async t => {
  const f = await fixture(t); f.service.options.attach = true; f.service.options.lazyPublic = false;
  f.service.dependencies.attachDesktop = async () => { throw new Error('No supported running Desktop'); };
  await assert.rejects(f.service.start(), /No supported/); assert.deepEqual(f.calls, []);
  await assert.rejects(fs.stat(path.join(f.root, '.coop/sharing.lock')), { code: 'ENOENT' });
});

test('reopening a manager verifies a cached attachment and replaces an uninstalled bridge once', async t => {
  const f = await fixture(t);
  Object.assign(f.service.options, { attach: true, deferDesktop: true });
  let installed = true, opens = 0, verifies = 0, closes = 0;
  f.service.dependencies.attachDesktop = async () => {
    const id = ++opens;
    return { isCurrent: async () => { verifies++; return installed; },
      listThreads: async () => [id], close: async () => { closes++; } };
  };
  await f.service.start();
  const list = f.ownerOptions.listThreads;
  assert.deepEqual(await list({}, true), [1]);
  assert.deepEqual(await list({}, true), [1]);
  assert.deepEqual(await list({ search: 'a' }), [1]);
  assert.deepEqual([verifies, opens, closes], [1, 1, 0]);
  installed = false;
  const results = await Promise.all([list({}, true), list({}, true), list({ search: 'b' })]);
  assert.deepEqual(results, [[2], [2], [2]]);
  assert.deepEqual([verifies, opens, closes], [2, 2, 1]);
  await f.service.close();
});

test('deferred first connection failure keeps retry metadata and successful retry does not reconnect twice', async t => {
  const f = await fixture(t); Object.assign(f.service.options, { attach: true, deferDesktop: true });
  let attempts = 0, reconnects = 0;
  const desktopInfo = { transport: 'desktop-app-tools', connected: true, capabilities: { uploads: false } };
  f.service.dependencies.attachDesktop = async () => {
    attempts++;
    if (attempts === 1) throw Object.assign(new Error('desktop_bridge_connect_timeout'), { code: 'desktop_bridge_connect_timeout' });
    return { desktopInfo, listThreads: async () => [], rpcFactory: async () => {}, selectThread: async () => {},
      reconnect: async () => { reconnects++; }, close: async () => {} };
  };
  await f.service.start();
  assert.equal(attempts, 0);
  assert.deepEqual(f.ownerOptions.getDesktopConnection(), { transport: null, connected: false, canReconnect: true });
  await assert.rejects(f.ownerOptions.listThreads(), { code: 'desktop_bridge_connect_timeout' });
  assert.deepEqual(f.ownerOptions.getDesktopConnection(), { transport: null, connected: false, canReconnect: true });
  await f.ownerOptions.reconnectDesktop();
  assert.equal(attempts, 2); assert.equal(reconnects, 0, 'first successful attach is already a complete reconnect');
  assert.deepEqual(f.ownerOptions.getDesktopConnection(), desktopInfo);
  await f.ownerOptions.reconnectDesktop();
  assert.equal(attempts, 2); assert.equal(reconnects, 1);
  assert.deepEqual(await f.ownerOptions.listThreads(), []);
  assert.deepEqual(f.calls, ['owner'], 'retry never creates a backend or public relay');
});

test('deferred retry shares an in-flight first handshake without restarting its successful result', async t => {
  const f = await fixture(t); Object.assign(f.service.options, { attach: true, deferDesktop: true });
  let finish, attempts = 0, reconnects = 0;
  f.service.dependencies.attachDesktop = async () => {
    attempts++;
    await new Promise(resolve => { finish = resolve; });
    return { listThreads: async () => [], rpcFactory: async () => {}, selectThread: async () => {},
      reconnect: async () => { reconnects++; }, close: async () => {} };
  };
  await f.service.start();
  const list = f.ownerOptions.listThreads(), retry = f.ownerOptions.reconnectDesktop();
  assert.equal(attempts, 1); finish();
  await Promise.all([list, retry]);
  assert.equal(reconnects, 0);
  assert.equal(f.ownerOptions.getDesktopConnection(), null, 'a legacy attachment retains its existing metadata contract');
});

test('passive bridge checks retain the attachment and an explicit startup retry reaches its interactive action', async t => {
  const f = await fixture(t); Object.assign(f.service.options, { attach: true, deferDesktop: true });
  let finish, attaches = 0, checks = 0, reconnects = 0, closes = 0;
  const returnThreadId = randomUUID();
  const info = { transport: 'desktop-app-tools', state: 'connect-required', connected: false };
  f.service.dependencies.attachDesktop = async () => {
    attaches++;
    await new Promise(resolve => { finish = resolve; });
    return { desktopInfo: info, listThreads: async () => [], checkConnection: async () => { checks++; },
      reconnect: async intent => { assert.deepEqual(intent, { openBridge: true, returnThreadId }); reconnects++; info.connected = true; info.state = 'connected'; },
      close: async () => { closes++; } };
  };
  await f.service.start();
  const initial = f.ownerOptions.listThreads({}, true), click = f.ownerOptions.reconnectDesktop({ openBridge: true, returnThreadId });
  finish(); await Promise.all([initial, click]);
  assert.deepEqual([attaches, reconnects, closes], [1, 1, 0]);
  info.connected = false; info.state = 'install-required';
  await Promise.all([f.ownerOptions.listThreads({}, true), f.ownerOptions.listThreads({}, true)]);
  assert.deepEqual([attaches, reconnects, checks, closes], [1, 1, 1, 0]);
  assert.equal(f.ownerOptions.getDesktopConnection().state, 'install-required');
  await f.service.close(); assert.equal(closes, 1);
});

test('catalog queries stay responsive during one shared interactive plugin update and close waits for it', async t => {
  const f = await fixture(t); Object.assign(f.service.options, { attach: true, deferDesktop: true });
  let finish, started, attaches = 0, checks = 0, reconnects = 0, closes = 0;
  const updating = new Promise(resolve => { started = resolve; });
  const released = new Promise(resolve => { finish = resolve; });
  const queries = [], info = { transport: 'desktop-app-tools', state: 'update-required', connected: false };
  const attachment = new EventEmitter();
  Object.assign(attachment, {
    desktopInfo: info,
    listThreads: async options => { queries.push(options); return ['synthetic-catalog']; },
    checkConnection: async () => { checks++; },
    reconnect: async () => { reconnects++; info.state = 'installing'; started(); await released; },
    close: async () => { closes++; },
  });
  f.service.dependencies.attachDesktop = async () => { attaches++; return attachment; };
  await f.service.start();
  assert.deepEqual(await f.ownerOptions.listThreads({}, true), ['synthetic-catalog']);
  const first = f.ownerOptions.reconnectDesktop();
  await updating;
  const second = f.ownerOptions.reconnectDesktop();
  try {
    const catalog = await Promise.race([
      Promise.all([f.ownerOptions.listThreads({ search: 'ordinary' }), f.ownerOptions.listThreads({ search: 'refresh' }, true)]),
      new Promise(resolve => setImmediate(() => resolve('blocked'))),
    ]);
    assert.deepEqual(catalog, [['synthetic-catalog'], ['synthetic-catalog']]);
    assert.deepEqual(queries, [{}, { search: 'ordinary' }, { search: 'refresh' }]);
    assert.deepEqual([attaches, checks, reconnects], [1, 0, 1]);
    let closed = false;
    const closing = f.service.close().then(() => { closed = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(closed, false);
    assert.equal(closes, 0);
    finish(); await Promise.all([first, second, closing]);
    assert.equal(closes, 1);
    for (const event of ['connected', 'disconnected', 'closed', 'state-changed', 'diagnostic']) assert.equal(attachment.listenerCount(event), 0);
    assert.equal(reconnects, 1, 'shutdown never replays the interactive update');
  } finally { finish(); await Promise.allSettled([first, second]); }
});

test('manager open installs all three Agent plugins independently of each other and the Desktop connection', async t => {
  const f = await fixture(t);
  Object.assign(f.service.options, { attach: true, deferDesktop: true, hostPlugins: true, claudeCodeFallback: false, codexProvider: false });
  const hub = Object.assign(new EventEmitter(), { providers: () => [], close() {} });
  const claudeAttempts = [], codexAttempts = [], harnessAttempts = [];
  f.service.dependencies.createHostHub = () => hub;
  f.service.dependencies.attachDesktop = async () => { throw new Error('Codex offline'); };
  const installer = attempts => options => new Promise((resolve, reject) => {
    attempts.push({ options, resolve, reject });
    options.signal.addEventListener('abort', reject, { once: true });
  });
  f.service.dependencies.ensureClaudeCodePlugin = installer(claudeAttempts);
  f.service.dependencies.ensureCodexAgentPlugin = installer(codexAttempts);
  f.service.dependencies.ensureDeepseekHarnessPlugin = installer(harnessAttempts);
  await f.service.start();
  const owner = f.ownerOptions;
  const counts = () => [codexAttempts.length, claudeAttempts.length, harnessAttempts.length];
  assert.deepEqual(counts(), [0, 0, 0], 'background startup does not change any plugin');
  const status = id => owner.getThreadSources().find(source => source.id === id)?.pluginStatus;
  await assert.rejects(owner.listThreads({}, true), /Codex offline/);
  for (const id of ['codex', 'claude-code', 'deepseek-harness']) assert.equal(status(id), 'checking');
  for (const [attempt] of [codexAttempts, claudeAttempts, harnessAttempts]) {
    assert.equal(attempt.options.runtimeDir, f.service.p.runtimeDir);
    assert.equal(attempt.options.resourceRoot, f.root);
  }
  assert.equal(owner.getThreadSources().find(s => s.id === 'deepseek-harness').name, 'DeepSeek Harness');
  const claude = { source: 'claude-code' };
  assert.deepEqual((await owner.listThreads(claude, true)).threads, []);
  assert.deepEqual(counts(), [1, 1, 1], 'another manager shares pending installations');
  claudeAttempts[0].resolve({ status: 'installed' });
  await f.service.pluginChecks.get('claude-code');
  assert.equal(status('claude-code'), 'installed');
  assert.equal(status('codex'), 'checking');
  harnessAttempts[0].resolve({ status: 'incompatible' });
  await f.service.pluginChecks.get('deepseek-harness');
  assert.equal(status('deepseek-harness'), 'incompatible');
  codexAttempts[0].reject(new Error('private CLI output'));
  await f.service.pluginChecks.get('codex');
  assert.equal(status('codex'), 'failed');
  await owner.listThreads(claude);
  assert.deepEqual(counts(), [1, 1, 1], 'ordinary catalog queries do not start another installation');
  await owner.listThreads(claude, true);
  codexAttempts[1].resolve({ status: 'disabled' });
  await f.service.pluginChecks.get('codex');
  assert.equal(status('codex'), 'disabled');
  await f.service.close();
  const journal = await fs.readFile(path.join(f.service.p.runtimeDir, 'diagnostics/events.json'), 'utf8');
  const checks = JSON.parse(journal).events.filter(e => e.plugin);
  assert.deepEqual(checks.map(e => [e.plugin, e.status ?? e.code]), [
    ['claude-code', 'installed'], ['deepseek-harness', 'incompatible'],
    ['co2-agent', 'AGENT_PLUGIN_INSTALL_FAILED'], ['co2-agent', 'disabled'],
  ]);
  assert.doesNotMatch(journal, /private CLI output/);
  assert.equal(claudeAttempts[1].options.signal.aborted, true);
  assert.equal(harnessAttempts[1].options.signal.aborted, true);
  assert.equal(f.counts.tunnel, 0);
});

test('a stale Co² marketplace identifies both affected plugins without exporting CLI output', async t => {
  const f = await fixture(t);
  Object.assign(f.service.options, { attach: true, deferDesktop: true, hostPlugins: true, claudeCodeFallback: false,
    codexProvider: false, resourceRoot: path.resolve(import.meta.dirname, '..') });
  const commands = [];
  const options = {
    executables: { cliPath: '/synthetic/codex', nodePath: '/synthetic/node' }, codexHome: path.join(f.root, 'synthetic'),
    openUrl: () => assert.fail('must not navigate after an unsuccessful marketplace query'),
    execute: async (_file, args) => {
      commands.push(args);
      if (args[1] === 'list') return { stdout: '{"installed":[],"available":[]}' };
      assert.deepEqual(args, ['plugin', 'marketplace', 'list', '--json']);
      throw Object.assign(new Error('NEVER_EXPORT_PRIVATE_COMMAND'), { code: 1,
        stderr: 'Error: failed to load marketplace(s):\n- `codex-co2-local-0123456789ab` at /NEVER_EXPORT_OLD_PATH: marketplace root does not contain a supported manifest\n' });
    },
  };
  f.service.dependencies.createHostHub = () => Object.assign(new EventEmitter(), { providers: () => [], close() {} });
  f.service.dependencies.ensureCodexAgentPlugin = config => ensureCodexAgentPlugin({ ...config, ...options });
  f.service.dependencies.attachDesktop = async config => {
    const launcher = await createDesktopAppLauncher({ ...config, ...options });
    const bridge = Object.assign(new EventEmitter(), { connected: false, close() {} });
    const connection = createDesktopAppConnection({ bridge, launcher });
    await connection.check();
    Object.defineProperty(connection, 'desktopInfo', { get: connection.getInfo });
    connection.listThreads = async () => [];
    return connection;
  };
  await f.service.start();
  await f.ownerOptions.listThreads({}, true);
  await f.service.pluginChecks.get('codex');
  await assert.rejects(f.ownerOptions.reconnectDesktop(), { code: 'DESKTOP_BRIDGE_OPERATION_FAILED' });
  assert.equal(f.service.pluginStatuses.get('codex'), 'failed');
  assert.equal(commands.filter(args => args[1] === 'marketplace').length, 2);
  assert.equal(commands.some(args => args.includes('add') || args.includes('remove')), false);
  const { runtimeDir } = f.service.p;
  await f.service.close();
  const restored = await openDiagnostics({ runtimeDir });
  t.after(() => restored.close());
  const raw = await fs.readFile((await restored.collect()).path, 'utf8');
  const report = JSON.parse(raw);
  const failures = report.events.filter(event => event.event === 'plugin-failure');
  assert.deepEqual(failures.map(e => [e.plugin, e.phase]), [['co2-agent', 'auto-install'], ['co2-desktop-bridge', 'installation']]);
  assert.equal(report.counts.byCode.DESKTOP_MARKETPLACE_MANIFEST_MISSING, 2);
  for (const event of failures) {
    assert.equal(event.operation, 'marketplace-list');
    assert.equal(event.reason, 'manifest-missing');
    assert.equal(event.marketplaceScope, 'other-co2');
    assert.equal(event.exitCode, 1);
    assert.ok(Number.isInteger(event.durationMs) && event.durationMs >= 0);
    assert.equal(event.issueCount, 1);
    assert.equal(event.missingManifests, 1);
  }
  for (const bytes of [raw, await fs.readFile(path.join(runtimeDir, 'diagnostics/events.json'), 'utf8')]) {
    assert.doesNotMatch(bytes, /NEVER_EXPORT|codex-co2-local-|supported manifest|0123456789ab/);
  }
});

test('Desktop lifecycle events notify every manager without resuming rooms or sending input', async t => {
  for (const deferred of [true, false]) {
    const f = await fixture(t); Object.assign(f.service.options, { attach: true, deferDesktop: deferred });
    const attachment = new EventEmitter(), notifications = []; let connected = true, reads = 0;
    let forkSupport = 'legacy';
    Object.defineProperty(attachment, 'desktopInfo', { get: () => ({ transport: 'desktop-app-tools', connected, forkSupport }) });
    Object.assign(attachment, { listThreads: async () => { reads++; return []; }, close: async () => {},
      reconnect: async () => { connected = true; attachment.emit('connected'); } });
    f.service.dependencies.attachDesktop = async () => attachment;
    const startOwner = f.service.dependencies.startOwner;
    f.service.dependencies.startOwner = async options => {
      const owner = await startOwner(options);
      owner.notifyDesktopChanged = () => notifications.push(options.getDesktopConnection());
      owner.restoreLanRooms = () => assert.fail('connection notification must not restore rooms');
      return owner;
    };
    await f.service.start();
    if (deferred) {
      await f.ownerOptions.listThreads();
      assert.equal(notifications.at(-1).connected, true, 'first lazy handshake notifies an already-open manager');
    }
    assert.equal(f.service.status.desktopForkSupport, 'legacy');
    forkSupport = 'native'; attachment.emit('state-changed');
    assert.equal(f.service.status.desktopForkSupport, 'native');
    assert.equal(notifications.at(-1).forkSupport, 'native');
    forkSupport = 'NEVER_EXPORT'; attachment.emit('state-changed');
    assert.equal(f.service.status.desktopForkSupport, null);
    forkSupport = 'native'; attachment.emit('state-changed');
    connected = false; attachment.emit('disconnected');
    assert.equal(f.service.status.desktopForkSupport, null);
    assert.equal(notifications.at(-1).connected, false);
    await f.service.reconnectDesktop();
    assert.equal(notifications.at(-1).connected, true, 'native reconnect uses the same manager notification');
    connected = false; attachment.emit('closed');
    assert.equal(notifications.at(-1).connected, false);
    assert.equal(reads, deferred ? 1 : 0);
    assert.deepEqual(f.calls, ['owner']);
    await f.service.close();
    for (const event of ['connected', 'disconnected', 'closed']) assert.equal(attachment.listenerCount(event), 0);
    const count = notifications.length; attachment.emit('connected'); assert.equal(notifications.length, count);
  }
});

test('named tunnel validates before starting resources and checks its configured hostname without a DNS grace period', { timeout: 6000 }, async t => {
  const f = await fixture(t);
  f.service.options.tunnelTokenFile = '/synthetic/token';
  await assert.rejects(f.service.start(), /requires --origin/);
  assert.deepEqual(f.calls, []);
  await assert.rejects(fs.stat(path.join(f.root, '.coop')), { code: 'ENOENT' });
  const g = await fixture(t);
  Object.assign(g.service.options, { tunnelTokenFile: '/synthetic/token', origin: 'https://synthetic.example', quickTunnelDnsGraceMs: 10000 });
  let tunnelOptions;
  const startTunnel = g.service.dependencies.startTunnel;
  g.service.dependencies.startTunnel = async (url, options) => { tunnelOptions = options; return startTunnel(url, options); };
  g.service.dependencies.checkHealth = async (_url, options) => {
    assert.equal(options.quickTunnel, undefined);
    assert.equal(options.onDnsFallback, undefined);
    return { ok: true };
  };
  await g.service.start(); await g.ownerOptions.ensureRelay();
  assert.equal(tunnelOptions.tokenFile, '/synthetic/token'); assert.equal(tunnelOptions.origin, 'https://synthetic.example');
  assert.equal(g.service.relayUrl, 'https://synthetic.example');
});

test('closing during stalled public health checks aborts readiness and cleans the tunnel and lease', async t => {
  const f = await fixture(t); await f.service.start();
  let entered;
  const checking = new Promise(resolve => { entered = resolve; });
  f.service.dependencies.checkHealth = async (_origin, { signal }) => {
    entered();
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return { ok: false };
  };
  const connecting = f.ownerOptions.ensureRelay();
  const rejected = assert.rejects(connecting, /abort|closed/i);
  await checking; await f.service.close(); await rejected;
  assert.ok(f.calls.includes('tunnel-close')); assert.ok(f.calls.includes('relay-close'));
  await assert.rejects(fs.stat(path.join(f.root, '.coop/sharing.lock')), { code: 'ENOENT' });
});

test('ongoing failure and manual checks preserve the tunnel and recover status; rebuilding is explicit and serialized', async t => {
  const f = await fixture(t); await f.service.start(); await f.ownerOptions.ensureRelay();
  let healthy = false;
  f.service.monitor.checkHealth = async () => ({ ok: healthy });
  for (let i = 0; i < 3; i++) await f.ownerOptions.checkConnection();
  assert.equal(f.service.connection.state, 'unavailable');
  assert.equal(f.counts.tunnel, 1); assert.ok(!f.calls.includes('revoke'));
  healthy = true; await f.ownerOptions.checkConnection();
  assert.equal(f.service.connection.state, 'online'); assert.equal(f.counts.tunnel, 1);
  await Promise.all([f.ownerOptions.rebuildRelay(), f.ownerOptions.rebuildRelay()]);
  assert.equal(f.counts.tunnel, 2); assert.equal(f.calls.filter(v => v === 'revoke').length, 1);
  assert.ok(f.calls.indexOf('revoke') < f.calls.indexOf('tunnel-close'));
});

test('a retired tunnel exit cannot revoke replacement rooms; an unexpected current exit requires re-sharing', async t => {
  const f = await fixture(t), children = [];
  f.service.dependencies.startTunnel = async () => {
    const child = new EventEmitter(); children.push(child); f.counts.tunnel++;
    return { child, url: 'https://synthetic.example', close: async () => child.emit('exit') };
  };
  await f.service.start(); await f.ownerOptions.ensureRelay(); await f.ownerOptions.rebuildRelay();
  assert.equal(f.service.connection.state, 'online');
  const revokes = f.calls.filter(v => v === 'revoke').length;
  children[0].emit('exit'); assert.equal(f.calls.filter(v => v === 'revoke').length, revokes);
  children[1].emit('exit', 23, 'SIGKILL'); assert.equal(f.calls.filter(v => v === 'revoke').length, revokes + 1);
  assert.equal(f.service.connection.state, 'stopped'); assert.equal(f.service.status.public, false);
  assert.equal(f.counts.tunnel, 2, 'a failed tunnel is not automatically replaced');
  const report = JSON.parse(await fs.readFile((await f.service.collectDiagnostics()).path));
  const exit = report.events.find(event => event.event === 'public-tunnel' && event.phase === 'stopped');
  assert.equal(exit.exitCode, 23); assert.equal(exit.signal, 'SIGKILL');
  assert.ok(report.events.some(event => event.event === 'public-tunnel' && event.operation === 'rebuild-relay'));
});

test('shutdown during a rebuild cannot create a replacement tunnel after cleanup', async t => {
  const f = await fixture(t); await f.service.start(); await f.ownerOptions.ensureRelay();
  let entered;
  const probing = new Promise(resolve => { entered = resolve; });
  f.service.monitor.checkHealth = (_url, { signal }) => new Promise(resolve => {
    entered(); signal.addEventListener('abort', () => resolve({ ok: false }), { once: true });
  });
  const check = f.ownerOptions.checkConnection(); await probing;
  const rebuild = f.ownerOptions.rebuildRelay(); const rejected = assert.rejects(rebuild, /closed/i);
  await f.service.close(); await check; await rejected;
  assert.equal(f.counts.tunnel, 1); assert.equal(f.service.status.phase, 'stopped');
});

test('recovery exists only with the running built-in relay and entry rebuild or exit cancels its requests', async t => {
  const f = await fixture(t);
  let relayRecovery;
  const startRelay = f.service.dependencies.startRelay;
  f.service.dependencies.startRelay = async options => { relayRecovery = options.recovery; return startRelay(options); };
  await f.service.start(); await f.ownerOptions.ensureRelay();
  const recovery = f.ownerOptions.recovery;
  assert.equal(relayRecovery, recovery);
  const create = () => {
    const origin = 'https://synthetic.example', roomId = randomUUID(), inviteToken = secret();
    recovery.registerRoom({ roomId, inviteToken, threadId: 'synthetic', origin, expiresAt: Date.now() + 3600000 });
    recovery.updateRoom(roomId, { state: 'revoked', endReason: 'expired' });
    const input = { roomId, inviteToken, requestId: randomUUID(), receiptToken: secret(), visitorToken: secret(), name: 'Synthetic' };
    assert.equal(recovery.request(input, origin).status, 'pending');
    return () => recovery.watch(input, origin).status;
  };
  const beforeRebuild = create();
  await f.ownerOptions.rebuildRelay();
  assert.equal(beforeRebuild(), 'unavailable');
  const beforeExit = create();
  await f.service.close();
  assert.equal(beforeExit(), 'unavailable');
  const external = new SharingService({ mode: 'host', relayUrl: 'https://synthetic.example' });
  const standalone = new SharingService({ mode: 'relay' });
  assert.equal(external.recovery, undefined); assert.equal(standalone.recovery, undefined);
  await external.close(); await standalone.close();
});

test('manager diagnostics export safe persisted errors and reveal only the generated file', async t => {
  const f = await fixture(t), revealed = [];
  f.service.dependencies.revealDiagnosticFile = async file => { revealed.push(file); return true; };
  await f.service.start();
  f.ownerOptions.onDiagnostic({ event: 'operation-failure', operation: 'share', code: 'DESKTOP_APP_INCOMPATIBLE',
    message: 'synthetic-private-content', threadId: 'synthetic-private-id', path: '/synthetic/private', inviteUrl: 'https://invalid/#k=synthetic-secret' });
  const result = await f.ownerOptions.collectDiagnostics();
  assert.equal(result.revealed, true);
  assert.equal(result.path, undefined);
  assert.match(result.fileName, /^Codex-Co2-diagnostics-\d{8}T\d{6}Z-[a-f0-9]{8}\.json$/);
  assert.deepEqual(revealed, [path.join(await fs.realpath(f.service.p.runtimeDir), 'diagnostics/exports', result.fileName)]);
  const report = JSON.parse(await fs.readFile(revealed[0], 'utf8'));
  assert.equal(report.counts.byCode.DESKTOP_APP_INCOMPATIBLE, 1);
  assert.equal(report.status.phase, 'ready');
  assert.equal(report.privacy.automaticUpload, false);
  assert.doesNotMatch(JSON.stringify(report), /synthetic-private|synthetic-secret|https:\/\//);
  f.service.dependencies.revealDiagnosticFile = async () => { throw new Error('private native failure'); };
  const saved = await f.ownerOptions.collectDiagnostics();
  assert.equal(saved.revealed, false);
  assert.ok(saved.fileName);
  assert.equal(f.service.status.phase, 'ready');
});
