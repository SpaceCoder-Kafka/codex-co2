import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket, { WebSocketServer } from 'ws';
import { startOwner, secret } from '../lib/host.mjs';
import { startRelay } from '../lib/relay.mjs';
import { openShareHistory } from '../lib/share-history.mjs';

async function until(predicate) {
  for (let i = 0; i < 300; i++) { const result = predicate(); if (result) return result; await delay(10); }
  throw new Error('Synthetic owner lifecycle timed out');
}
class Rpc extends EventEmitter {
  async request(method, params) {
    assert.ok(['thread/read', 'thread/resume'].includes(method), 'Lifecycle changes must not send Agent input');
    return { thread: { id: params.threadId, name: 'Synthetic lifecycle', status: { type: 'idle' }, turns: [] } };
  }
  close() {}
}
async function manager(t, owner, authenticate = true) {
  const ws = new WebSocket(owner.baseUrl.replace('http:', 'ws:') + '/owner', { origin: owner.baseUrl });
  const messages = [];
  ws.on('message', bytes => messages.push(JSON.parse(bytes))); ws.on('error', () => {});
  t.after(() => ws.terminate()); await once(ws, 'open');
  const send = message => ws.send(JSON.stringify(message));
  if (authenticate) {
    send({ type: 'auth', token: new URLSearchParams(new URL(owner.url).hash.slice(1)).get('owner') });
    await until(() => messages.some(m => m.type === 'state'));
  }
  const state = () => messages.findLast(m => m.type === 'state');
  const share = async (threadId, type = 'share') => {
    const offset = messages.length; send({ type, threadId });
    const result = await until(() => messages.slice(offset).find(m => m.type === 'share-result' || m.type === 'error'));
    assert.equal(result.type, 'share-result', result.message);
    return owner.rooms.get(result.roomId);
  };
  return { ws, messages, send, state, share };
}
async function fixture(t, { selectThread, onDiagnostic, ensureRelay } = {}) {
  const dir = await fs.mkdtemp('/tmp/co2-owner-lifecycle-');
  const registrationSecret = secret(), relay = await startRelay({ registrationSecret });
  const history = await openShareHistory(path.join(dir, 'history.json'));
  const owner = await startOwner({ relayUrl: relay.url, registrationSecret, history, selectThread, onDiagnostic,
    ensureRelay: ensureRelay ? () => ensureRelay(relay) : undefined, connection: { state: 'local' },
    rpcFactory: async () => new Rpc(), ownerDir: new URL('../owner', import.meta.url).pathname });
  t.after(async () => { await owner.close(); await relay.close(); await history.flush(); await fs.rm(dir, { recursive: true, force: true }); });
  return { owner, history, relay };
}

test('new and history shares stay in the manager; only new shares may load a missing session', async t => {
  const selections = [], diagnostics = [];
  const { owner } = await fixture(t, { onDiagnostic: event => diagnostics.push(event),
    selectThread: async (id, { activate, loadIfNeeded }) => { selections.push({ id, activate, loadIfNeeded }); } });
  const local = await manager(t, owner);
  const original = await local.share('synthetic-thread');
  original.close();
  const restored = await local.share('synthetic-thread', 'reshare');
  assert.notEqual(restored.roomId, original.roomId);
  assert.deepEqual(selections, [
    { id: 'synthetic-thread', activate: false, loadIfNeeded: true },
    { id: 'synthetic-thread', activate: false, loadIfNeeded: false },
  ]);
  assert.deepEqual(diagnostics.filter(event => event.event === 'share-lifecycle'), [
    { event: 'share-lifecycle', operation: 'share', phase: 'starting' },
    { event: 'share-lifecycle', operation: 'share', phase: 'ready' },
    { event: 'share-lifecycle', operation: 'reshare', phase: 'starting' },
    { event: 'share-lifecycle', operation: 'reshare', phase: 'ready' },
  ]);
});

test('a room WebSocket interruption after the first share is distinct from healthy HTTP and retains its invitation', async t => {
  const diagnostics = []; let relaySelections = 0;
  const { owner, relay } = await fixture(t, { onDiagnostic: event => diagnostics.push(event),
    ensureRelay: current => { relaySelections++; return current.url; } });
  const local = await manager(t, owner), room = await local.share('synthetic-first-share');
  const invitation = room.view().inviteUrl, roomId = room.roomId, previous = room.ws;
  assert.equal((await fetch(relay.url + '/health')).status, 200);
  previous.emit('error', Object.assign(new Error('Synthetic private transport detail'), { code: 'SyntheticSecretCode' }));
  previous.close(1012, 'Synthetic private close reason');
  await until(() => room.state === 'offline');
  assert.equal((await fetch(relay.url + '/health')).status, 200);
  assert.equal(local.state().connection.state, 'local');
  assert.equal(room.closed, false);
  await until(() => room.state === 'online');
  assert.equal(room.roomId, roomId);
  assert.equal(room.view().inviteUrl, invitation);
  assert.equal(relaySelections, 1, 'a room reconnect must not recreate the public entry');
  const connections = diagnostics.filter(event => event.kind === 'room-connection');
  assert.deepEqual(connections.filter(event => event.state).map(event => event.state),
    ['connecting', 'online', 'offline', 'connecting', 'online']);
  assert.equal(connections.find(event => event.state === 'offline').closeCode, 1012);
  assert.equal(connections.find(event => event.phase === 'connect').code, 'UNKNOWN_ERROR');
  assert.equal(JSON.stringify(connections).includes('Synthetic private'), false);
  assert.equal(JSON.stringify(connections).includes('SyntheticSecretCode'), false);
  const before = connections.length;
  previous.emit('error', new Error('Synthetic private retired error'));
  previous.emit('close', 1006, Buffer.from('Synthetic private retired close reason'));
  assert.equal(diagnostics.filter(event => event.kind === 'room-connection').length, before);
});

test('failed sharing and heartbeat expiry have structural diagnostics, and observer failures cannot stop sharing', async t => {
  const diagnostics = [];
  const { owner } = await fixture(t, { onDiagnostic: event => diagnostics.push(event),
    selectThread: async id => { if (id === 'unavailable') throw new Error('Synthetic private selection failure'); } });
  const local = await manager(t, owner), offset = local.messages.length;
  local.send({ type: 'share', threadId: 'unavailable' });
  await until(() => local.messages.slice(offset).find(message => message.type === 'error'));
  assert.deepEqual(diagnostics.filter(event => event.event === 'share-lifecycle'), [
    { event: 'share-lifecycle', operation: 'share', phase: 'starting' },
    { event: 'share-lifecycle', operation: 'share', phase: 'failed' },
  ]);
  const room = await local.share('synthetic-heartbeat');
  room.checkConnection(room.lastHeartbeat + 75001);
  await until(() => room.state === 'offline');
  clearTimeout(room.reconnect);
  assert.ok(diagnostics.some(event => event.kind === 'room-connection' && event.phase === 'deadline' && event.code === 'ETIMEDOUT'));
  assert.equal(JSON.stringify(diagnostics).includes('Synthetic private selection failure'), false);
  room.close();
  const before = diagnostics.length;
  room.ws.emit('error', new Error('Synthetic private closed error'));
  room.ws.emit('close', 1006);
  assert.equal(diagnostics.length, before);
  const isolated = await fixture(t, { onDiagnostic: () => { throw new Error('Synthetic unavailable observer'); } });
  const isolatedManager = await manager(t, isolated.owner);
  assert.equal((await isolatedManager.share('synthetic-observer-failure')).state, 'online');
});

test('an initial relay registration refusal records failed sharing without a ready event or remote error details', async t => {
  const server = http.createServer(), sockets = new WebSocketServer({ server });
  t.after(async () => {
    for (const ws of sockets.clients) ws.terminate();
    sockets.close();
    await new Promise(resolve => server.close(resolve));
  });
  sockets.on('connection', ws => {
    ws.once('message', bytes => {
      assert.equal(JSON.parse(bytes).type, 'register');
      ws.send(JSON.stringify({ type: 'registration-rejected', message: 'Synthetic private remote error' }));
      ws.close(1008, 'Synthetic private remote close reason');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const refusedOrigin = `http://127.0.0.1:${server.address().port}`, diagnostics = [];
  const { owner } = await fixture(t, { onDiagnostic: event => diagnostics.push(event), ensureRelay: () => refusedOrigin });
  const local = await manager(t, owner), offset = local.messages.length;
  local.send({ type: 'share', threadId: 'synthetic-first-refused-share' });
  await until(() => local.messages.slice(offset).find(message => message.type === 'error' && message.operation === 'share'));
  assert.deepEqual(diagnostics.filter(event => event.event === 'share-lifecycle'), [
    { event: 'share-lifecycle', operation: 'share', phase: 'starting' },
    { event: 'share-lifecycle', operation: 'share', phase: 'failed' },
  ]);
  const connections = diagnostics.filter(event => event.kind === 'room-connection');
  assert.deepEqual(connections.filter(event => event.state).map(event => event.state), ['connecting', 'offline']);
  assert.equal(connections.find(event => event.state === 'offline').code, 'RELAY_REGISTRATION_REJECTED');
  assert.equal(owner.rooms.size, 0);
  assert.equal(JSON.stringify(diagnostics).includes('Synthetic private'), false);
  assert.equal(JSON.stringify(diagnostics).includes(refusedOrigin), false);
});

test('owner state sorts newest shares first, breaks equal times by reverse creation order, and keeps reconnects stable', async t => {
  const { owner } = await fixture(t), local = await manager(t, owner);
  const first = await local.share('first'), second = await local.share('second');
  first.startedAt = Date.now() - 2000; second.startedAt = first.startedAt + 1000;
  owner.setConnection({ state: 'local' });
  await until(() => local.state().rooms[0]?.startedAt === second.startedAt);
  assert.deepEqual(local.state().rooms.map(r => r.threadId), ['second', 'first']);
  second.startedAt = first.startedAt; owner.setConnection({ state: 'local' });
  await until(() => local.state().rooms.every(r => r.startedAt === first.startedAt));
  assert.deepEqual(local.state().rooms.map(r => r.threadId), ['second', 'first']);
  const invite = first.view().inviteUrl;
  first.ws.terminate(); await until(() => first.state === 'offline'); clearTimeout(first.reconnect);
  await first.connect(); await until(() => local.state().rooms.find(r => r.roomId === first.roomId)?.state === 'online');
  assert.equal(first.view().inviteUrl, invite);
  assert.deepEqual(local.state().rooms.map(r => r.threadId), ['second', 'first']);
  first.close({ reason: 'expired' });
  const replacement = await local.share('first', 'reshare');
  assert.notEqual(replacement.roomId, first.roomId);
  assert.equal(local.state().rooms[0].roomId, replacement.roomId);
});

test('acknowledging an expired share removes its card and attention across managers and refresh, retaining re-share history', async t => {
  const { owner, history } = await fixture(t), local = await manager(t, owner), other = await manager(t, owner);
  const room = await local.share('expired'); room.close({ reason: 'expired' });
  await until(() => other.state().attention.some(item => item.roomId === room.roomId));
  local.send({ type: 'dismiss-room', roomId: room.roomId });
  await until(() => !local.state().rooms.some(r => r.roomId === room.roomId) && !other.state().rooms.some(r => r.roomId === room.roomId));
  assert.equal(local.state().attention.some(item => item.roomId === room.roomId), false);
  assert.equal(other.state().attention.some(item => item.roomId === room.roomId), false);
  assert.equal(history.list().some(entry => entry.threadId === 'expired'), true);
  const refreshed = await manager(t, owner);
  assert.equal(refreshed.state().rooms.length, 0);
  assert.equal(refreshed.state().history.some(entry => entry.threadId === 'expired'), true);
  const offset = other.messages.length;
  other.send({ type: 'dismiss-room', roomId: room.roomId });
  await until(() => other.messages.slice(offset).some(m => m.type === 'state'));
  assert.equal(other.messages.slice(offset).some(m => m.type === 'error'), false);
  assert.equal((await refreshed.share('expired', 'reshare')).closed, false);
});

test('dismissal cannot stop online, connecting or offline rooms, and requires local-manager authentication', async t => {
  const { owner } = await fixture(t), local = await manager(t, owner), room = await local.share('active');
  for (const state of ['online', 'connecting', 'offline']) {
    room.state = state;
    const offset = local.messages.length;
    local.send({ type: 'dismiss-room', roomId: room.roomId });
    await until(() => local.messages.slice(offset).some(m => m.type === 'error' && m.operation === 'dismiss-room'));
    assert.equal(owner.rooms.has(room.roomId), true); assert.equal(room.closed, false);
  }
  room.state = 'online';
  const stranger = await manager(t, owner, false), closed = once(stranger.ws, 'close');
  stranger.send({ type: 'dismiss-room', roomId: room.roomId });
  assert.equal((await closed)[0], 1008);
  assert.equal(owner.rooms.has(room.roomId), true); assert.equal(room.closed, false);
});
