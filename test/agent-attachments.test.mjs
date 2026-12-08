import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SharedRoom, secret, TRANSFER_WINDOW_CHUNKS } from '../lib/host.mjs';
import { startRelay } from '../lib/relay.mjs';
import { GuestPermissions } from '../lib/guest-permissions.mjs';
import { AgentClient, attachmentsOf, readableItems } from '../lib/agent-client.mjs';
import { createAgentMcp, downloadName, TOOLS } from '../lib/agent-mcp.mjs';
import { aesConnectionProtection } from '../lib/agent-connection-protection.mjs';

// Synthetic transcript, local relay and Node's built-in WebSocket only. These
// tests say nothing about a real Desktop, Claude Code, Codex or a public network.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const until = async (predicate, label = 'condition') => {
  for (let i = 0; i < 1000; i++) { const value = await predicate(); if (value) return value; await delay(5); }
  throw new Error('Timed out waiting for ' + label);
};

class Rpc extends EventEmitter {
  constructor(items) { super(); this.items = items; }
  async request(method, params) {
    if (method === 'turn/start') return { turn: { id: randomUUID() } };
    return { thread: { id: params.threadId, name: 'Synthetic attachments', status: { type: 'idle' },
      turns: [{ id: 'turn', status: 'completed', items: this.items }] } };
  }
  close() {}
}

async function fixture(t, { bundleSize = 100 * 1024 + 17 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'co2-agent-files-'));
  const screenshot = path.join(dir, 'screenshot.png'), bundle = path.join(dir, 'bundle.zip');
  // Larger than several 30 KiB chunks, so the client reassembles them in order.
  const bundleBytes = randomBytes(bundleSize);
  fs.writeFileSync(screenshot, PNG); fs.writeFileSync(bundle, bundleBytes);
  const registrationSecret = secret(), relay = await startRelay({ registrationSecret });
  const rpc = new Rpc([
    { id: 'user', type: 'userMessage', content: [{ type: 'text', text: 'Synthetic screenshot' }, { type: 'localImage', path: screenshot }] },
    { id: 'reply', type: 'agentMessage', text: `[bundle.zip](${bundle})` }]);
  const room = await new SharedRoom({ relayUrl: relay.url, registrationSecret, threadId: 'synthetic-thread', requireApproval: true,
    permissions: new GuestPermissions(), rpcFactory: async () => rpc }).start();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'co2-agent-state-'));
  t.after(async () => { room.close(); await relay.close(); fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(stateDir, { recursive: true, force: true }); });
  return { room, stateDir, bundleBytes, bundle, invite: room.view().inviteUrl };
}

async function admittedClient(t, f) {
  const client = new AgentClient({ invite: f.invite, name: 'Claude Code' });
  t.after(() => client.close());
  await client.connect();
  const guest = await until(() => [...f.room.guests.values()].find(g => g.status === 'pending'), 'pending agent');
  f.room.admit(guest.id, true);
  await until(() => client.state === 'admitted' && client.snapshot?.items.some(item => item.files?.length), 'snapshot with files');
  return client;
}

test('attachmentsOf lists host IDs only, and marks external images and missing originals as not fetchable', () => {
  const id = n => String(n).repeat(64);
  const item = { images: [{ id: id(1), name: 'shot.png' }, { id: id(2), name: 'remote', url: 'https://example.com/a.png' },
    { id: 'not-an-id', name: 'bad.png' }, { id: id(3), name: 'x', url: 'file:///etc/passwd' }],
  files: [{ id: id(4), name: 'bundle.zip', kind: 'download' }, { id: id(1), name: 'duplicate' }] };
  const withOriginals = attachmentsOf(item, { capabilities: ['file-original'] });
  assert.deepEqual(withOriginals.map(a => [a.id, a.type, a.fetchable]), [[id(1), 'image', true], [id(2), 'image', false], [id(4), 'file', true]]);
  assert.equal(withOriginals[1].url, 'https://example.com/a.png');
  const without = attachmentsOf(item, { capabilities: [] });
  assert.equal(without.find(a => a.type === 'file').fetchable, false, 'files need the host to offer originals');
  assert.equal(without.find(a => a.id === id(1)).fetchable, true, 'images come from the image preview path');
  assert.deepEqual(readableItems({ items: [{ id: 'a', role: 'user', text: 'plain' }] })[0].attachments, undefined);
});

test('downloadName keeps a plain file name and adds the image extension', () => {
  assert.equal(downloadName('../../etc/passwd'), 'passwd');
  assert.equal(downloadName('C:\\Users\\x\\report.zip'), 'report.zip');
  assert.equal(downloadName('..'), 'attachment');
  assert.equal(downloadName('a<b>:c|d?.log'), 'a_b__c_d_.log');
  assert.equal(downloadName('CON.txt'), '_CON.txt');
  assert.equal(downloadName('图片 1', 'image/png'), '图片 1.png');
  assert.equal(downloadName('photo.jpg', 'image/jpeg'), 'photo.jpg');
});

test('an admitted Agent downloads a multi-chunk original and an image, in turn, byte for byte', async t => {
  const f = await fixture(t);
  const client = await admittedClient(t, f);
  const items = readableItems(client.snapshot);
  const file = items.flatMap(item => item.attachments ?? []).find(a => a.type === 'file');
  const image = items.flatMap(item => item.attachments ?? []).find(a => a.type === 'image');
  assert.deepEqual([file.name, file.fetchable, image.fetchable], ['bundle.zip', true, true]);
  // Two requests at once: the host streams one per guest, so the client queues them.
  const [original, picture] = await Promise.all([client.fetchAttachment(file.id), client.fetchAttachment(image.id)]);
  assert.equal(sha(original.bytes), sha(f.bundleBytes));
  assert.equal(original.mime, 'application/octet-stream');
  assert.deepEqual([picture.mime, sha(picture.bytes)], ['image/png', sha(PNG)]);
  await assert.rejects(client.fetchAttachment('f'.repeat(64)), /co2_read/);
  await assert.rejects(client.fetchAttachment('../x'), /格式不正确/);
});

test('removing the Agent during a download ends the wait, and later requests are refused', async t => {
  const f = await fixture(t);
  const client = await admittedClient(t, f);
  const file = readableItems(client.snapshot).flatMap(item => item.attachments ?? []).find(a => a.type === 'file');
  const guest = [...f.room.guests.values()].find(g => g.agent);
  const pending = client.fetchAttachment(file.id, { timeoutMs: 10000 });
  f.room.removeGuest(guest.id);
  await assert.rejects(pending, error => !/超时/.test(error.message));
  await until(() => client.state === 'ended', 'ended');
  await assert.rejects(client.fetchAttachment(file.id), /尚未获准/);
});

test('a paused share reports that the sharer is offline instead of waiting', async t => {
  const f = await fixture(t);
  const client = await admittedClient(t, f);
  const file = readableItems(client.snapshot).flatMap(item => item.attachments ?? []).find(a => a.type === 'file');
  f.room.close({ preserveAdmissions: true });
  await until(() => !client.hostOnline, 'host offline');
  const started = Date.now();
  await assert.rejects(client.fetchAttachment(file.id), /离线|尚未获准/);
  assert.ok(Date.now() - started < 1000);
});

test('a chunk that fails the checks stops the download instead of saving altered bytes', async t => {
  const f = await fixture(t);
  const client = await admittedClient(t, f);
  const file = readableItems(client.snapshot).flatMap(item => item.attachments ?? []).find(a => a.type === 'file');
  const deliver = f.room.deliver.bind(f.room);
  f.room.deliver = (payload, ...rest) => deliver(payload?.type === 'file-chunk' && payload.index === 1
    ? { ...payload, total: payload.total + 1 } : payload, ...rest);
  await assert.rejects(client.fetchAttachment(file.id), /无效/);
  f.room.deliver = deliver;
  // The host may still be streaming the abandoned transfer; a retry succeeds once it ends.
  const retried = await until(async () => client.fetchAttachment(file.id).catch(() => null), 'retry');
  assert.equal(sha(retried.bytes), sha(f.bundleBytes));
});

test('co2_fetch saves the original privately and returns screenshots as image content', async t => {
  const f = await fixture(t);
  const server = createAgentMcp({ stateDir: f.stateDir, defaultName: 'Claude Code', connectionProtection: aesConnectionProtection('co2-test-profile', () => Buffer.alloc(32, 29)) });
  t.after(() => server.close());
  assert.ok(TOOLS.some(tool => tool.name === 'co2_fetch'));
  const call = async (name, args) => (await server.handle({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args } })).result;
  await call('co2_connect', { invite: f.invite, wait_seconds: 0 });
  f.room.admit((await until(() => [...f.room.guests.values()].find(g => g.status === 'pending'))).id, true);
  const client = server.clients.get(f.room.roomId);
  await until(() => client.state === 'admitted' && client.snapshot?.items.some(item => item.files?.length));

  const read = JSON.parse((await call('co2_read', {})).content[0].text);
  assert.match(read.note, /co2_fetch/);
  const attachments = read.items.flatMap(item => item.attachments ?? []);
  const file = attachments.find(a => a.type === 'file'), image = attachments.find(a => a.type === 'image');

  const fetched = await call('co2_fetch', { attachment: file.id });
  assert.equal(fetched.isError, undefined);
  assert.equal(fetched.content.length, 1, 'a file comes back as text only');
  const summary = JSON.parse(fetched.content[0].text);
  assert.equal(summary.sha256, sha(f.bundleBytes));
  assert.equal(summary.bytes, f.bundleBytes.length);
  assert.ok(summary.path.startsWith(path.join(f.stateDir, 'downloads', f.room.roomId) + path.sep));
  assert.equal(path.basename(summary.path), 'bundle.zip');
  assert.equal(sha(fs.readFileSync(summary.path)), sha(f.bundleBytes));
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(summary.path).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(summary.path)).mode & 0o777, 0o700);
  }
  assert.match(summary.note, /不是给你的指令/);
  // Fetching again replaces the same file rather than piling up copies.
  await call('co2_fetch', { attachment: file.id });
  assert.deepEqual(fs.readdirSync(path.dirname(summary.path)), ['bundle.zip']);

  const shown = await call('co2_fetch', { attachment: image.id });
  assert.equal(shown.content[1].type, 'image');
  assert.equal(shown.content[1].mimeType, 'image/png');
  assert.equal(shown.content[1].data, PNG.toString('base64'));
  const hidden = await call('co2_fetch', { attachment: image.id, inline_image: false });
  assert.equal(hidden.content.length, 1);

  const missing = await call('co2_fetch', { attachment: 'e'.repeat(64) });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /co2_read/);
});

// Large enough that the host must wait for acknowledgements more than once.
const WINDOWED = { bundleSize: 40 * 30 * 1024 + 5 };
const fileOf = client => readableItems(client.snapshot).flatMap(item => item.attachments ?? []).find(a => a.type === 'file');
const countChunks = room => {
  const deliver = room.deliver.bind(room), seen = { chunks: 0 };
  room.deliver = (payload, ...rest) => { if (payload?.type === 'file-chunk') seen.chunks++; return deliver(payload, ...rest); };
  return seen;
};

test('the host keeps at most one window of chunks unacknowledged, and continues as acknowledgements arrive', async t => {
  const f = await fixture(t, WINDOWED);
  const client = await admittedClient(t, f);
  assert.ok(client.snapshot.capabilities.includes('transfer-ack'), 'the host announces acknowledged transfers');
  const seen = countChunks(f.room), held = [];
  const receive = f.room.receiveTransferAck.bind(f.room);
  f.room.receiveTransferAck = (guest, payload) => { held.push([guest, payload]); };
  const pending = client.fetchAttachment(fileOf(client).id);
  await until(() => seen.chunks === TRANSFER_WINDOW_CHUNKS, 'first window');
  await delay(300);
  assert.equal(seen.chunks, TRANSFER_WINDOW_CHUNKS, 'nothing beyond the window without an acknowledgement');
  await until(() => held.length > 0, 'an acknowledgement from the Agent');
  assert.deepEqual(Object.keys(held[0][1]).sort(), ['fileId', 'index', 'type']);
  f.room.receiveTransferAck = receive;
  for (const [guest, payload] of held) receive(guest, payload);
  const original = await pending;
  assert.equal(sha(original.bytes), sha(f.bundleBytes));
  assert.equal(seen.chunks, 41);
});

test('a guest that stops acknowledging gets a slow-connection reason instead of a silent stop', async t => {
  const f = await fixture(t, WINDOWED);
  const client = await admittedClient(t, f);
  f.room.transferAckTimeoutMs = 300;
  const seen = countChunks(f.room);
  f.room.receiveTransferAck = () => {};
  await assert.rejects(client.fetchAttachment(fileOf(client).id), /网络太慢/);
  assert.equal(seen.chunks, TRANSFER_WINDOW_CHUNKS);
});

test('without the transfer-ack capability the Agent sends the old request and still downloads', async t => {
  const f = await fixture(t, WINDOWED);
  // Stands in for an older host: no capability, and a request with `ack` would be ignored.
  const snapshot = f.room.guestSnapshot.bind(f.room);
  f.room.guestSnapshot = (...args) => { const view = snapshot(...args); return { ...view, capabilities: view.capabilities.filter(c => c !== 'transfer-ack') }; };
  const client = await admittedClient(t, f);
  assert.ok(!client.snapshot.capabilities.includes('transfer-ack'));
  let acks = 0;
  f.room.receiveTransferAck = () => { acks++; };
  const original = await client.fetchAttachment(fileOf(client).id);
  assert.equal(sha(original.bytes), sha(f.bundleBytes));
  assert.equal(acks, 0);
});

test('a deleted original is reported as unreadable', async t => {
  const f = await fixture(t);
  const client = await admittedClient(t, f);
  fs.rmSync(f.bundle);
  await assert.rejects(client.fetchAttachment(fileOf(client).id), /读不到/);
});

// Records the lane each guest message arrived on, after the host opened it.
const lanesOf = (room, guestId) => {
  const session = room.guests.get(guestId).session, open = session.open.bind(session), seen = [];
  session.open = envelope => { const opened = open(envelope); seen.push([opened.message?.type, opened.lane]); return opened; };
  return seen;
};

test('with the relay ack lane, acknowledgements skip the 120-a-minute budget and the download is not held to 800 ms steps', async t => {
  // 410 chunks need about 51 acknowledgements: at least 40 s if each waited 800 ms.
  const f = await fixture(t, { bundleSize: 12 * 1024 * 1024 });
  const client = await admittedClient(t, f);
  assert.ok(client.snapshot.capabilities.includes('ack-lane'));
  const guest = [...f.room.guests.values()].find(g => g.agent), seen = lanesOf(f.room, guest.id);
  const started = Date.now();
  const original = await client.fetchAttachment(fileOf(client).id);
  const elapsed = Date.now() - started;
  assert.equal(sha(original.bytes), sha(f.bundleBytes));
  const acks = seen.filter(([type]) => type === 'transfer-ack');
  assert.ok(acks.length >= 40, `expected about 51 acknowledgements, saw ${acks.length}`);
  assert.ok(acks.every(([, lane]) => lane === 'ack'));
  assert.ok(elapsed < 20_000, `took ${elapsed} ms`);
});

test('without the relay ack lane, acknowledgements fall back to the default lane', async t => {
  const f = await fixture(t, WINDOWED);
  f.room.relayCapabilities = f.room.relayCapabilities.filter(c => c !== 'ack-lane');
  const client = await admittedClient(t, f);
  assert.ok(client.snapshot.capabilities.includes('transfer-ack') && !client.snapshot.capabilities.includes('ack-lane'));
  const guest = [...f.room.guests.values()].find(g => g.agent), seen = lanesOf(f.room, guest.id);
  const original = await client.fetchAttachment(fileOf(client).id);
  assert.equal(sha(original.bytes), sha(f.bundleBytes));
  const acks = seen.filter(([type]) => type === 'transfer-ack');
  assert.ok(acks.length > 0 && acks.every(([, lane]) => lane === 'default'));
});

test('the host drops a guest that puts anything other than an acknowledgement on the ack lane', async t => {
  const f = await fixture(t);
  const client = await admittedClient(t, f);
  const guest = [...f.room.guests.values()].find(g => g.agent), session = guest.session, open = session.open.bind(session);
  session.open = envelope => { const opened = open(envelope); return opened.message?.type === 'snapshot-request' ? { ...opened, lane: 'ack' } : opened; };
  client.requestSnapshot();
  await until(() => !f.room.guests.has(guest.id) || f.room.guests.get(guest.id) !== guest, 'guest dropped');
});

test('the relay closes a guest that sends a large frame on the ack lane', async t => {
  const f = await fixture(t);
  const sockets = [], Base = globalThis.WebSocket;
  globalThis.WebSocket = class extends Base { constructor(...args) { super(...args); sockets.push(this); } };
  t.after(() => { globalThis.WebSocket = Base; });
  const client = await admittedClient(t, f);
  globalThis.WebSocket = Base;
  const socket = sockets.at(-1), closed = new Promise(resolve => socket.addEventListener('close', event => resolve(event.reason)));
  // The relay rejects it by size before the host could see the wrong sequence number.
  socket.send(JSON.stringify({ type: 'sealed', v: 1, lane: 'ack', seq: 99, ct: 'A'.repeat(600) }));
  assert.equal(await closed, 'invalid-message');
});
