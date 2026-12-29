import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { startOwner, secret } from '../lib/host.mjs';
import { startRelay } from '../lib/relay.mjs';
import { createLoopbackConnection } from '../lib/host-loopback.mjs';
import { withHostProviders } from '../lib/host-sources.mjs';
import { CODEX_CAPABILITIES, CODEX_PROVIDER } from '../lib/codex-provider.mjs';
const until = async fn => { for (let i = 0; i < 300; i++) { if (fn()) return; await delay(10); } throw new Error('owner timeout'); };

test('language resources are fixed local assets and never initialize a backend or public access', async t => {
  const owner = await startOwner({ ownerDir: new URL('../owner', import.meta.url).pathname, registrationSecret: secret(),
    rpcFactory: () => { throw new Error('Static assets must not connect to a backend'); },
    ensureRelay: () => { throw new Error('Static assets must not initialize public access'); } });
  t.after(() => owner.close());
  for (const route of ['/i18n.js', '/locales.json']) {
    const response = await fetch(owner.baseUrl + route);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.ok(response.headers.get('content-security-policy').includes("default-src 'self'"));
    const source = await response.text();
    assert.ok(!source.includes(new URL(owner.url).hash));
  }
  for (const route of ['/locales.json/extra', '/i18n.js?path=auth.json', '/owner/locales.json']) {
    assert.equal((await fetch(owner.baseUrl + route)).status, 404);
  }
  assert.equal(owner.rooms.size, 0);
});

test('about metadata needs manager authentication and its icon exposes no update execution route', async t => {
  let backendCalls = 0;
  const owner = await startOwner({ ownerDir: new URL('../owner', import.meta.url).pathname, registrationSecret: secret(),
    rpcFactory: () => { backendCalls++; throw new Error('About must not connect to a backend'); },
    ensureRelay: () => { throw new Error('About must not open public access'); } });
  t.after(() => owner.close());
  const icon = await fetch(owner.baseUrl + '/app-icon.png');
  assert.equal(icon.status, 200); assert.equal(icon.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await icon.arrayBuffer()).subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  for (const route of ['/app-icon.png/extra', '/updates', '/updates/install', '/macos/release.json']) {
    assert.equal((await fetch(owner.baseUrl + route)).status, 404);
  }
  const denied = new WebSocket(owner.baseUrl.replace('http:', 'ws:') + '/owner', { origin: owner.baseUrl });
  const deniedMessages = []; denied.on('message', bytes => deniedMessages.push(bytes));
  await once(denied, 'open'); const closed = once(denied, 'close');
  denied.send(JSON.stringify({ type: 'auth', token: 'synthetic-invalid' }));
  assert.equal((await closed)[0], 1008); assert.equal(deniedMessages.length, 0);

  const local = new WebSocket(owner.baseUrl.replace('http:', 'ws:') + '/owner', { origin: owner.baseUrl });
  t.after(() => local.terminate()); await once(local, 'open');
  const message = once(local, 'message');
  local.send(JSON.stringify({ type: 'auth', token: new URLSearchParams(new URL(owner.url).hash.slice(1)).get('owner') }));
  const state = JSON.parse((await message)[0]);
  assert.equal(state.type, 'state'); assert.match(state.appInfo.version, /^\d+\.\d+\.\d+$/);
  assert.equal(state.appInfo.channel, 'source'); assert.equal(state.appInfo.build, null); assert.equal(state.appInfo.canUpdate, false);
  assert.equal(backendCalls, 0); assert.equal(owner.rooms.size, 0);
});

test('invalid requests never start a tunnel; revoke-all cancels pending shares; a retry cannot duplicate a pending thread', async t => {
  let finish, starts = 0, rpcCalls = 0;
  const owner = await startOwner({ socketPath: 'synthetic', ownerDir: new URL('../owner', import.meta.url).pathname,
    registrationSecret: secret(), ensureRelay: () => { starts++; return new Promise(resolve => { finish = resolve; }); },
    rpcFactory: async () => { rpcCalls++; throw new Error('Must not create a room after revoke'); } });
  t.after(() => owner.close());
  const ws = new WebSocket(owner.baseUrl.replace('http:', 'ws:') + '/owner', { origin: owner.baseUrl });
  t.after(() => ws.terminate()); const messages = [];
  ws.on('message', bytes => messages.push(JSON.parse(bytes)));
  await once(ws, 'open');
  const send = message => ws.send(JSON.stringify(message));
  send({ type: 'auth', token: new URLSearchParams(new URL(owner.url).hash.slice(1)).get('owner') });
  await until(() => messages.some(m => m.type === 'state'));
  send({ type: 'share', threadId: 'synthetic', ownerName: '' });
  await until(() => messages.some(m => m.type === 'error')); assert.equal(starts, 0);
  send({ type: 'share', threadId: 'synthetic', ownerName: 'A' });
  await until(() => starts === 1);
  send({ type: 'share', threadId: 'synthetic', ownerName: 'A' });
  await delay(20); assert.equal(starts, 1);
  owner.revokeAll(); finish('https://synthetic.example');
  await until(() => messages.some(m => m.message?.includes('取消')));
  assert.equal(owner.rooms.size, 0); assert.equal(rpcCalls, 0);
});

test('attached selection lookup cannot race two invitations for the same daily thread', async t => {
  let lookupResolve, relayResolve, starts = 0;
  const lookup = new Promise(resolve => { lookupResolve = resolve; });
  const owner = await startOwner({ ownerDir: new URL('../owner', import.meta.url).pathname, registrationSecret: secret(), attached: true,
    listThreads: () => lookup, ensureRelay: () => { starts++; return new Promise(resolve => { relayResolve = resolve; }); } });
  t.after(() => owner.close());
  const ws = new WebSocket(owner.baseUrl.replace('http:', 'ws:') + '/owner', { origin: owner.baseUrl });
  t.after(() => ws.terminate()); const messages = []; ws.on('message', bytes => messages.push(JSON.parse(bytes)));
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'auth', token: new URLSearchParams(new URL(owner.url).hash.slice(1)).get('owner') }));
  await until(() => messages.some(m => m.type === 'state'));
  for (let i = 0; i < 2; i++) ws.send(JSON.stringify({ type: 'share', threadId: 'selected', ownerName: 'A' }));
  await delay(20); lookupResolve([{ id: 'selected' }]);
  await until(() => messages.some(m => m.type === 'error') && starts === 1);
  assert.equal(starts, 1); owner.revokeAll(); relayResolve('https://synthetic.example');
  await until(() => messages.some(m => m.message?.includes('取消')));
  assert.equal(owner.rooms.size, 0);
});

test('catalog selection precedes public resources; revoke while opening a chat prevents invitation creation', async t => {
  let resolveSelection, selections = [], starts = 0;
  const owner = await startOwner({ ownerDir: new URL('../owner', import.meta.url).pathname, registrationSecret: secret(), attached: true,
    listThreads: async () => ({ threads: [{ id: 'selected', name: 'Synthetic' }], nextCursor: null, total: 1 }),
    selectThread: async (id, options) => {
      selections.push({ id, options });
      if (id !== 'selected') throw new Error('Not in catalog');
      await new Promise(resolve => { resolveSelection = resolve; });
    }, ensureRelay: async () => { starts++; throw new Error('Must not start'); } });
  t.after(() => owner.close());
  const ws = new WebSocket(owner.baseUrl.replace('http:', 'ws:') + '/owner', { origin: owner.baseUrl });
  t.after(() => ws.terminate()); const messages = []; ws.on('message', bytes => messages.push(JSON.parse(bytes)));
  await once(ws, 'open');
  const send = m => ws.send(JSON.stringify(m));
  send({ type: 'auth', token: new URLSearchParams(new URL(owner.url).hash.slice(1)).get('owner') });
  await until(() => messages.some(m => m.type === 'state'));
  send({ type: 'share', threadId: 'foreign', ownerName: 'A' });
  await until(() => messages.some(m => m.message === 'Not in catalog')); assert.equal(starts, 0);
  send({ type: 'share', threadId: 'selected', ownerName: 'A' }); await until(() => resolveSelection);
  owner.revokeAll(); resolveSelection();
  await until(() => messages.some(m => m.message?.includes('取消')));
  assert.equal(starts, 0); assert.equal(owner.rooms.size, 0);
  assert.equal(selections.at(-1).id, 'selected');
  assert.equal(selections.at(-1).options.activate, false);
  assert.equal(selections.at(-1).options.loadIfNeeded, true);
  assert.equal(selections.at(-1).options.canContinue(), false);
});

test('owner lookup failure preserves its actionable message and structural diagnostic without starting public access', async t => {
  const diagnostics = []; let starts = 0;
  const message = '此会话尚未在 Codex 中加载。';
  const owner = await startOwner({ ownerDir: new URL('../owner', import.meta.url).pathname, registrationSecret: secret(),
    selectThread: async () => { throw Object.assign(new Error(message), { code: 'DESKTOP_NO_OWNER', method: 'thread-owner-discovery', phase: 'routing', elapsedMs: 10020, privateText: 'never-log-this' }); },
    ensureRelay: async () => { starts++; throw new Error('Must not start'); }, onDiagnostic: event => diagnostics.push(event) });
  t.after(() => owner.close());
  const ws = new WebSocket(owner.baseUrl.replace('http:', 'ws:') + '/owner', { origin: owner.baseUrl });
  t.after(() => ws.terminate()); const messages = [];
  ws.on('message', bytes => messages.push(JSON.parse(bytes)));
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'auth', token: new URLSearchParams(new URL(owner.url).hash.slice(1)).get('owner') }));
  await until(() => messages.some(m => m.type === 'state'));
  ws.send(JSON.stringify({ type: 'share', threadId: 'selected', ownerName: 'A' }));
  await until(() => messages.some(m => m.type === 'error'));
  assert.equal(messages.find(m => m.type === 'error').message, message);
  assert.deepEqual(diagnostics, [
    { event: 'share-lifecycle', operation: 'share', phase: 'starting' },
    { event: 'share-lifecycle', operation: 'share', phase: 'failed' },
    { event: 'desktop-ipc-failure', operation: 'share', code: 'DESKTOP_NO_OWNER', method: 'thread-owner-discovery', phase: 'routing', elapsedMs: 10020 },
  ]);
  assert.equal(starts, 0); assert.equal(owner.rooms.size, 0);
  assert.ok(!JSON.stringify({ messages, diagnostics }).includes('never-log-this'));
});

const providerThreadId = '019b0000-0000-7000-8000-000000000049';

async function providerManager(t, { beforeOpen, beforeClose, beforeRelay } = {}) {
  const events = [], live = new Set(), saved = new Map();
  const connection = createLoopbackConnection({ provider: CODEX_PROVIDER, capabilities: CODEX_CAPABILITIES,
    handlers: {
      async openSession(id, { focus, loadIfNeeded }) {
        assert.equal(focus, false, 'sharing must never request foreground navigation');
        events.push(loadIfNeeded ? 'open:load-if-needed' : 'open:quiet');
        await beforeOpen?.();
        live.add(id);
        return { title: 'Selected Codex test session' };
      },
      async closeSession(id) {
        events.push('close');
        await beforeClose?.();
        live.delete(id);
      },
      readSession(id) {
        assert.ok(live.has(id), 'the room must own an open provider session');
        return { title: 'Selected Codex test session', status: 'idle', turns: [] };
      },
    } });
  const base = withHostProviders({}, { providers: () => [connection] });
  const registrationSecret = secret();
  const relay = await startRelay({ registrationSecret });
  const owner = await startOwner({ registrationSecret, selectThread: base.selectThread,
    ownerDir: new URL('../owner', import.meta.url).pathname,
    history: { list: () => [...saved.values()], remember: entry => saved.set(entry.threadId, entry), flush: async () => {} },
    ensureRelay: async () => {
      events.push('relay');
      await beforeRelay?.();
      return relay.url;
    },
  });
  const ws = new WebSocket(owner.baseUrl.replace('http:', 'ws:') + '/owner', { origin: owner.baseUrl });
  const received = [];
  t.after(async () => { ws.terminate(); await owner.close(); connection.close(); await relay.close(); });
  ws.on('message', bytes => received.push(JSON.parse(bytes)));
  await once(ws, 'open');
  const send = message => ws.send(JSON.stringify(message));
  send({ type: 'auth', token: new URLSearchParams(new URL(owner.url).hash.slice(1)).get('owner') });
  await until(() => received.some(message => message.type === 'state'));
  const share = (type = 'share') => send({ type, threadId: providerThreadId, ownerName: 'Owner' });
  let consumed = 0;
  const result = async () => {
    const lookup = () => received.slice(consumed).find(message => ['share-result', 'error'].includes(message.type));
    await until(lookup);
    const message = lookup();
    consumed = received.indexOf(message) + 1;
    return message;
  };
  return { connection, events, live, owner, share, result };
}

test('a provider catalog rejection happens before the relay and removes its failed-open listeners', async t => {
  const failure = '会话已归档或不在当前 Codex 索引中，请刷新列表';
  const control = await providerManager(t, { beforeOpen: () => { throw new Error(failure); } });
  const listeners = () => ['notification', 'closed'].map(name => control.connection.listenerCount(name));
  const before = listeners();
  control.share();
  assert.equal((await control.result()).message, failure);
  assert.deepEqual(control.events, ['open:load-if-needed']);
  assert.deepEqual(listeners(), before);
  assert.equal(control.live.size, 0);
  assert.equal(control.owner.rooms.size, 0);
});

test('an abandoned provider open and a failed relay release only the unused session before retry', async t => {
  const opening = Promise.withResolvers();
  let delayOpen = true, failRelay = false;
  const control = await providerManager(t, {
    beforeOpen: () => delayOpen ? opening.promise : undefined,
    beforeRelay: () => { if (failRelay) throw new Error('Synthetic relay startup failure'); },
  });
  t.after(() => opening.resolve());
  control.share();
  await until(() => control.events.includes('open:load-if-needed'));
  control.owner.revokeAll(); opening.resolve();
  assert.match((await control.result()).message, /取消/);
  assert.deepEqual(control.events, ['open:load-if-needed', 'close']);
  assert.equal(control.live.size, 0);
  delayOpen = false; failRelay = true;
  control.share();
  assert.equal((await control.result()).message, 'Synthetic relay startup failure');
  assert.deepEqual(control.events, ['open:load-if-needed', 'close', 'open:load-if-needed', 'relay', 'close']);
  assert.equal(control.live.size, 0);
  assert.equal(control.owner.rooms.size, 0);
  failRelay = false;
  control.share();
  const { roomId } = await control.result();
  assert.ok(control.owner.rooms.get(roomId));
  assert.deepEqual(control.events.slice(-2), ['open:load-if-needed', 'relay']);
  assert.deepEqual([...control.live], [providerThreadId]);
});

test('a provider re-share waits for the previous session close and opens without focus', async t => {
  const closing = Promise.withResolvers();
  let delayClose = true;
  const control = await providerManager(t, { beforeClose: () => delayClose ? closing.promise : undefined });
  t.after(() => closing.resolve());
  control.share();
  const { roomId } = await control.result();
  const room = control.owner.rooms.get(roomId);
  assert.ok(room);
  room.state = 'offline';
  const before = [...control.events];
  control.share('reshare');
  await until(() => control.events.includes('close'));
  assert.deepEqual(control.events, [...before, 'close']);
  control.share('reshare');
  assert.match((await control.result()).message, /等待/);
  delayClose = false; closing.resolve();
  const restored = await control.result();
  assert.notEqual(restored.roomId, roomId);
  assert.ok(control.owner.rooms.get(restored.roomId));
  assert.deepEqual(control.events, ['open:load-if-needed', 'relay', 'close', 'open:quiet', 'relay']);
  assert.deepEqual([...control.live], [providerThreadId]);
});

test('diagnostic collection requires local manager authentication and returns no runtime paths', async t => {
  let collections = 0;
  const diagnostics = [];
  const fileName = 'Codex-Co2-diagnostics-20261205T010203Z-1234abcd.json';
  const owner = await startOwner({ ownerDir: new URL('../owner', import.meta.url).pathname, registrationSecret: secret(),
    onDiagnostic: event => diagnostics.push(event), collectDiagnostics: async () => {
      collections++;
      if (collections === 2) throw new Error('/synthetic/private/location secret');
      return { fileName, eventCount: 3, revealed: true, path: '/synthetic/private/export.json' };
    } });
  t.after(() => owner.close());
  const denied = new WebSocket(owner.baseUrl.replace('http:', 'ws:') + '/owner', { origin: owner.baseUrl });
  await once(denied, 'open');
  const deniedClose = once(denied, 'close'); denied.send(JSON.stringify({ type: 'collect-diagnostics', requestId: 1 }));
  assert.equal((await deniedClose)[0], 1008); assert.equal(collections, 0);
  const ws = new WebSocket(owner.baseUrl.replace('http:', 'ws:') + '/owner', { origin: owner.baseUrl });
  t.after(() => ws.terminate()); const messages = []; ws.on('message', bytes => messages.push(JSON.parse(bytes)));
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'auth', token: new URLSearchParams(new URL(owner.url).hash.slice(1)).get('owner') }));
  await until(() => messages.some(m => m.type === 'state'));
  ws.send(JSON.stringify({ type: 'collect-diagnostics', requestId: 1, path: '/cannot-select-a-path' }));
  await until(() => messages.some(m => m.type === 'error')); assert.equal(collections, 0);
  ws.send(JSON.stringify({ type: 'collect-diagnostics', requestId: 2 }));
  await until(() => messages.some(m => m.type === 'diagnostics-result'));
  assert.deepEqual(messages.find(m => m.type === 'diagnostics-result'), { type: 'diagnostics-result', requestId: 2, fileName, eventCount: 3, revealed: true });
  ws.send(JSON.stringify({ type: 'collect-diagnostics', requestId: 3 }));
  await until(() => messages.some(m => m.type === 'error' && m.requestId === 3));
  assert.equal(diagnostics.at(-1).code, 'DIAGNOSTICS_EXPORT_FAILED');
  assert.doesNotMatch(JSON.stringify({ messages, diagnostics }), /synthetic\/private|cannot-select-a-path|secret/);
});

test('bridge upgrade errors preserve their specific code for the authenticated manager and diagnostics', async t => {
  const diagnostics = [];
  const owner = await startOwner({ ownerDir: new URL('../owner', import.meta.url).pathname, registrationSecret: secret(),
    onDiagnostic: event => diagnostics.push(event), reconnectDesktop: async () => {
      throw Object.assign(new Error('桥接插件更新未完成，请重试。'), { code: 'DESKTOP_BRIDGE_UPDATE_FAILED', privateText: 'NEVER_LOG_UPGRADE_DETAILS' });
    } });
  t.after(() => owner.close());
  const ws = new WebSocket(owner.baseUrl.replace('http:', 'ws:') + '/owner', { origin: owner.baseUrl });
  t.after(() => ws.terminate()); const messages = []; ws.on('message', bytes => messages.push(JSON.parse(bytes)));
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'auth', token: new URLSearchParams(new URL(owner.url).hash.slice(1)).get('owner') }));
  await until(() => messages.some(m => m.type === 'state'));
  ws.send(JSON.stringify({ type: 'reconnect-desktop' }));
  await until(() => messages.some(m => m.type === 'error'));
  assert.equal(messages.find(m => m.type === 'error').code, 'DESKTOP_BRIDGE_UPDATE_FAILED');
  assert.deepEqual(diagnostics, [{ event: 'operation-failure', operation: 'reconnect-desktop', code: 'DESKTOP_BRIDGE_UPDATE_FAILED' }]);
  assert.doesNotMatch(JSON.stringify({ messages, diagnostics }), /NEVER_LOG_UPGRADE_DETAILS/);
});

test('manager retries require an explicit flag to open the bridge and report actual connection state', async t => {
  const calls = [];
  let state = 'retrying';
  const owner = await startOwner({ ownerDir: new URL('../owner', import.meta.url).pathname, registrationSecret: secret(),
    getDesktopConnection: () => ({ transport: 'desktop-app-tools', connected: false, state }),
    reconnectDesktop: async intent => { calls.push(intent); return intent.openBridge; } });
  t.after(() => owner.close());
  const ws = new WebSocket(owner.baseUrl.replace('http:', 'ws:') + '/owner', { origin: owner.baseUrl });
  t.after(() => ws.terminate());
  const messages = [];
  ws.on('message', bytes => messages.push(JSON.parse(bytes)));
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'auth', token: new URLSearchParams(new URL(owner.url).hash.slice(1)).get('owner') }));
  await until(() => messages.some(m => m.type === 'state'));
  const results = () => messages.filter(m => m.type === 'desktop-result');
  ws.send(JSON.stringify({ type: 'reconnect-desktop', openBridge: 'true' }));
  await until(() => messages.some(m => m.type === 'error'));
  assert.equal(calls.length, 0);
  ws.send(JSON.stringify({ type: 'reconnect-desktop' }));
  await until(() => results().length === 1);
  assert.equal(results()[0].connected, false);
  ws.send(JSON.stringify({ type: 'reconnect-desktop', openBridge: true }));
  await until(() => messages.filter(m => m.type === 'error').length === 2);
  assert.equal(calls.length, 1);
  state = 'connect-required';
  ws.send(JSON.stringify({ type: 'reconnect-desktop', openBridge: true }));
  await until(() => results().length === 2);
  assert.equal(results()[1].connected, true);
  const returnThreadId = '00000000-0000-4000-8000-000000000001';
  ws.send(JSON.stringify({ type: 'reconnect-desktop', returnThreadId }));
  ws.send(JSON.stringify({ type: 'reconnect-desktop', openBridge: true, returnThreadId: 'codex://threads/other' }));
  await until(() => messages.filter(m => m.type === 'error').length === 4);
  ws.send(JSON.stringify({ type: 'reconnect-desktop', openBridge: true, returnThreadId }));
  await until(() => results().length === 3);
  assert.deepEqual(calls, [{ openBridge: false }, { openBridge: true }, { openBridge: true, returnThreadId }]);
});
