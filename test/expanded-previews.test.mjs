import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { ScopedThread } from '../lib/scoped-thread.mjs';
import { DesktopRpcClient } from '../lib/desktop-ipc.mjs';
import { SharedRoom, secret } from '../lib/host.mjs';
import { startRelay } from '../lib/relay.mjs';
import { claimReceiverImport, importWindowChunks, importManifestFromGuestView } from '../lib/import-handoff.mjs';
import { IMAGE_CHUNK_BYTES } from '../lib/thread-images.mjs';
import { sealedGuest } from './helpers/e2ee-peers.mjs';
import { e2ee } from '../lib/e2ee.mjs';

// Synthetic protocol boundaries only. No default Codex profile, real index,
// account credentials, native conversation or external model is involved.
const THREAD = '11111111-1111-4111-8111-111111111111';
const command = (output = 'synthetic command output') => ({ id: 'command', type: 'commandExecution', command: 'synthetic-check',
  status: 'completed', exitCode: 0, durationMs: 12, aggregatedOutput: output,
  processId: 'private-process-handle', arguments: { token: 'private-arguments' } });
const seed = (items = [command(), { id: 'answer', type: 'agentMessage', text: 'Synthetic result' }]) => ({
  id: THREAD, name: 'Synthetic previews', status: { type: 'idle' }, turns: [{ id: 'turn', status: 'completed', items }],
});
class Rpc extends EventEmitter {
  constructor(thread = seed()) { super(); this.thread = thread; this.calls = []; }
  async request(method, params) {
    this.calls.push({ method, params });
    assert.ok(['thread/read', 'thread/resume'].includes(method));
    assert.equal(params.threadId, THREAD);
    return { thread: structuredClone(this.thread) };
  }
  close() {}
}
async function scoped(t, rpc = new Rpc()) {
  const thread = new ScopedThread({ rpc, threadId: THREAD }); t.after(() => thread.close()); await thread.start();
  return { rpc, thread };
}
const activity = thread => thread.snapshot.items.find(item => item.role === 'activity');
const detail = async (thread, id) => JSON.parse((await thread.readActivity(id)).bytes);
async function until(check, description = 'synthetic protocol event') {
  for (let n = 0; n < 300; n++) { const value = check(); if (value) return value; await delay(10); }
  throw new Error(`Timed out waiting for ${description}`);
}

test('activity references authorize only current content and this room; public snapshots never carry detail bodies', async t => {
  const { rpc, thread } = await scoped(t), first = activity(thread);
  assert.deepEqual(thread.snapshot.capabilities, ['file-original', 'activity-details']);
  assert.equal(Object.getOwnPropertySymbols(first).length, 0);
  assert.ok(!JSON.stringify(thread.snapshot).includes('synthetic command output'));
  assert.ok(!JSON.stringify(thread.snapshot).includes('private-'));
  assert.equal((await detail(thread, first.detailId)).text, 'synthetic command output');
  const other = (await scoped(t, rpc)).thread;
  assert.notEqual(activity(other).detailId, first.detailId);
  await assert.rejects(other.readActivity(first.detailId));
  await assert.rejects(thread.readActivity('f'.repeat(64)));
  const returned = await thread.readActivity(first.detailId); returned.bytes.fill(0);
  assert.equal((await detail(thread, first.detailId)).text, 'synthetic command output');

  rpc.thread.turns[0].items[0].aggregatedOutput = 'new synthetic output'; await thread.refresh();
  const second = activity(thread);
  assert.equal(second.id, first.id); assert.notEqual(second.detailId, first.detailId);
  assert.equal(thread.hasActivity(first.detailId), false); await assert.rejects(thread.readActivity(first.detailId));
  assert.equal((await detail(thread, second.detailId)).text, 'new synthetic output');

  rpc.thread.turns[0].items.shift(); await thread.refresh();
  assert.equal(activity(thread), undefined); await assert.rejects(thread.readActivity(second.detailId));
  assert.equal(thread.snapshot.items[0].text, 'Synthetic result');
});

test('chat text wins the bounded snapshot budget and omitted activities lose read scope', async t => {
  const { rpc, thread } = await scoped(t), first = activity(thread);
  const text = 'latest assistant text 😀 '.repeat(8000);
  rpc.thread.turns[0].items[1].text = text;
  for (let n = 0; n < 200; n++) rpc.thread.turns[0].items.push({ ...command(`log ${n}`), id: `command-${n}` });
  await thread.refresh();
  const snapshot = thread.snapshot;
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) < 48 * 1024);
  assert.equal(snapshot.historyTruncated, true);
  assert.equal(snapshot.items.some(item => item.role === 'activity'), false);
  assert.ok(snapshot.items[0].text.endsWith('latest assistant text 😀 '));
  assert.ok(!snapshot.items[0].text.includes('\ufffd'));
  assert.equal(thread.hasActivity(first.detailId), false); await assert.rejects(thread.readActivity(first.detailId));
  const withoutActivities = (await scoped(t, new Rpc(seed([{ id: 'answer', type: 'agentMessage', text }])))).thread;
  assert.equal(snapshot.items[0].text, withoutActivities.snapshot.items[0].text);
});

class NativeIpc extends EventEmitter {
  constructor(state) { super(); this.state = state; this.clientId = randomUUID(); this.owner = randomUUID(); this.timeoutMs = 1000; }
  async request(method) {
    assert.equal(method, 'thread-owner-discovery');
    return { handledByClientId: this.owner, result: { supportsUntrustedAppInput: true } };
  }
  follow(_threadId, _owner, following) {
    if (following) this.change({ type: 'snapshot', revision: 0, conversationState: structuredClone(this.state) });
  }
  change(change, extra = {}) {
    this.emit('broadcast', { method: 'thread-stream-state-changed', sourceClientId: this.owner,
      targetClientIds: [this.clientId], version: 11, params: { hostId: 'local', conversationId: THREAD, change }, ...extra });
  }
  close() { if (!this.closed) { this.closed = true; this.emit('closed'); } }
}

test('legacy/canonical native patch updates, rollback and disconnection revoke former detail capabilities', async t => {
  for (const canonical of [false, true]) {
    const turn = { turnId: 'turn', status: 'completed', items: [command(), { id: 'answer', type: 'agentMessage', text: 'Native synthetic result' }] };
    const state = { id: THREAD, hostId: 'local', title: 'Synthetic native fixture', turns: [turn], turnsPagination: { hasLoadedOldest: true },
      ...(canonical ? { turnHistory: { kind: 'canonical', history: { isComplete: true,
        islands: [{ entries: [{ value: 'turn-key' }] }], entitiesByKey: { 'turn-key': turn } } } } : {}) };
    const ipc = new NativeIpc(state), rpc = new DesktopRpcClient(ipc); t.after(() => rpc.close());
    const { thread } = await scoped(t, rpc), original = activity(thread);
    const basePath = canonical ? ['turnHistory', 'history', 'entitiesByKey', 'turn-key', 'items'] : ['turns', 0, 'items'];
    ipc.change({ type: 'patches', baseRevision: 0, revision: 1,
      patches: [{ op: 'replace', path: [...basePath, 0, 'aggregatedOutput'], value: 'patched synthetic output' }] });
    await thread.refresh();
    const updated = activity(thread);
    assert.notEqual(updated.detailId, original.detailId);
    assert.equal((await detail(thread, updated.detailId)).text, 'patched synthetic output');
    await assert.rejects(thread.readActivity(original.detailId));
    ipc.change({ type: 'patches', baseRevision: 1, revision: 2, patches: [{ op: 'remove', path: [...basePath, 0] }] });
    await thread.refresh();
    assert.equal(activity(thread), undefined); await assert.rejects(thread.readActivity(updated.detailId));
    assert.equal(thread.snapshot.items[0].text, 'Native synthetic result');
    ipc.change({ type: 'snapshot', revision: 3, conversationState: structuredClone(state) }); await thread.refresh();
    const restored = activity(thread); assert.ok(restored);
    ipc.change({ type: 'patches', baseRevision: 2, revision: 5, patches: [] });
    assert.equal(thread.snapshot.status, 'offline'); await assert.rejects(thread.readActivity(restored.detailId));
    assert.equal(rpc.closed, true, 'revision gaps fail closed rather than preserving stale scope');
  }
});

async function relayFixture(t, source = seed()) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'co2-expanded-'));
  const registrationSecret = secret(), relay = await startRelay({ registrationSecret }), rooms = [], peers = [];
  t.after(async () => { for (const peer of peers) peer.ws.terminate(); for (const room of rooms) room.close();
    await relay.close(); await fs.rm(dir, { recursive: true, force: true }); });
  async function makeRoom(thread = source) {
    const rpc = new Rpc(thread), room = await new SharedRoom({ relayUrl: relay.url, registrationSecret,
      threadId: THREAD, rpcFactory: async () => rpc }).start();
    rooms.push(room); return { room, rpc };
  }
  async function join(room, admit = true, agent = false) {
    const ws = new WebSocket(relay.url.replace('http:', 'ws:') + '/guest', { origin: relay.url }), messages = [];
    const peer = { ws, messages, send: payload => ws.send(JSON.stringify(payload)) }; peers.push(peer);
    const encryption = sealedGuest(ws, { key: room.e2eeKey, agent });
    peer.raw = encryption.raw;
    peer.resource = request => peer.send(encryption.session.seal(request, 'resource'));
    ws.on('message', b => messages.push(JSON.parse(b))); ws.on('error', () => {}); await once(ws, 'open');
    peer.send({ type: 'join', roomId: room.roomId, inviteToken: room.inviteToken, name: 'Synthetic viewer' });
    const pending = await until(() => messages.find(m => m.type === 'pending')); peer.guestId = pending.guestId;
    await until(() => encryption.session && room.guests.has(peer.guestId));
    if (admit) {
      room.admit(peer.guestId, true);
      await until(() => messages.find(m => m.type === 'admitted'));
      peer.snapshot = (await until(() => messages.find(m => m.payload?.type === 'snapshot'))).payload;
    }
    return peer;
  }
  return { dir, relay, makeRoom, join };
}

test('real admitted relay sends only current room activity details in bounded chunks and exact original file bytes', async t => {
  const h = await relayFixture(t), original = Buffer.concat([Buffer.from([255, 254]), Buffer.from('# 合成原件\r\n', 'utf16le')]);
  const file = path.join(h.dir, 'original.md'); await fs.writeFile(file, original);
  const { room } = await h.makeRoom(seed([command('synthetic large log\n'.repeat(12000)),
    { id: 'answer', type: 'agentMessage', text: `[原件](${file})` }]));
  const pending = await h.join(room, false);
  pending.send({ type: 'activity-request', activityId: 'a'.repeat(64) });
  await until(() => pending.messages.find(m => m.type === 'not-admitted'));
  const peer = await h.join(room), item = peer.snapshot.items.find(i => i.role === 'activity');
  assert.deepEqual(peer.snapshot.capabilities, ['file-original', 'activity-details', 'transfer-ack', 'notice-pages', 'ack-lane', 'resource-lane']);
  peer.send({ type: 'activity-request', activityId: item.detailId });
  await until(() => peer.messages.find(m => m.payload?.type === 'activity-chunk' && m.payload.index + 1 === m.payload.total));
  const chunks = peer.messages.filter(m => m.payload?.type === 'activity-chunk').map(m => m.payload);
  assert.ok(chunks.length > 1); assert.ok(chunks.every(c => c.mime === 'application/json' && JSON.stringify(c).length < 48 * 1024));
  const received = JSON.parse(Buffer.concat(chunks.map(c => Buffer.from(c.data, 'base64'))));
  assert.equal(received.text, 'synthetic large log\n'.repeat(12000));
  assert.ok(!JSON.stringify(received).includes('private-'));
  const fileId = peer.snapshot.items.find(i => i.role === 'assistant').files[0].id;
  peer.send({ type: 'file-request', fileId, representation: 'original' });
  await until(() => peer.messages.find(m => m.payload?.type === 'file-chunk' && m.payload.index + 1 === m.payload.total));
  const fileChunks = peer.messages.filter(m => m.payload?.type === 'file-chunk').map(m => m.payload);
  assert.ok(fileChunks.every(c => c.representation === 'original' && c.mime === 'application/octet-stream'));
  const downloaded = Buffer.concat(fileChunks.map(c => Buffer.from(c.data, 'base64')));
  assert.equal(createHash('sha256').update(downloaded).digest('hex'), createHash('sha256').update(original).digest('hex'));
  const { room: otherRoom } = await h.makeRoom(), other = await h.join(otherRoom);
  other.send({ type: 'activity-request', activityId: item.detailId });
  await until(() => other.messages.find(m => m.payload?.type === 'activity-unavailable' && m.payload.activityId === item.detailId));
  assert.equal(other.messages.some(m => m.payload?.type === 'activity-chunk'), false);
  other.send({ type: 'file-request', fileId, representation: 'original' });
  await until(() => other.messages.find(m => m.payload?.type === 'file-unavailable' && m.payload.fileId === fileId));
  assert.equal(other.messages.some(m => m.payload?.type === 'file-chunk'), false);
});

test('native import waits for an active browser image, reads a multi-window original, and stops on disconnect', async t => {
  const h = await relayFixture(t);
  const file = path.join(h.dir, 'example.pdf'), original = Buffer.alloc(IMAGE_CHUNK_BYTES * (importWindowChunks + 1), 0xe9);
  Buffer.from('%PDF-1.7\n').copy(original);
  await fs.writeFile(file, original);
  const photo = path.join(h.dir, 'example.png');
  await fs.writeFile(photo, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGP4z8DwH4QZYAwAR8oH+WdZbrcAAAAASUVORK5CYII=', 'base64'));
  const { room } = await h.makeRoom(seed([
    { id: 'user', type: 'userMessage', content: [{ type: 'localImage', path: photo }] },
    { id: 'answer', type: 'agentMessage', text: `[原件](${file})` },
  ]));
  const peer = await h.join(room);
  async function claim() {
    const ticket = randomBytes(32).toString('hex'), key = e2ee.newKey();
    // The browser hands its one-time import key to the host inside the sealed channel.
    peer.send({ type: 'import-key', key });
    peer.send({ type: 'import-offer', ticket });
    peer.messages.length = 0;
    peer.send({ type: 'ping' }); await until(() => peer.messages.some(m => m.type === 'pong'));
    return claimReceiverImport('codex-co2://import?' + new URLSearchParams({ origin: h.relay.url, ticket, key }));
  }
  const readImage = room.thread.readImage.bind(room.thread);
  let releasePreview;
  room.thread.readImage = async id => {
    await new Promise(resolve => { releasePreview = resolve; });
    return readImage(id);
  };
  peer.send({ type: 'image-request', imageId: peer.snapshot.items[0].images[0].id });
  await until(() => releasePreview);
  let transfer = await claim();
  const waiting = transfer.fetchAsset(transfer.snapshot.messages[1].attachments[0]);
  await until(() => room.previewWaiters.size === 1);
  assert.equal(room.imageTransfers.size, 1);
  releasePreview();
  assert.deepEqual(await waiting, original);
  assert.equal(peer.messages.some(m => m.payload?.type === 'image-chunk'), true);
  assert.equal(peer.messages.some(m => m.payload?.type === 'file-chunk'), false);

  transfer = await claim();
  const deliver = room.deliver.bind(room);
  room.deliver = (payload, ...rest) => {
    const sent = deliver(payload, ...rest);
    if (payload.type === 'file-chunk' && payload.index === 0) peer.ws.terminate();
    return sent;
  };
  await assert.rejects(transfer.fetchAsset(transfer.snapshot.messages[1].attachments[0]));
  await until(() => room.imageTransfers.size === 0);
});

test('unknown activity/file capabilities, extra fields and unsupported representations are rejected before dispatch', async t => {
  const h = await relayFixture(t), { room } = await h.makeRoom();
  for (const request of [
    { type: 'activity-request', activityId: 'a'.repeat(64), path: '/synthetic/private' },
    { type: 'activity-request', activityId: 'a'.repeat(64), method: 'command/exec' },
    { type: 'activity-request', activityId: 'a'.repeat(64), threadId: 'another-thread' },
    { type: 'activity-request', activityId: '../private' },
    { type: 'file-request', fileId: 'a'.repeat(64), representation: 'preview' },
    { type: 'file-request', fileId: 'a'.repeat(64), representation: null },
    { type: 'file-request', fileId: 'a'.repeat(64), representation: 'original', path: '/synthetic/private' },
  ]) {
    const peer = await h.join(room); peer.send(request);
    await until(() => peer.messages.find(m => m.type === 'invalid-message'));
    assert.equal(peer.messages.some(m => /^(?:file|activity)-(?:chunk|unavailable)$/.test(m.payload?.type ?? '')), false);
  }
});

test('revoking admission while an activity read completes suppresses all detail chunks', async t => {
  const h = await relayFixture(t), { room } = await h.makeRoom(), peer = await h.join(room);
  const id = peer.snapshot.items.find(i => i.role === 'activity').detailId, read = room.thread.readActivity.bind(room.thread);
  let readFinished = false;
  room.thread.readActivity = async activityId => {
    const result = await read(activityId); room.removeGuest(peer.guestId); readFinished = true; return result;
  };
  peer.send({ type: 'activity-request', activityId: id });
  await until(() => readFinished); await until(() => peer.messages.find(m => m.type === 'revoked'));
  assert.equal(peer.messages.some(m => m.payload?.type === 'activity-chunk'), false);
  assert.equal(room.imageTransfers.size, 0);
});

async function previewRoom(t) {
  const h = await relayFixture(t), cwd = await fs.realpath(h.dir);
  const code = path.join(cwd, '合成 app.mjs'), markdown = path.join(cwd, 'README.md');
  await fs.writeFile(code, 'first synthetic version');
  await fs.writeFile(markdown, 'ordinary synthetic report');
  await fs.writeFile(path.join(cwd, 'package.json'), '{}');
  await fs.writeFile(path.join(cwd, 'a.yaml'), 'hello: world');
  const url = name => encodeURI(path.join(cwd, name).replaceAll('\\', '/'));
  const link = 'file://' + (process.platform === 'win32' ? '/' : '') + url('合成 app.mjs');
  const text = '[入口](' + link + '#L319) [配置](' + url('package.json') + ') [配置](' + url('a.yaml') + ') [说明](' + url('README.md') + ')';
  const thread = { ...seed([
    { id: 'input', type: 'userMessage', content: [{ type: 'text', text: 'uploaded' }, { type: 'localFile', path: code }] },
    { id: 'answer', type: 'agentMessage', text },
  ]), cwd };
  const { room, rpc } = await h.makeRoom(thread);
  const peer = await h.join(room);
  const snapshot = () => peer.messages.findLast(m => m.payload?.type === 'snapshot').payload;
  const refs = () => snapshot().items.find(item => item.role === 'assistant')?.previews;
  const request = async (fileId, options = {}, visitor = peer) => {
    const index = visitor.messages.length;
    visitor.send({ type: 'file-request', fileId, ...options });
    return until(() => visitor.messages.slice(index).find(m => m.payload?.fileId === fileId)?.payload, 'file response');
  };
  return { h, cwd, code, room, thread, peer, rpc, snapshot, refs, request };
}

test('only this room’s admitted browser receives live source grants, never original files, import assets or either Agent view', async t => {
  const { h, room, thread, peer, code, snapshot, refs, request } = await previewRoom(t);
  assert.equal(room.view().sourceEnabled, false);
  assert.deepEqual(refs().map(f => [f.preview, f.line, f.id]), [['source', 319], ['source'], ['source']].map(([p, l]) => [p, l, undefined]));
  assert.deepEqual(snapshot().items.flatMap(i => i.files ?? []).map(f => f.name), ['合成 app.mjs', 'README.md']);
  const internal = room.thread.snapshot.items.at(-1).files[0].id;
  assert.equal(room.thread.hasFile(internal), false);
  assert.equal((await request(internal)).type, 'file-unavailable');
  assert.throws(() => room.setSourceAccess(1));
  room.setSourceAccess(true);
  const ref = await until(() => refs()[0].id);
  const read = async id => {
    const reply = await request(id);
    assert.equal(reply.type, 'file-chunk');
    assert.equal(reply.mime, 'text/plain; charset=utf-8');
    return Buffer.from(reply.data, 'base64').toString();
  };
  assert.equal(await read(ref), 'first synthetic version');
  await fs.writeFile(code, 'second synthetic version');
  assert.equal(await read(ref), 'second synthetic version');
  assert.equal(await read(refs()[1].id), '{}');
  assert.equal(await read(refs()[2].id), 'hello: world');
  assert.equal((await request(ref, { representation: 'original' })).type, 'file-unavailable');
  assert.ok(!JSON.stringify(peer.raw).includes('second synthetic version'));
  assert.ok(!JSON.stringify(peer.raw).includes(ref));
  const attachments = importManifestFromGuestView(snapshot()).messages.flatMap(m => m.attachments);
  assert.deepEqual(attachments.map(f => f.name), ['合成 app.mjs', 'README.md']);
  const agent = await h.join(room, true, true);
  assert.equal(room.guests.get(agent.guestId).agent, true);
  for (const view of [agent.snapshot, await (async () => {
    agent.send({ type: 'snapshot-request', pages: true });
    return until(() => agent.messages.find(m => m.payload?.capabilities?.includes('message-pages'))?.payload);
  })()]) {
    assert.equal(view.items.at(-1).previews, undefined);
    assert.equal(JSON.stringify(view).includes(ref), false);
    assert.deepEqual(view.items.at(-1).files.map(f => f.name), ['README.md']);
  }
  assert.equal((await request(ref, {}, agent)).type, 'file-unavailable');
  const { room: other } = await h.makeRoom(thread);
  const guest = await h.join(other);
  assert.equal(other.view().sourceEnabled, false);
  assert.equal((await request(ref, {}, guest)).type, 'file-unavailable');
  room.setSourceAccess(false); room.setSourceAccess(true);
  await until(() => refs()[0].id && refs()[0].id !== ref);
  assert.equal((await request(ref)).type, 'file-unavailable');
  assert.equal(await read(refs()[0].id), 'second synthetic version');
  await fs.writeFile(code, Buffer.alloc(1048577, 97));
  assert.equal((await request(refs()[0].id)).reason, 'preview-too-large');
  await fs.unlink(code);
  assert.equal((await request(refs()[0].id)).type, 'file-unavailable');
});

test('source transfers are cancelled during a pending provider read, ACK wait, reference removal or project change', async t => {
  const { room, peer, code, rpc, thread, refs, request } = await previewRoom(t);
  room.setSourceAccess(true);
  const first = await until(() => refs()[0].id);
  const original = room.thread.session.readAttachment.bind(room.thread.session);
  let release;
  room.thread.session.readAttachment = async (...args) => {
    const result = await original(...args);
    await new Promise(resolve => { release = resolve; });
    return result;
  };
  peer.send({ type: 'file-request', fileId: first });
  await until(() => release);
  room.setSourceAccess(false); room.setSourceAccess(true);
  release(); await until(() => !room.imageTransfers.size);
  room.thread.session.readAttachment = original;
  const second = await until(() => refs()[0].id && refs()[0].id !== first && refs()[0].id);
  assert.ok(!peer.messages.some(m => m.payload?.type === 'file-chunk' && m.payload.fileId === first));
  await fs.writeFile(code, 'a'.repeat(1024 * 1024));
  peer.send({ type: 'file-request', fileId: second, ack: true });
  await until(() => room.transferAcks.get(peer.guestId)?.wake, 'ACK backpressure');
  const sent = room.transferAcks.get(peer.guestId).sent;
  assert.ok(sent > 0 && sent < Math.ceil(1048576 / IMAGE_CHUNK_BYTES));
  room.setSourceAccess(false); room.setSourceAccess(true);
  await until(() => !room.imageTransfers.size);
  const third = await until(() => refs()[0].id && refs()[0].id !== second && refs()[0].id);
  assert.equal(peer.messages.filter(m => m.payload?.type === 'file-chunk' && m.payload.fileId === second).length, sent);
  const item = thread.turns[0].items.at(-1), before = item.text;
  const change = () => rpc.emit('notification', { method: 'thread/status/changed', params: { threadId: THREAD } });
  item.text = before + '\n' + 'x'.repeat(70000); change();
  await until(() => !refs(), 'cropped reference');
  assert.equal((await request(third)).type, 'file-unavailable');
  item.text = before; change();
  const fourth = await until(() => refs()?.[0].id);
  assert.notEqual(fourth, third);
  item.text = 'reference removed'; change();
  await until(() => !refs());
  assert.equal((await request(fourth)).type, 'file-unavailable');
  thread.cwd = path.dirname(thread.cwd); item.text = before; change();
  await until(() => !room.canConfigureSource);
  assert.equal(room.sourceEnabled, false);
  assert.throws(() => room.setSourceAccess(true));
});

test('uncached images fit the encrypted resource lane during HTML and Markdown export', async t => {
  const h = await relayFixture(t);
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const { room } = await h.makeRoom(seed([
    { id: 'user', type: 'userMessage', content: [{ type: 'image', url: 'data:image/png;base64,' + png }] },
  ]));
  const peer = await h.join(room);
  const { exportVersion: version, items, capabilities } = peer.snapshot;
  assert.ok(capabilities.includes('resource-lane') && capabilities.includes('transfer-ack'));
  const imageId = items[0].images[0].id;
  peer.send({ type: 'export-freeze', version });
  for (const [request, format] of ['html', 'md'].entries()) {
    const start = peer.messages.length;
    // Like an offscreen thumbnail, the first read includes both the export scope and ack flag.
    peer.resource({ type: 'image-request', imageId, ack: true, export: { version, format } });
    const reply = await until(() => peer.messages.slice(start).find(m => m.payload?.imageId === imageId || m.type === 'invalid-message'));
    assert.equal(reply.payload?.type, 'image-chunk', reply.type);
    assert.equal(reply.payload.data, png);
    peer.send({ type: 'export-authorize', version, format, request });
    const ready = await until(() => peer.messages.find(m => m.payload?.type === 'export-ready' && m.payload.request === request));
    assert.equal(ready.payload.error, undefined);
  }
});

test('bulk export reads preserve the guest connection and cannot carry chat traffic', async t => {
  const h = await relayFixture(t);
  const { room } = await h.makeRoom(seed([command('history detail')]));
  const peer = await h.join(room);
  const activityId = peer.snapshot.items.find(item => item.role === 'activity').detailId;
  const request = { type: 'activity-request', activityId, ack: true };
  // Real export serializes reads. A chat-budget regression drops this socket before the last detail.
  for (let i = 0; i < 130; i++) {
    const start = peer.messages.length;
    peer.resource(request);
    // A live snapshot may arrive before the requested detail.
    const payload = await until(() => peer.messages.slice(start).find(m => m.payload?.type === 'activity-chunk')?.payload);
    assert.equal(payload.activityId, activityId);
  }
  peer.resource({ type: 'image-request', imageId: '0'.repeat(64) });
  await until(() => peer.messages.some(m => m.payload?.type === 'image-unavailable'));
  peer.send({ type: 'ping' });
  await until(() => peer.messages.some(m => m.type === 'pong'));
  peer.resource({ type: 'snapshot-request' });
  await until(() => peer.messages.some(m => m.type === 'invalid-message'));

  const oversized = await h.join(room);
  oversized.resource({ ...request, padding: 'x'.repeat(256) });
  await until(() => oversized.messages.some(m => m.type === 'invalid-message'));

  room.relayCapabilities = room.relayCapabilities.filter(c => c !== 'resource-lane');
  const old = await h.join(room);
  assert.ok(!old.snapshot.capabilities.includes('resource-lane'));
  old.send(request);
  await until(() => old.messages.some(m => m.payload?.type === 'activity-chunk'));
});
