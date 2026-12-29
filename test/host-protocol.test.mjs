import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { CAPABILITIES, CAPABILITY_IDS, PROTOCOL, validateHello, normalizeView, validateSessionList, capabilityMatrix,
  validateForkStatus, validateForkResult } from '../lib/host-protocol.mjs';
import { createHostHub } from '../lib/host-hub.mjs';
import { createHostProvider, readHubDescriptor } from '../lib/host-provider-sdk.mjs';
import { HostedThread } from '../lib/hosted-thread.mjs';
import { openHostSession, providerFork } from '../lib/host-session.mjs';
import { withHostProviders, hostSources, providerThread } from '../lib/host-sources.mjs';
import { hostProviderContract } from './helpers/host-contract.mjs';
import { SharedRoom, secret } from '../lib/host.mjs';
import { startRelay } from '../lib/relay.mjs';
import { GuestPermissions } from '../lib/guest-permissions.mjs';
import { AgentClient, readableItems } from '../lib/agent-client.mjs';

// Local loopback hub and an in-memory provider only. Nothing here talks to a
// real Desktop or model.
const posix = process.platform !== 'win32';
test('session catalogs distinguish an idle runtime from an unopened entry and validate availability', () => {
  const idle = { id: 'idle', title: 'Idle session', running: false, available: true };
  const unopened = { id: 'unopened', title: 'Recent unopened session', available: false };
  const legacy = { id: 'legacy', title: 'Legacy provider' };
  assert.deepEqual(validateSessionList({ sessions: [idle, unopened, legacy], nextCursor: '30' }),
    { sessions: [idle, unopened, legacy], nextCursor: '30' });
  assert.throws(() => validateSessionList({ sessions: [{ ...idle, available: 'yes' }] }), { code: 'invalid_session_list' });
  assert.throws(() => validateSessionList({ sessions: [{ ...unopened, transcriptPath: '/synthetic/secret' }] }), { code: 'invalid_session_list' });
});
const until = async (predicate, label = 'condition') => {
  for (let i = 0; i < 800; i++) { const value = await predicate(); if (value) return value; await delay(5); }
  throw new Error('Timed out waiting for ' + label);
};
const allCaps = (level = 'full', overrides = {}) => ({ ...Object.fromEntries(CAPABILITY_IDS.map(id => [id, level])),
  ...Object.fromEntries(CAPABILITIES.filter(c => c.required).map(c => [c.id, 'full'])), ...overrides });

// An in-memory Desktop with one session and a two-message history.
function fakeDesktop() {
  const sessions = new Map([['s1', { title: 'Synthetic session', turns: [{ id: 't1', status: 'completed', durationMs: 1200, items: [
    { id: 'u1', type: 'message', role: 'user', text: 'Question' },
    { id: 'x1', type: 'activity', activity: 'diff', status: 'completed', title: 'edit', diff: { changes: [{ path: 'a.txt', kind: 'update', diff: '-a\n+b' }] } },
    { id: 'a1', type: 'message', role: 'assistant', phase: 'final', text: 'Answer', attachments: [{ ref: 'big', name: 'big.bin', kind: 'file' }] }] }] }]]);
  const big = Buffer.alloc(2.5 * 1024 * 1024, 7);
  const handlers = {
    async listSessions() { return { sessions: [...sessions].map(([id, s]) => ({ id, title: s.title, running: false })), nextCursor: null }; },
    async openSession(id) { if (!sessions.has(id)) throw Object.assign(new Error('no such session'), { code: 'session_not_found' }); return { title: sessions.get(id).title }; },
    async readSession(id) { const s = sessions.get(id); return { title: s.title, status: 'idle', turns: s.turns, approvalPending: s.approvalPending }; },
    async deliver({ sessionId, deliveryId, text }, { confirm }) {
      if (!await confirm()) throw Object.assign(new Error('revoked'), { code: 'revoked', outcome: 'notSubmitted' });
      sessions.get(sessionId).turns.push({ id: `t-${deliveryId}`, status: 'running', items: [{ id: `m-${deliveryId}`, type: 'message', role: 'user', text, inputId: deliveryId }] });
      return { outcome: 'queued', inputId: deliveryId };
    },
    async readAttachment({ ref, offset, length }) {
      if (ref !== 'big') throw Object.assign(new Error('no attachment'), { code: 'not_found' });
      return { name: 'big.bin', mime: 'application/octet-stream', size: big.length, data: big.subarray(offset, offset + length).toString('base64') };
    },
  };
  return { sessions, handlers, big };
}

async function setup(t, { capabilities = allCaps(), instance = 'desktop-1' } = {}) {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'co2-hub-'));
  const hub = createHostHub({ runtimeDir, requestTimeoutMs: 3000 });
  await hub.ready;
  const desktop = fakeDesktop();
  const provider = createHostProvider({ provider: { id: 'fake-desktop', name: 'Fake Desktop', version: '1.0.0' }, instance: { id: instance },
    capabilities, handlers: desktop.handlers, runtimeDirs: [runtimeDir], retryMs: 20 }).start();
  t.after(async () => { provider.stop(); await hub.close(); fs.rmSync(runtimeDir, { recursive: true, force: true }); });
  const connection = await until(() => hub.providers()[0], 'provider connection');
  return { runtimeDir, hub, provider, connection, desktop };
}

test('the handshake requires every capability, full required ones and the current protocol', () => {
  const hello = { type: 'hello', protocol: PROTOCOL, generation: 'g', provider: { id: 'x-desktop', name: 'X', version: '1' }, instance: { id: 'i' }, capabilities: allCaps('none') };
  assert.equal(validateHello(hello, 'g').provider.id, 'x-desktop');
  assert.throws(() => validateHello({ ...hello, protocol: 'co2-host/2' }, 'g'), { code: 'unsupported_protocol' });
  assert.throws(() => validateHello(hello, 'other'), { code: 'stale_generation' });
  const { 'read.diffs': _, ...missing } = hello.capabilities;
  assert.throws(() => validateHello({ ...hello, capabilities: missing }, 'g'), { code: 'missing_capability' });
  assert.throws(() => validateHello({ ...hello, capabilities: { ...hello.capabilities, 'deliver.text': 'partial' } }, 'g'), { code: 'required_capability' });
  assert.throws(() => validateHello({ ...hello, capabilities: { ...hello.capabilities, 'read.mind': 'full' } }, 'g'), { code: 'unknown_capability' });
  assert.throws(() => validateHello({ ...hello, provider: { ...hello.provider, id: 'Bad ID' } }, 'g'), { code: 'invalid_provider' });
});

test('a view keeps only what the provider declared and rejects malformed data', () => {
  const view = { title: 'T', status: 'idle', approvalPending: true, historyTruncated: true, turns: [{ id: 't', status: 'completed', durationMs: 5, items: [
    { id: 'u', type: 'message', role: 'user', text: 'q', inputId: randomUUID() },
    { id: 'd', type: 'activity', activity: 'diff', status: 'completed', title: 'edit', diff: { changes: [{ path: 'a', kind: 'update', diff: 'x' }] } },
    { id: 'a', type: 'message', role: 'assistant', text: 'r', phase: 'final', attachments: [{ ref: 'i1', name: 'p.png', kind: 'image' }] }] }] };
  const minimal = normalizeView(view, allCaps('none'));
  assert.deepEqual(minimal.turns[0].items.map(item => item.id), ['u', 'a'], 'no diff without read.diffs');
  assert.equal(minimal.turns[0].items[0].inputId, undefined);
  assert.equal(minimal.turns[0].items[1].phase, undefined);
  assert.equal(minimal.turns[0].items[1].attachments, undefined);
  assert.equal(minimal.turns[0].durationMs, undefined);
  assert.equal(minimal.approvalPending, undefined);
  const full = normalizeView(view, allCaps('full'));
  assert.equal(full.turns[0].items.length, 3);
  assert.equal(full.approvalPending, true);
  assert.throws(() => normalizeView({ ...view, turns: [{ ...view.turns[0], items: [{ id: 'u', type: 'message', role: 'system', text: 'x' }] }] }, allCaps()), { code: 'invalid_view' });
  assert.throws(() => normalizeView({ ...view, turns: [{ ...view.turns[0], items: [view.turns[0].items[0], view.turns[0].items[0]] }] }, allCaps()), { code: 'invalid_view' });
  const displayed = { id: 'u', type: 'message', role: 'user', text: '展示正文', displayOnly: true };
  const withMessage = message => ({ ...view, turns: [{ ...view.turns[0], items: [message] }] });
  assert.deepEqual(normalizeView(withMessage(displayed), allCaps()).turns[0].items, [displayed]);
  assert.throws(() => normalizeView(withMessage({ ...displayed, inputId: randomUUID() }), allCaps()), { code: 'invalid_view' });
  assert.throws(() => normalizeView(withMessage({ ...displayed, role: 'assistant' }), allCaps()), { code: 'invalid_view' });
  assert.match(capabilityMatrix([{ name: 'Fake', capabilities: allCaps('none') }]), /\| 投递文字消息（`deliver.text`） · 必需 \| ✅ \|/);
});

test('original input digests are optional local evidence on user messages only', () => {
  const inputDigest = 'a'.repeat(64);
  const withItem = item => ({ title: 'Thread', status: 'idle', turns: [{ id: 't', status: 'completed', items: [item] }] });
  const item = { id: 'u', type: 'message', role: 'user', text: 'Display text', inputDigest };
  assert.deepEqual(normalizeView(withItem(item), allCaps('partial')).turns[0].items, [item]);
  assert.equal(normalizeView(withItem(item), allCaps('none')).turns[0].items[0].inputDigest, undefined);
  for (const override of [{ role: 'assistant' }, { displayOnly: true }, { inputDigest: 'A'.repeat(64) }, { inputDigest: [inputDigest] }]) {
    assert.throws(() => normalizeView(withItem({ ...item, ...override }), allCaps('full')), { code: 'invalid_view' });
  }
});

test('a provider connects through the private descriptor and passes the host contract', { skip: !posix }, async t => {
  const { runtimeDir, hub, connection, desktop } = await setup(t);
  const stat = fs.statSync(path.join(runtimeDir, 'host-hub.json'));
  assert.equal(stat.mode & 0o777, 0o600);
  assert.equal((await readHubDescriptor(runtimeDir)).port, hub.port);
  assert.equal(connection.provider.name, 'Fake Desktop');
  const { view } = await hostProviderContract(connection, { sessionId: 's1' });
  assert.equal(view.turns[0].durationMs, 1200);
  assert.equal(view.turns[0].items[1].diff.changes[0].path, 'a.txt');

  const session = await openHostSession(connection, 's1');
  const file = await session.readAttachment('big');
  assert.ok(file.bytes.equals(desktop.big), 'a 2.5 MiB attachment arrives in chunks');
  const changed = new Promise(resolve => session.once('changed', resolve));
  connection.emit('notification', 'session/changed', { sessionId: 's1' });
  await changed;
});

test('the hub refuses foreign requests and drops a provider that breaks the protocol', { skip: !posix }, async t => {
  const { runtimeDir, hub, provider, connection } = await setup(t);
  const descriptor = JSON.parse(fs.readFileSync(path.join(runtimeDir, 'host-hub.json'), 'utf8'));
  const attempt = headers => new Promise(resolve => {
    const req = http.request({ hostname: '127.0.0.1', port: descriptor.port, method: 'POST', path: '/host/connect', headers: {
      Host: `127.0.0.1:${descriptor.port}`, Authorization: `Bearer ${descriptor.token}`, 'X-Co2-Generation': descriptor.generation,
      'Content-Type': 'application/x-ndjson', ...headers } }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', () => resolve('error')); req.end();
  });
  assert.equal(await attempt({ Authorization: 'Bearer ' + '0'.repeat(64) }), 403);
  assert.equal(await attempt({ Origin: 'https://example.invalid' }), 403, 'a web page cannot connect');
  assert.equal(await attempt({ 'X-Co2-Generation': 'stale' }), 403);

  // The same provider instance reconnecting replaces its old connection.
  const session = await openHostSession(connection, 's1');
  const closed = new Promise(resolve => session.once('closed', resolve));
  provider.stop();
  assert.equal((await closed).code, 'provider_disconnected');
  provider.start();
  const second = await until(() => hub.providers().find(c => c !== connection), 'reconnection');
  assert.equal(hub.providers().length, 1);
  await assert.rejects(second.request('session/read', { sessionId: 's1' }), { code: 'session_not_open' }, 'a new connection starts with nothing open');
});

test('a provider missing a capability is rejected at the handshake', { skip: !posix }, async t => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'co2-hub-'));
  const hub = createHostHub({ runtimeDir }); await hub.ready;
  t.after(async () => { await hub.close(); fs.rmSync(runtimeDir, { recursive: true, force: true }); });
  const errors = [];
  // The SDK refuses to start without a full declaration; send a raw hello instead.
  const descriptor = await readHubDescriptor(runtimeDir);
  const reply = await new Promise(resolve => {
    const req = http.request({ hostname: '127.0.0.1', port: descriptor.port, method: 'POST', path: '/host/connect', headers: {
      Host: `127.0.0.1:${descriptor.port}`, Authorization: `Bearer ${descriptor.token}`, 'X-Co2-Generation': descriptor.generation,
      'Content-Type': 'application/x-ndjson' } }, res => { let body = ''; res.on('data', c => { body += c; }); res.on('close', () => resolve(body)); });
    req.on('error', error => { errors.push(error); resolve(''); });
    req.end(JSON.stringify({ type: 'hello', protocol: PROTOCOL, generation: descriptor.generation,
      provider: { id: 'half-desktop', name: 'Half', version: '0' }, instance: { id: 'x' }, capabilities: { 'deliver.text': 'full' } }) + '\n');
  });
  assert.match(reply, /"type":"reject","code":"missing_capability"/);
  assert.equal(hub.providers().length, 0);
  assert.throws(() => createHostProvider({ provider: { id: 'half', name: 'Half', version: '0' }, instance: { id: 'x' }, capabilities: {}, handlers: {} }), { code: 'missing_capability' });
});

test('a shared room runs on a host-protocol session with attribution, details and attachments', { skip: !posix }, async t => {
  const { connection, desktop } = await setup(t);
  const registrationSecret = secret(), relay = await startRelay({ registrationSecret });
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'co2-room-')) + '/.coop';
  const room = await new SharedRoom({ relayUrl: relay.url, registrationSecret, threadId: 'fake-desktop:s1', runtimeDir, ownerName: 'Owner',
    permissions: new GuestPermissions(), rpcFactory: async () => { throw new Error('unused'); } })
    .start({ openHostSession: () => openHostSession(connection, 's1') });
  t.after(async () => { room.close(); await relay.close(); });
  assert.equal(room.view().source, 'fake-desktop');
  assert.equal(room.view().sourceName, 'Fake Desktop');

  const agent = new AgentClient({ invite: room.view().inviteUrl, name: 'Codex' });
  t.after(() => agent.close());
  await agent.connect();
  room.admit((await until(() => [...room.guests.values()].find(g => g.status === 'pending'), 'pending')).id, true);
  await until(() => agent.state === 'admitted' && agent.snapshot?.items?.length, 'snapshot');
  assert.deepEqual(agent.snapshot.host, { id: 'fake-desktop', name: 'Fake Desktop' });
  const items = readableItems(agent.snapshot);
  assert.ok(items.some(item => item.role === 'assistant' && item.text === 'Answer'));
  const diff = room.thread.snapshot.items.find(item => item.role === 'activity');
  assert.equal(diff.kind, 'diff');
  assert.match((await room.thread.readActivity(diff.detailId)).bytes.toString(), /a\.txt/);
  const answer = room.thread.snapshot.items.find(item => item.role === 'assistant');
  assert.equal(answer.phase, 'final_answer');
  await assert.rejects(room.thread.readFile(answer.files[0].id), /Preview unavailable/);
  assert.ok((await room.thread.readFile(answer.files[0].id, { representation: 'original' })).bytes.equals(desktop.big), 'files are read through the provider');

  const requestId = agent.propose('Protocol question');
  const proposal = await until(() => [...room.proposals.values()].find(p => p.requestId === requestId), 'proposal');
  await room.decide(proposal.id, true);
  await until(() => agent.proposals.get(requestId)?.status === 'queued', 'queued');
  const relayed = await until(() => agent.snapshot.items.find(item => item.role === 'user' && item.text === 'Protocol question'), 'delivered item');
  assert.equal(relayed.author?.name, 'Codex', 'attributed by the delivery ID the provider echoed');

  await until(() => room.view().canConfigureDesktopUploads === true, 'upload switch');
  room.setDesktopUploads(true);
  assert.equal(room.uploadsEnabled, true);
});

test('admitted guests receive and clear the tool approval signal from room snapshots', { skip: !posix }, async t => {
  const { connection, desktop, provider } = await setup(t);
  const session = desktop.sessions.get('s1');
  session.approvalPending = true;
  const registrationSecret = secret(), relay = await startRelay({ registrationSecret });
  t.after(() => relay.close());
  const room = new SharedRoom({ relayUrl: relay.url, registrationSecret, threadId: 'fake-desktop:s1',
    permissions: new GuestPermissions() });
  t.after(() => room.close());
  await room.start({ openHostSession: () => openHostSession(connection, 's1') });
  assert.equal(room.view().approvalPending, true);

  const guest = new AgentClient({ invite: room.view().inviteUrl, name: 'Synthetic Guest' });
  t.after(() => guest.close());
  await guest.connect();
  room.admit((await until(() => [...room.guests.values()].find(g => g.status === 'pending'), 'pending')).id, true);
  const initial = await until(() => guest.snapshot, 'initial snapshot');
  assert.equal(initial.approvalPending, true);

  provider.sessionChanged('s1');
  const stillPending = await until(() => guest.snapshot.revision > initial.revision && guest.snapshot, 'idle refresh');
  assert.equal(stillPending.approvalPending, true, 'an idle transcript does not clear a waiting approval');

  session.approvalPending = false;
  provider.sessionChanged('s1');
  const cleared = await until(() => guest.snapshot.approvalPending === false && guest.snapshot, 'cleared approval');
  assert.deepEqual(cleared.items, initial.items);

  room.thread.emit('approval-state', { pending: true });
  const pendingAgain = await until(() => guest.snapshot.approvalPending === true && guest.snapshot, 'approval without a transcript change');
  assert.equal(pendingAgain.revision, cleared.revision);
  assert.deepEqual(pendingAgain.items, cleared.items);
});

test('the picker lists and selects plugin sessions by source, and Codex IDs still reach the Desktop', { skip: !posix }, async t => {
  const { hub } = await setup(t);
  const calls = [];
  const base = withHostProviders({ listThreads: async options => { calls.push(options); return { threads: [{ id: randomUUID(), name: 'Codex thread' }], total: 1, nextCursor: null }; },
    selectThread: async id => { calls.push(id); return { codex: true }; } }, hub);
  assert.deepEqual(hostSources(hub), [{ id: 'codex', name: 'Codex' }, { id: 'fake-desktop', name: 'Fake Desktop' }]);
  const page = await base.listThreads({ cursor: 0, search: '', source: 'fake-desktop' });
  assert.deepEqual(page.threads.map(thread => [thread.id, thread.name, thread.source]), [['fake-desktop:s1', 'Synthetic session', 'fake-desktop']]);
  assert.equal((await base.listThreads({ cursor: 0, search: '' })).threads[0].name, 'Codex thread');
  assert.deepEqual(calls.at(-1), { cursor: 0, search: '' }, 'Codex receives its original query');
  const selection = await base.selectThread('fake-desktop:s1');
  assert.equal((await selection.openHostSession()).sessionId, 's1');
  await assert.rejects(base.selectThread('fake-desktop:missing'), /没有连接|已关闭/);
  const codexId = randomUUID();
  assert.deepEqual(await base.selectThread(codexId), { codex: true });
  assert.equal(providerThread(codexId), null);
  assert.equal(providerThread('codex:abc'), null, 'the Codex source never routes through a plugin');
});

test('the plugin picker paginates its merged catalog and keeps the full total on every page', { skip: !posix }, async t => {
  const { hub, desktop } = await setup(t);
  desktop.sessions.clear();
  const ids = Array.from({ length: 35 }, (_, index) => `fixture-${String(index + 1).padStart(2, '0')}`);
  for (const id of ids.toReversed()) desktop.sessions.set(id, { title: id, turns: [] });
  const base = withHostProviders({}, hub);
  const first = await base.listThreads({ source: 'fake-desktop', cursor: 0 });
  assert.equal(first.nextCursor, 30);
  assert.equal(first.total, ids.length);
  assert.deepEqual(first.threads.map(thread => thread.name), ids.slice(0, 30));

  const second = await base.listThreads({ source: 'fake-desktop', cursor: first.nextCursor });
  assert.equal(second.nextCursor, null);
  assert.equal(second.total, ids.length);
  assert.deepEqual(second.threads.map(thread => thread.name), ids.slice(30));
  assert.deepEqual(await base.listThreads({ source: 'fake-desktop', cursor: ids.length }), {
    threads: [], total: ids.length, nextCursor: null, source: 'fake-desktop',
  });
});


test('the capability matrix in the docs is generated from the current provider declarations', async () => {
  const { render, FILE } = await import('../scripts/host-capabilities.mjs');
  assert.equal((await import('node:fs')).readFileSync(FILE, 'utf8'), render(), 'run node scripts/host-capabilities.mjs');
});

test('inline declarations require negotiated capabilities, assistant references and strictly typed display hints', () => {
  const source = { fileKind: 'text', syntax: 'link', preview: 'source', index: 1, line: 319 };
  const visual = { fileKind: 'text', syntax: 'visual', preview: 'visual', index: 0 };
  const view = (display, role = 'assistant', kind = 'file') => ({ title: 'Synthetic', status: 'idle',
    turns: [{ id: 't', status: 'completed', items: [{ id: 'answer', type: 'message', role, text: 'reference',
      attachments: [{ ref: 'opaque', name: 'demo', kind, display }] }] }] });
  for (const display of [source, visual]) {
    assert.deepEqual(normalizeView(view(display), allCaps()).turns[0].items[0].attachments[0].display, display);
    assert.throws(() => normalizeView(view(display, 'user'), allCaps()), { code: 'invalid_view' });
    assert.throws(() => normalizeView(view(display, 'assistant', 'image'), allCaps()), { code: 'invalid_view' });
    assert.throws(() => normalizeView(view(display), allCaps('full', { ['read.' + display.preview]: 'none' })), { code: 'invalid_view' });
    for (const extra of [{ index: -1 }, { fileKind: 'download' }, { previewRef: 'asset' }, { path: 'never' }, { line: -1 }, { line: 1.2 }]) {
      assert.throws(() => normalizeView(view({ ...display, ...extra }), allCaps()), { code: 'invalid_view' });
    }
  }
  assert.throws(() => normalizeView(view({ ...visual, line: 1 }), allCaps()), { code: 'invalid_view' });
  assert.throws(() => normalizeView({ ...view(source), sourceAvailable: 'yes' }, allCaps()), { code: 'invalid_view' });
});

test('a file-only legacy provider cannot offer assistant source as originals, but user files and reports survive', { skip: !posix }, async t => {
  const { 'read.source': source, 'read.visual': visual, ...legacy } = allCaps();
  const { capabilities } = validateHello({ type: 'hello', protocol: PROTOCOL, generation: 'g',
    provider: { id: 'legacy', name: 'Legacy', version: '0' }, instance: { id: '1' }, capabilities: legacy }, 'g');
  assert.equal(capabilities['read.source'], 'none');
  assert.equal(capabilities['read.visual'], 'none');
  const { connection, desktop } = await setup(t, { capabilities });
  const items = desktop.sessions.get('s1').turns[0].items;
  const file = (name, ref = 'file-' + name) => ({ name, ref, kind: 'file' });
  items[0].attachments = [file('app.mjs', 'manual')];
  items[2].attachments = ['app.mjs', 'settings.yaml', 'package.json', '.envrc', 'credentials.local.json', 'README.md', 'report.pdf'].map(name => file(name));
  const thread = new HostedThread({ session: await openHostSession(connection, 's1'), threadId: 'legacy:s1' });
  t.after(() => thread.close());
  const snapshot = await thread.start();
  assert.equal(thread.sourceAvailable, false);
  assert.deepEqual(snapshot.items.flatMap(item => item.files?.map(f => [item.role, f.name]) ?? []),
    [['user', 'app.mjs'], ['assistant', 'README.md'], ['assistant', 'report.pdf']]);
});

test('native fork statuses and receipts accept no content, never alias their source, and bind the operation', () => {
  const request = { sessionId: 'main', operationId: randomUUID() };
  const receipt = { sessionId: 'new', sourceId: 'main', operationId: request.operationId };
  for (const status of ['unknown', 'unavailable', 'unsupported', 'native']) assert.deepEqual(validateForkStatus({ status }), { status });
  for (const value of [{ status: 'copy' }, { status: 'native', reason: 'busy' }, { status: 'unknown', preview: 'secret' },
    { status: 'unavailable', reason: 'arbitrary' }]) assert.throws(() => validateForkStatus(value), { code: 'invalid_fork_status' });
  assert.deepEqual(validateForkResult(receipt, request), receipt);
  for (const changes of [{ sessionId: 'MAIN' }, { sessionId: 'a/b' }, { operationId: randomUUID() }, { sourceId: 'irrelevant' },
    { invite: 'secret' }, { messages: [] }]) {
    assert.throws(() => validateForkResult({ ...receipt, ...changes }, request), { code: 'invalid_fork_result' });
  }
});

test('a negotiated fork is selected, rechecked, non-replayable and recoverable across a host reconnect', async t => {
  const { connection, desktop, provider, hub } = await setup(t);
  const handle = providerFork(connection, 's1');
  const op = randomUUID(), params = { operationId: op, sessionId: 's1' };
  let busy = true, mutations = 0, reads = 0;
  desktop.handlers.readSession = () => { reads++; throw Error('no body read'); };
  desktop.handlers.forkStatus = id => id === 's1' && !busy ? { status: 'native' } : { status: 'unavailable', reason: 'busy' };
  desktop.handlers.forkSession = (id, opts) => {
    assert.equal(id, 's1'); assert.equal(opts.operationId, op); assert.ok(opts.canContinue());
    mutations++; return 'fork1';
  };
  assert.deepEqual(await handle.status(), { status: 'unavailable', reason: 'busy' });
  await assert.rejects(handle.create(op), { outcome: 'notSubmitted' });
  busy = false;
  assert.deepEqual(await handle.status(), { status: 'native' }); assert.equal(reads, 0);
  for (const invalid of [{ ...params, cwd: '/other' }, { ...params, operationId: 'invalid' }, { ...params, messages: [] }]) {
    await assert.rejects(connection.request('sessions/fork', invalid), { code: 'invalid_fork', outcome: 'notSubmitted' });
  }
  await assert.rejects(connection.request('sessions/forkStatus', params), { code: 'invalid_fork' });
  await assert.rejects(handle.create(op, { reconcile: true }), { code: 'fork_unconfirmed' });
  assert.equal(mutations, 0);
  assert.equal(await handle.create(op), 'fork1');
  await assert.rejects(handle.create(op), { code: 'fork_unconfirmed' });
  await assert.rejects(connection.request('sessions/forkResult', { ...params, sessionId: 's2' }), { code: 'fork_unconfirmed' });
  await assert.rejects(connection.request('session/read', { sessionId: 'fork1' }), { code: 'session_not_open' });
  assert.equal(mutations, 1); assert.equal(reads, 0);
  provider.stop(); await until(() => connection.closed);
  provider.start();
  const fresh = await until(() => hub.providers().find(p => p !== connection));
  await assert.rejects(handle.create(randomUUID()), { outcome: 'notSubmitted' });
  assert.equal(await providerFork(fresh, 's1').create(op, { reconcile: true }), 'fork1');
  assert.equal(mutations, 1);
});

test('an older hub cannot invoke a newer provider fork extension it never negotiated', async t => {
  const { connection, desktop, provider, hub, runtimeDir } = await setup(t);
  provider.stop(); await until(() => connection.closed);
  const file = path.join(runtimeDir, 'host-hub.json'), descriptor = JSON.parse(fs.readFileSync(file));
  descriptor.extensions = descriptor.extensions.filter(key => key !== 'sessions.fork');
  fs.writeFileSync(file, JSON.stringify(descriptor));
  let called = false;
  desktop.handlers.forkStatus = () => { called = true; return { status: 'native' }; };
  desktop.handlers.forkSession = () => { called = true; return 'child'; };
  provider.start();
  const old = await until(() => hub.providers().find(c => c !== connection));
  assert.equal(old.capabilities['sessions.fork'], 'none');
  assert.deepEqual(await providerFork(old, 's1').status(), { status: 'unknown' });
  await assert.rejects(old.request('sessions/fork', { sessionId: 's1', operationId: randomUUID() }), { code: 'fork_unavailable' });
  assert.equal(called, false);
  const live = await openHostSession(old, 's1'); assert.ok((await live.read()).turns.length); await live.close();
});

test('project metadata is an independently negotiated exact-ID lookup without open, list or body', async t => {
  const { connection, desktop } = await setup(t);
  const handle = providerFork(connection, 's1');
  for (const method of ['openSession', 'listSessions', 'readSession']) desktop.handlers[method] = () => assert.fail(method);
  desktop.handlers.projectFor = id => id === 's1' ? '/synthetic/project' : null;
  assert.equal(await handle.project(), '/synthetic/project');
  assert.equal(await providerFork(connection, 's2').project(), null);
  await assert.rejects(connection.request('sessions/project', { sessionId: 's1', cwd: '/elsewhere' }), { code: 'invalid_project' });
  await assert.rejects(connection.request('session/read', { sessionId: 's1' }), { code: 'session_not_open' });
  for (const bad of ['a'.repeat(4097), '/root\0secret', { cwd: '/root', title: 'private' }]) {
    desktop.handlers.projectFor = () => bad;
    await assert.rejects(handle.project(), { code: 'invalid_project' });
  }
  const legacy = await setup(t, { capabilities: { ...allCaps(), 'sessions.project': 'none' } });
  legacy.desktop.handlers.projectFor = () => assert.fail('old providers cannot authorize projects');
  await assert.rejects(providerFork(legacy.connection, 's1').project(), { code: 'project_unavailable' });
});

test('notices are optional, scoped, status-checked and never opaque error objects', () => {
  const caps = allCaps('full');
  const { 'read.notices': ignored, ...legacy } = caps;
  const hello = validateHello({ type: 'hello', protocol: PROTOCOL, generation: 'g', provider: { id: 'x-desktop', name: 'X', version: '1' },
    instance: { id: 'i' }, capabilities: legacy }, 'g');
  assert.equal(hello.capabilities['read.notices'], 'none');
  const failure = { kind: 'failed', text: 'Limit', retryAt: '2026-12-25T01:00:00Z' };
  const tool = { id: 'm', type: 'activity', activity: 'tool', title: 'test', status: 'failed', tool: { name: 'test', output: 'result', error: 'tool reason' } };
  const view = (notice, status = 'failed', items = [tool]) => ({ title: 'T', status: 'idle', turns: [{ id: 't', status, items, notice }] });
  assert.deepEqual(normalizeView(view(failure), caps), view(failure));
  assert.throws(() => normalizeView(view(failure, 'failed', []), legacy), { code: 'invalid_view' });
  assert.throws(() => normalizeView(view(undefined), legacy), { code: 'invalid_view' });
  assert.equal(normalizeView(view(failure), { ...caps, 'read.tools': 'none' }).turns[0].notice, undefined);
  for (const notice of [{ ...failure, turnId: 'other' }, { ...failure, retryAt: 'tomorrow' }, { ...failure, text: 'a'.repeat(65537) },
    { ...failure, details: {} }, { ...failure, text: {} }, { kind: 'retrying' }, { kind: 'unknown' }, null]) {
    assert.throws(() => normalizeView(view(notice), caps), { code: 'invalid_view' });
  }
  assert.throws(() => normalizeView(view(failure, 'completed'), caps), { code: 'invalid_view' });
  assert.throws(() => normalizeView(view(failure, 'failed', [{ ...tool, status: 'completed' }]), caps), { code: 'invalid_view' });
  assert.equal(normalizeView(view({ kind: 'paused' }, 'running'), caps).turns[0].notice.kind, 'paused');
});

test('the same extensions are negotiated for reads and paged history on an older hub', async t => {
  const { connection, desktop, provider, hub, runtimeDir } = await setup(t);
  provider.stop(); await until(() => connection.closed);
  const file = path.join(runtimeDir, 'host-hub.json'), descriptor = JSON.parse(fs.readFileSync(file));
  descriptor.extensions = descriptor.extensions.filter(key => key !== 'read.notices');
  fs.writeFileSync(file, JSON.stringify(descriptor));
  const seen = [];
  desktop.handlers.exportSession = desktop.handlers.readSession = (id, caps) => {
    seen.push(caps);
    return { title: 'T', status: 'idle', turns: [], ...(caps?.['read.notices'] && { notice: { kind: 'failed' } }) };
  };
  provider.start();
  const old = await until(() => hub.providers().find(c => c !== connection));
  const live = await openHostSession(old, 's1');
  assert.equal((await live.read()).notice, undefined);
  assert.equal((await live.readExport()).notice, undefined);
  assert.equal(seen.length, 2);
  for (const caps of seen) assert.ok(caps && !Object.hasOwn(caps, 'read.notices'));
  await live.close();
});
