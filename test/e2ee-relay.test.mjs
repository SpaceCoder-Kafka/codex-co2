import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { SharedRoom, secret } from '../lib/host.mjs';
import { startRelay } from '../lib/relay.mjs';
import { e2ee } from '../lib/e2ee.mjs';
import { GuestPermissions } from '../lib/guest-permissions.mjs';
import { sealedGuest } from './helpers/e2ee-peers.mjs';

// Synthetic transcript only. These tests check what the relay can observe;
// they say nothing about a real browser, a real Desktop or a public network.
const PRIVATE_TITLE = 'Synthetic private title 机密标题';
const PRIVATE_REPLY = 'Synthetic private reply 机密回复';
const PRIVATE_PROPOSAL = 'Synthetic private proposal 机密建议';
const PRIVATE_NAME = 'Private visitor 机密访客';

const until = async predicate => {
  for (let i = 0; i < 400; i++) { const value = predicate(); if (value) return value; await delay(5); }
  throw new Error('Synthetic E2EE scenario timed out');
};
class Rpc extends EventEmitter {
  calls = [];
  async request(method, params) {
    if (method === 'turn/start') { this.calls.push(params); return { turn: { id: randomUUID() } }; }
    return { thread: { id: params.threadId, name: PRIVATE_TITLE, status: { type: 'idle' }, turns: [{ id: 'turn', status: 'completed', items: [
      { id: 'user', type: 'userMessage', content: [{ type: 'text', text: 'Synthetic opening' }] },
      { id: 'reply', type: 'agentMessage', text: PRIVATE_REPLY }] }] } };
  }
  close() {}
}

async function fixture(t) {
  const registrationSecret = secret(), relay = await startRelay({ registrationSecret });
  const rpc = new Rpc(), room = await new SharedRoom({ relayUrl: relay.url, registrationSecret, threadId: 'synthetic-thread',
    permissions: new GuestPermissions(), rpcFactory: async () => rpc }).start();
  t.after(async () => { room.close(); await relay.close(); });
  // Everything the host exchanges with the relay.
  const hostFrames = [], hostSend = room.ws.send.bind(room.ws);
  room.ws.send = (data, ...rest) => { hostFrames.push(String(data)); return hostSend(data, ...rest); };
  room.ws.on('message', bytes => hostFrames.push(String(bytes)));
  const connect = async (options = {}) => {
    const ws = new WebSocket(relay.url.replace('http:', 'ws:') + '/guest', { origin: relay.url }), messages = [];
    const state = options.raw ? null : sealedGuest(ws, { key: options.key ?? room.e2eeKey });
    ws.on('message', bytes => messages.push(JSON.parse(bytes))); ws.on('error', () => {});
    t.after(() => ws.terminate()); await once(ws, 'open');
    return { ws, messages, state, send: value => ws.send(JSON.stringify(value)), raw: value => WebSocket.prototype.send.call(ws, JSON.stringify(value)) };
  };
  const admitted = async (name = PRIVATE_NAME) => {
    const guest = await connect();
    guest.send({ type: 'join', roomId: room.roomId, inviteToken: room.inviteToken, name, sessionId: secret() });
    const pending = await until(() => guest.messages.find(m => m.type === 'pending'));
    await until(() => room.guests.get(pending.guestId)?.status === 'pending');
    room.admit(pending.guestId, true);
    await until(() => guest.messages.some(m => m.payload?.type === 'snapshot'));
    return { ...guest, id: pending.guestId };
  };
  return { relay, room, rpc, hostFrames, connect, admitted };
}

test('the relay forwards only sealed content: no transcript, proposal, display name or key in any frame', async t => {
  const f = await fixture(t);
  const guest = await f.admitted();
  const snapshot = guest.messages.find(m => m.payload?.type === 'snapshot').payload;
  assert.equal(snapshot.title, PRIVATE_TITLE);
  assert.ok(snapshot.items.some(item => item.text === PRIVATE_REPLY));
  assert.equal(f.room.guests.get(guest.id).name, PRIVATE_NAME);
  const requestId = randomUUID();
  guest.send({ type: 'proposal', requestId, text: PRIVATE_PROPOSAL });
  await until(() => guest.messages.some(m => m.payload?.requestId === requestId && m.payload.status === 'accepted'));
  assert.equal(f.rpc.calls[0].input[0].text, PRIVATE_PROPOSAL);

  const relayView = [...f.hostFrames, ...guest.state.raw.map(entry => JSON.stringify(entry.frame))].join('\n');
  for (const secretText of [PRIVATE_TITLE, PRIVATE_REPLY, PRIVATE_PROPOSAL, PRIVATE_NAME, f.room.e2eeKey]) {
    assert.equal(relayView.includes(secretText), false, `relay observed: ${secretText}`);
  }
  // Every content frame the guest received was a sealed envelope.
  const data = guest.state.raw.filter(entry => entry.direction === 'in' && entry.frame.type === 'data');
  assert.ok(data.length >= 3);
  assert.ok(data.every(entry => entry.frame.payload.type === 'sealed'));
  assert.equal(new URLSearchParams(new URL(f.room.view().inviteUrl).hash.slice(1)).get('k'), f.room.e2eeKey);
});

test('plaintext joins and plaintext content are refused by the relay and by the host', async t => {
  const f = await fixture(t);
  const legacy = await f.connect({ raw: true });
  legacy.send({ type: 'join', roomId: f.room.roomId, inviteToken: f.room.inviteToken, name: 'Legacy page' });
  await until(() => legacy.messages.some(m => m.type === 'join-rejected'));

  const guest = await f.admitted();
  guest.raw({ type: 'proposal', requestId: randomUUID(), text: 'plaintext downgrade' });
  await until(() => guest.messages.some(m => m.type === 'invalid-message'));
  assert.equal(f.room.proposals.size, 0);

  // A relay that forges a plaintext guest message cannot reach the Agent either.
  const other = await f.admitted();
  f.room.receive({ type: 'guest-message', guestId: other.id, payload: { type: 'proposal', requestId: randomUUID(), text: 'forged by relay' } });
  assert.equal(f.room.proposals.size, 0);
  assert.equal(f.room.guests.has(other.id), false, 'the forged frame ends that session');
  await until(() => other.messages.some(m => m.type === 'e2ee-failed'));
});

test('a wrong invitation key never reaches the owner as a join request', async t => {
  const f = await fixture(t);
  let changes = 0; f.room.on('change', () => { changes++; });
  const guest = await f.connect({ key: e2ee.newKey() });
  guest.send({ type: 'join', roomId: f.room.roomId, inviteToken: f.room.inviteToken, name: PRIVATE_NAME });
  await until(() => guest.messages.some(m => m.type === 'e2ee-failed'));
  assert.equal(f.room.guests.size, 0); assert.equal(f.room.handshakes.size, 0); assert.equal(changes, 0);
});

test('tampered or replayed sealed frames end only that connection', async t => {
  const f = await fixture(t);
  const guest = await f.admitted();
  const envelope = guest.state.session.seal({ type: 'snapshot-request' });
  guest.raw(envelope);
  guest.raw(envelope); // replay of the same sequence number
  await until(() => guest.messages.some(m => m.type === 'e2ee-failed'));
  assert.equal(f.room.guests.has(guest.id), false);
  assert.equal(f.room.closed, false);
  const next = await f.admitted();
  assert.ok(next.messages.some(m => m.payload?.type === 'snapshot'));
});

test('native import through a sealed room requires the guest key and returns only ciphertext to the relay', async t => {
  const f = await fixture(t), guest = await f.admitted();
  const ticket = randomBytes(32).toString('hex'), key = e2ee.newKey();
  const claim = version => fetch(f.relay.url + '/guest-import/claim', { method: 'POST',
    headers: { Origin: f.relay.url, Authorization: 'Co2Import ' + ticket, 'X-Co2-Import-Version': version } });
  guest.send({ type: 'import-offer', ticket });
  guest.send({ type: 'ping' }); await until(() => guest.messages.some(m => m.type === 'pong'));
  assert.equal((await claim('2')).status, 426, 'a recipient without the key is refused');
  guest.send({ type: 'import-offer', ticket });
  guest.send({ type: 'ping' }); await until(() => guest.messages.filter(m => m.type === 'pong').length === 2);
  assert.equal((await claim('3')).status, 422, 'without the sealed key the host offers nothing');
  guest.send({ type: 'import-key', key }); guest.send({ type: 'import-offer', ticket });
  guest.send({ type: 'ping' }); await until(() => guest.messages.filter(m => m.type === 'pong').length === 3);
  const response = await claim('3');
  assert.equal(response.status, 200);
  const body = await response.text();
  for (const secretText of [PRIVATE_TITLE, PRIVATE_REPLY, key]) assert.equal(body.includes(secretText), false);
  const { version, sealed } = JSON.parse(body);
  assert.equal(version, 3);
  const manifest = e2ee.decodeJSON(e2ee.importOpen(key, ['manifest'], Buffer.from(sealed, 'base64url')));
  assert.equal(manifest.title, PRIVATE_TITLE);
  assert.ok(manifest.messages.some(message => message.text === PRIVATE_REPLY));
});
