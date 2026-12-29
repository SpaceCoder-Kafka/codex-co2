import { historyView } from '../lib/history-view.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { strFromU8, unzipSync } from 'fflate';
import { choose, markdownFile, fileStem } from '../public/export.mjs';
import { ownerExporter, selectedManifest } from '../lib/conversation-export.mjs';
import { exportPolicy } from '../lib/export-policy.mjs';
import { openCodexRpcSession } from '../lib/codex-provider.mjs';
import { claimReceiverImport } from '../lib/import-handoff.mjs';
import { startRelay } from '../lib/relay.mjs';
import { SharedRoom, secret } from '../lib/host.mjs';
import { e2ee } from '../lib/e2ee.mjs';
import { sealedGuest } from './helpers/e2ee-peers.mjs';

const question = { id: 'q', role: 'user', text: 'excluded question' };
const reply = { id: 'a', role: 'assistant', text: 'selected reply' };
const activity = { id: 'c', role: 'activity', kind: 'command', text: 'echo hello' };
const snapshot = items => ({ type: 'snapshot', status: 'idle', title: 'private title', items });

test('defaults preserve unclassified answers, exclude commentary and commands, and refresh by id', () => {
  const view = choose(snapshot([question, activity, { ...reply, id: 'p', phase: 'commentary' }, reply]));
  assert.deepEqual([...view.checked], [0, 3]);
  view.checked.delete(0); view.checked.add(1);
  const refreshed = choose(snapshot([activity, question, reply]), view);
  assert.deepEqual([...refreshed.checked], [0, 2]);
  assert.deepEqual([...view.checked], [3, 1]);
  const edited = choose(snapshot([question, { ...reply, text: 'new answer' }, activity]), refreshed);
  assert.deepEqual([...edited.checked], [2]);
  assert.deepEqual([...edited.updated], [1]);
});

test('Markdown is standalone above 64 KiB and ZIP rebinds only parsed image references', () => {
  const text = 'long '.repeat(20000);
  const args = { title: '../CON', items: [{ ...reply, text }], incomplete: true, assets: new Map() };
  const md = markdownFile(args);
  assert.ok(md.name.endsWith('.md')); assert.ok(!md.name.includes('/'));
  assert.ok(strFromU8(md.data).includes(text)); assert.match(strFromU8(md.data), /未能取得/);
  const source = '![sample](./x.png)';
  const image = { id: 'img', index: 0, name: '../unsafe.png' };
  args.items = [{ ...reply, text: '\x60' + source + '\x60\n\n' + source, images: [image] }];
  args.assets.set('img', 'data:image/png;base64,AQID');
  const archive = unzipSync(markdownFile(args).data);
  const contents = strFromU8(archive[fileStem(args.title) + '.md']);
  assert.ok(contents.includes('\x60' + source + '\x60'));
  assert.ok(contents.includes('![sample](assets/image-1.png)'));
  assert.deepEqual([...archive['assets/image-1.png']], [1, 2, 3]);
});

test('selected import never broadens selection, executes tools or truncates at the guest window', async () => {
  const data = snapshot([question, activity, reply]);
  const detail = () => ({ title: 'echo hello', text: 'hello', exitCode: 0 });
  const manifest = await selectedManifest(data, { indices: [1, 2], title: 'clip' }, detail);
  assert.equal(manifest.title, 'clip');
  assert.equal(manifest.messages[1].text, reply.text);
  assert.match(manifest.messages[0].text, /历史执行记录.*command/);
  assert.doesNotMatch(JSON.stringify(manifest), /excluded|private title/);
  for (const indices of [[], [0, 0], [3], [-1], [2, 1], ['0']])
    await assert.rejects(selectedManifest(data, { indices, title: 'clip' }, detail));
  await assert.rejects(selectedManifest(snapshot([{ ...reply, text: '字'.repeat(30000) }]), { title: 'clip', indices: [0] }), /64 KiB/);
  const many = Array(520).fill(reply);
  assert.equal((await selectedManifest(snapshot(many), { title: 'clip', indices: many.map((_, i) => i) })).messages.length, 520);
});

const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
class Rpc extends EventEmitter {
  constructor(long = false) { super(); this.long = long; }
  async request(method, { threadId }) {
    assert.ok(['thread/read', 'thread/resume'].includes(method));
    const items = [{ type: 'userMessage', id: 'q', content: [{ type: 'text', text: question.text }] },
      { type: 'commandExecution', id: 'cmd', status: 'completed', command: 'echo hello', aggregatedOutput: 'hello' },
      { type: 'agentMessage', id: 'a', text: reply.text }];
    if (this.long) items[0].content.push({ type: 'image', url: pixel });
    if (this.long) for (let i = 0; i < 12; i++) items.push({ type: 'agentMessage', id: 'long' + i, text: 'a'.repeat(100000) });
    return { thread: { id: threadId, name: 'Synthetic only', turns: [{ id: 'turn', status: 'completed', items }], status: { type: 'idle' } } };
  }
  close() {}
}

test('private manager can page beyond the shared suffix and import just one answer without a room', async t => {
  const session = await openCodexRpcSession({ threadId: 'test', openRpc: async () => new Rpc(true) });
  t.after(() => session.close());
  assert.equal((await session.read()).historyTruncated, true);
  let received, released = false, opened;
  const frames = [];
  const manager = ownerExporter({ acquire: async () => ({ session, release() { released = true; } }), runtimeDir: 'synthetic',
    send: data => frames.push(data),
    receive: async ({ snapshot }) => { received = snapshot; return { threadId: 'new' }; },
    open: id => { opened = id; return true; } });
  await manager.handle({ type: 'export-open', threadId: 'test' });
  assert.ok(frames.length > 2, JSON.stringify(frames[0]).slice(0, 100));
  const view = JSON.parse(frames.splice(0).map(frame => frame.chunk).join(''));
  assert.equal(view.items[0].text, question.text);
  assert.equal(view.items.at(-1).text.length, 100000);
  await manager.handle({ type: 'export-image', id: view.items[0].images[0].id, version: view.version });
  assert.equal(JSON.parse(frames.splice(0).map(frame => frame.chunk).join('')), pixel);
  const input = { type: 'export-import', indices: [2], title: 'clip', confirmed: true };
  await manager.handle({ ...input, version: 'stale' });
  assert.equal(received, undefined); assert.ok(frames.pop().error);
  await manager.handle({ ...input, version: view.version });
  assert.equal(opened, 'new');
  assert.deepEqual(received.messages, [{ role: 'assistant', text: reply.text, attachments: [] }]);
  assert.equal((await session.read()).historyTruncated, true);
  manager.close(); assert.equal(released, true);
});

test('closing during an owner read releases the private lease and discards the response', async () => {
  const session = new EventEmitter(), frames = [];
  const reading = Promise.withResolvers(), pending = Promise.withResolvers();
  session.readExport = () => { reading.resolve(); return pending.promise; };
  let released = 0;
  const manager = ownerExporter({ acquire: async () => ({ session, release() { released++; } }),
    send: frame => frames.push(frame) });
  const opening = manager.handle({ type: 'export-open', threadId: 'test', request: 1 });
  await reading.promise;
  await manager.handle({ type: 'export-close', request: 2 });
  pending.resolve({ status: 'idle', turns: [] });
  await opening;
  assert.equal(released, 1);
  assert.equal(session.listenerCount('changed'), 0);
  assert.ok(frames.find(f => f.request === 1).error);
  assert.equal(frames.find(f => f.request === 2).done, true);
});

async function until(check) {
  for (let i = 0; i < 500; i++) { const result = check(); if (result) return result; await delay(10); }
  throw Error('Synthetic guest timed out');
}
test('encrypted guest handoff uses the frozen selection even after another snapshot arrives', async t => {
  const registrationSecret = secret();
  const relay = await startRelay({ registrationSecret });
  const room = new SharedRoom({ registrationSecret, relayUrl: relay.url, threadId: 'test', rpcFactory: async () => new Rpc() });
  t.after(async () => { room.close(); await relay.close(); });
  await room.start();
  const ws = new WebSocket(relay.url.replace('http:', 'ws:') + '/guest', { origin: relay.url });
  const peer = sealedGuest(ws, { key: room.e2eeKey });
  const events = [];
  ws.on('message', bytes => events.push(JSON.parse(bytes)));
  t.after(() => ws.terminate());
  await once(ws, 'open');
  ws.send({ type: 'join', roomId: room.roomId, inviteToken: room.inviteToken, name: 'Export tester', sessionId: secret() });
  const guest = await until(() => [...room.guests.values()].find(g => g.status === 'pending'));
  room.admit(guest.id, true);
  const view = await until(() => events.find(m => m.payload?.exportVersion)?.payload);
  const key = e2ee.newKey(), ticket = randomBytes(32).toString('hex');
  ws.send({ type: 'export-freeze', version: view.exportVersion });
  await until(() => guest.exportView);
  room.deliver(snapshot([question, { ...reply, text: 'changed' }]), guest.id);
  ws.send({ type: 'export-import', request: 1, version: view.exportVersion, key, title: 'clip', indices: [view.items.findIndex(item => item.id === 'a')] });
  const ready = await until(() => events.find(m => m.payload?.type === 'export-ready')?.payload);
  assert.equal(ready.error, undefined);
  ws.send({ type: 'import-offer', ticket });
  await delay(30);
  const uri = 'codex-co2://import?' + new URLSearchParams({ origin: relay.url, ticket, key });
  const result = await claimReceiverImport(uri);
  assert.deepEqual(result.snapshot.messages, [{ role: 'assistant', text: reply.text, attachments: [] }]);
  assert.equal(JSON.stringify(peer.raw).includes(reply.text), false);
});

test('encrypted browser exports and legacy handoffs enforce current settings without denying ordinary previews', async t => {
  const registrationSecret = secret(), relay = await startRelay({ registrationSecret });
  let policy = exportPolicy({ formats: ['md', 'agent'], attachments: [] });
  class WithImage extends Rpc {
    async request(...args) {
      const data = await super.request(...args);
      data.thread.turns[0].items[0].content.push({ type: 'image', url: pixel });
      return data;
    }
  }
  const room = new SharedRoom({ registrationSecret, relayUrl: relay.url, threadId: 'test',
    getExportPolicy: () => policy, rpcFactory: async () => new WithImage() });
  t.after(async () => { room.close(); await relay.close(); });
  await room.start();
  const ws = new WebSocket(relay.url.replace('http:', 'ws:') + '/guest', { origin: relay.url });
  const peer = sealedGuest(ws, { key: room.e2eeKey });
  const events = [];
  ws.on('message', bytes => { const { payload } = JSON.parse(bytes); if (payload) events.push(payload); });
  t.after(() => ws.terminate());
  await once(ws, 'open');
  ws.send({ type: 'join', roomId: room.roomId, inviteToken: room.inviteToken, name: 'Synthetic', sessionId: secret() });
  const guest = await until(() => [...room.guests.values()].find(g => g.status === 'pending'));
  room.admit(guest.id, true);
  const view = await until(() => events.find(m => m.exportVersion));
  assert.deepEqual(view.exportPolicy, policy);
  const version = view.exportVersion, imageId = view.items[0].images[0].id;
  const sendAndWait = (payload, type = 'export-ready') => {
    const start = events.length;
    ws.send(payload);
    return until(() => events.slice(start).find(m => m.type === type && (!payload.request || m.request === payload.request)));
  };
  ws.send({ type: 'export-freeze', version });
  assert.ok((await sendAndWait({ type: 'export-authorize', request: 1, format: 'html', version })).error);
  assert.equal((await sendAndWait({ type: 'export-authorize', request: 2, format: 'md', version })).error, undefined);
  const read = { type: 'image-request', imageId };
  await sendAndWait({ ...read, export: { version, format: 'md' } }, 'image-unavailable');
  assert.equal(events.some(m => m.type === 'image-chunk'), false);
  assert.equal((await sendAndWait(read, 'image-chunk')).data, pixel.split(',')[1]);
  const key = e2ee.newKey(), ticket = randomBytes(32).toString('hex');
  ws.send({ type: 'import-key', key });
  await until(() => guest.importKey === key);
  ws.send({ type: 'import-offer', ticket });
  await delay(30);
  const { snapshot } = await claimReceiverImport('codex-co2://import?' + new URLSearchParams({ origin: relay.url, ticket, key }));
  assert.equal(snapshot.messages[0].attachments[0].unavailable, true);
  assert.equal(guest.importAssets.size, 0);
  const select = { type: 'export-import', key, title: 'selected', version, indices: [0], confirmed: true };
  assert.equal((await sendAndWait({ ...select, request: 3 })).error, undefined);
  assert.equal(guest.selectedImport.messages[0].attachments[0].unavailable, true);
  const before = events.length;
  policy = exportPolicy({ formats: ['md'], attachments: ['image'] });
  room.publishExportPolicy();
  const next = await until(() => events.slice(before).find(m => m.exportVersion && m.exportPolicy.attachments.includes('image')));
  assert.deepEqual(next.exportPolicy, policy);
  assert.equal(guest.importKey, null); assert.equal(guest.selectedImport, null);
  ws.send({ type: 'import-key', key });
  ws.send({ type: 'export-freeze', version });
  assert.ok((await sendAndWait({ type: 'export-authorize', request: 4, format: 'md', version })).error);
  ws.send({ type: 'export-freeze', version: next.exportVersion });
  assert.ok((await sendAndWait({ ...select, request: 5, version: next.exportVersion })).error);
  assert.equal(guest.importKey, null);
  await sendAndWait({ ...read, export: { version: next.exportVersion, format: 'html' } }, 'image-unavailable');
  await sendAndWait({ ...read, export: { version: next.exportVersion, format: 'md' } }, 'image-chunk');
  assert.doesNotMatch(JSON.stringify(peer.raw), /exportPolicy|export-authorize/);
});

test('new replies and completed prefixes stay in order across the shared history boundary', () => {
  const full = { ...reply, text: 'start of the answer. ' + reply.text };
  const incoming = { ...reply, id: 'new', text: 'live next answer' };
  const history = { id: 'page', items: [question, activity, full] };
  const recent = { ...snapshot([reply, incoming]), historyTruncated: true };
  const expanded = historyView(recent, history);
  assert.deepEqual(expanded.items, [question, activity, full, incoming]);
  assert.equal(expanded.historyTruncated, false);
  const old = choose(recent);
  assert.deepEqual([...choose(expanded, old).checked], [0, 2, 3]);
  old.checked.delete(0);
  assert.deepEqual([...choose(expanded, old).checked], [0, 3]);
  assert.equal(historyView(recent, { items: [question] }), recent);
  assert.equal(historyView(recent, { items: [{ ...reply, text: 'rolled back' }] }), recent);
  const missing = historyView(recent, { ...history, historyTruncated: true });
  assert.equal(missing.historyTruncated, true);
});

test('admitted browser loads older dialogue through sealed, paced chunks and imports only a selected early item', async t => {
  const registrationSecret = secret();
  const relay = await startRelay({ registrationSecret });
  const reason = '合成历史提示🙂'.repeat(3000);
  class HistoricalFailure extends Rpc {
    async request(...args) {
      const response = await super.request(...args);
      const { turns } = response.thread;
      turns.unshift({ id: 'failure', status: 'failed', items: [turns[0].items.shift()], error: { message: reason } });
      return response;
    }
  }
  const room = new SharedRoom({ registrationSecret, relayUrl: relay.url, threadId: 'test', rpcFactory: async () => new HistoricalFailure(true) });
  t.after(async () => { room.close(); await relay.close(); });
  await room.start();
  const ws = new WebSocket(relay.url.replace('http:', 'ws:') + '/guest', { origin: relay.url });
  const peer = sealedGuest(ws, { key: room.e2eeKey });
  const events = [], chunks = [], historyId = randomBytes(16).toString('hex');
  ws.on('message', bytes => {
    const { payload } = JSON.parse(bytes);
    if (!payload) return;
    if (payload.type === 'history-chunk') {
      assert.equal(payload.historyId, historyId);
      assert.equal(payload.index, chunks.length);
      chunks.push(Buffer.from(payload.data, 'base64'));
      if (chunks.length % 4 === 0) ws.send({ type: 'transfer-ack', historyId, index: payload.index });
    }
    events.push(payload);
  });
  t.after(() => ws.terminate());
  await once(ws, 'open');
  ws.send({ type: 'join', roomId: room.roomId, inviteToken: room.inviteToken, name: 'Browser', sessionId: secret() });
  const guest = await until(() => [...room.guests.values()].find(g => g.status === 'pending'));
  room.admit(guest.id, true);
  const recent = await until(() => events.find(m => m.type === 'snapshot'));
  assert.equal(recent.historyAvailable, true);
  assert.equal(recent.items.some(m => m.id === 'q'), false);
  ws.send({ type: 'history-request', historyId, threadId: 'unrelated' });
  ws.send({ type: 'history-request', historyId });
  await until(() => chunks.length > 16 && events.some(m => m.type === 'history-chunk' && m.total === chunks.length));
  const history = JSON.parse(Buffer.concat(chunks));
  const expanded = historyView(recent, history);
  assert.equal(expanded.historyTruncated, false);
  assert.equal(expanded.items[0].text, question.text);
  assert.equal(expanded.items.at(-1).text.length, 100000);
  assert.equal(expanded.items.length, 15);
  const [notice] = expanded.notices;
  assert.equal(notice.turnId, expanded.items[0].turnId);
  assert.equal(recent.notices?.length ?? 0, 0);
  assert.ok(recent.capabilities.includes('notice-pages'));
  const page = async (overrides = {}) => {
    const requestId = randomUUID();
    ws.send({ type: 'notice-request', requestId, offset: notice.text.length, limit: 20000,
      ref: notice.ref, version: notice.version, ...overrides });
    return until(() => events.find(e => e.requestId === requestId));
  };
  assert.equal((await page({ version: 'f'.repeat(64) })).type, 'notice-unavailable');
  let reconstructed = notice.text;
  while (reconstructed.length < notice.totalChars) {
    const next = await page({ offset: reconstructed.length });
    assert.equal(next.type, 'notice-page');
    assert.equal(next.offset, reconstructed.length);
    assert.ok(next.text.length && next.text.isWellFormed());
    reconstructed += next.text;
  }
  assert.equal(reconstructed, reason);
  assert.doesNotMatch(JSON.stringify(peer.raw), /合成历史提示|notice-request|notice-page/);
  assert.equal(room.thread.snapshot.items.some(m => m.id === 'q'), false);
  assert.equal(JSON.stringify(peer.raw).includes(question.text), false);
  const key = e2ee.newKey();
  ws.send({ type: 'export-freeze', version: recent.exportVersion, historyId: 'stale' });
  ws.send({ type: 'export-import', request: 1, version: recent.exportVersion, key, title: 'clip', indices: [0] });
  assert.ok((await until(() => events.find(m => m.type === 'export-ready' && m.request === 1))).error);
  ws.send({ type: 'export-freeze', version: recent.exportVersion, historyId });
  ws.send({ type: 'export-import', request: 2, version: recent.exportVersion, key, title: 'clip', indices: [0] });
  assert.equal((await until(() => events.find(m => m.type === 'export-ready' && m.request === 2))).error, undefined);
  assert.deepEqual(guest.selectedImport.messages.map(m => m.text), [question.text]);
  assert.equal(guest.selectedImport.messages[0].attachments.length, 1);
  assert.doesNotMatch(JSON.stringify(guest.selectedImport), /合成历史提示|notices/);
  guest.history = null;
  assert.equal((await page()).type, 'notice-unavailable');
});

test('a cleared or replaced notice cannot return when the live window advances', () => {
  const a = { ...question, turnId: 'a' }, b = { ...reply, turnId: 'b' };
  const old = { kind: 'paused', turnId: 'a', text: 'stale', ref: 'r', version: 'a'.repeat(64) };
  const recent = { items: [a, b], historyTruncated: true };
  for (const notices of [[], [{ ...old, version: 'b'.repeat(64) }]]) {
    const history = { items: [a, b], notices: [old] };
    assert.deepEqual(historyView({ ...recent, notices }, history, { live: true }).notices, notices);
    assert.deepEqual(historyView({ ...recent, items: [b], notices: [] }, history, { live: true }).notices, []);
  }
  const history = { items: [a, b], notices: [old] };
  const partial = { ...recent, notices: [], omittedNotices: [old.version.slice(0, 32)] };
  assert.deepEqual(historyView(partial, history, { live: true }).notices, [old]);
});
