import { historyView } from '../lib/history-view.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createHostHub } from '../lib/host-hub.mjs';
import { openHostSession, listProviderSessions } from '../lib/host-session.mjs';
import { createCodexProvider, CODEX_CAPABILITIES } from '../lib/codex-provider.mjs';
import { NATIVE_INPUT_DIGEST, NATIVE_INPUT_ID } from '../lib/user-presentation.mjs';
import { HostedThread } from '../lib/hosted-thread.mjs';
import { SharedRoom, secret } from '../lib/host.mjs';
import { startRelay } from '../lib/relay.mjs';
import { GuestPermissions } from '../lib/guest-permissions.mjs';
import { AgentClient } from '../lib/agent-client.mjs';
import { hostProviderContract } from './helpers/host-contract.mjs';
import { withHostProviders } from '../lib/host-sources.mjs';

// A Codex-shaped fake backend behind the real ScopedThread, hub and protocol.
// No Desktop, Codex CLI or model is involved.
const posix = process.platform !== 'win32';
const until = async (predicate, label = 'condition') => {
  for (let i = 0; i < 800; i++) { const value = await predicate(); if (value) return value; await delay(5); }
  throw new Error('Timed out waiting for ' + label);
};
const THREAD = '019b0000-0000-7000-8000-000000000001';

class FakeCodex extends EventEmitter {
  constructor({ clientIds = true, uploads = true, image, historyTruncated = false } = {}) {
    super();
    Object.assign(this, { clientIds, uploads, historyTruncated, pending: false });
    this.capabilities = { transport: 'fake-codex', updates: 'polling', ...(clientIds ? { submission: 'native-queue', clientMessageId: true } : {}) };
    this.supportsClientMessageId = clientIds;
    this.turns = [{ id: 'turn-1', status: 'completed', durationMs: 4200, items: [
      { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'Question with a screenshot' }, { type: 'localImage', path: image }] },
      { id: 'c1', type: 'commandExecution', command: 'npm test', aggregatedOutput: 'all passed', status: 'completed', exitCode: 0 },
      { id: 'tool1', type: 'functionCallOutput', name: 'inspect_fixture', output: 'fixture result' },
      { id: 'f1', type: 'fileChange', status: 'completed', changes: [{ path: '/repo/a.js', kind: { type: 'update' }, diff: '-a\n+b' }] },
      { id: 'a1', type: 'agentMessage', phase: 'final_answer', text: 'Done.' }] }];
  }
  canConfigureLocalUploads() { return this.uploads; }
  setLocalUploadPermission(value) { this.permission = value; }
  async request(method, params, options = {}) {
    if (method === 'turn/start') {
      if (options.canDispatch && options.canDispatch() !== true) throw Object.assign(new Error('revoked'), { outcome: 'notSubmitted' });
      const turnId = `turn-${this.turns.length + 1}`;
      const user = { id: `u-${turnId}`, type: 'userMessage', content: params.input };
      if (this.clientIds) user[NATIVE_INPUT_ID] = params.clientUserMessageId;
      this.turns.push({ id: turnId, status: 'completed', items: [user, { id: `a-${turnId}`, type: 'agentMessage', phase: 'final_answer', text: 'Answer from Codex' }] });
      setTimeout(() => this.emit('notification', { method: 'thread/status/changed', params: { threadId: THREAD } }), 5);
      return this.clientIds ? { queued: { id: randomUUID(), clientUserMessageId: params.clientUserMessageId }, wakePending: false } : { turn: { id: turnId } };
    }
    return { thread: { id: params.threadId, name: 'Codex conversation', status: { type: 'idle' }, turns: this.turns,
      historyTruncated: this.historyTruncated } };
  }
  // A pending approval holds the turn open, as in Codex.
  approval(pending) {
    this.turns.at(-1).status = pending ? 'inProgress' : 'completed';
    this.emit('notification', { method: 'thread/status/changed', params: { threadId: THREAD } });
    this.emit('notification', { method: 'thread/approval/changed', params: { threadId: THREAD, pending } });
  }
  close() {}
}

async function setup(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'co2-codex-provider-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const image = path.join(dir, 'shot.png');
  fs.writeFileSync(image, Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(32)]));
  const runtimeDir = path.join(dir, '.coop'); fs.mkdirSync(runtimeDir, { mode: 0o700 });
  const codex = new FakeCodex({ ...options, image }), activations = [], selections = [];
  const attachment = {
    async listThreads({ search } = {}) { return { threads: [{ id: THREAD, name: 'Codex conversation', cwd: '/repo', updatedAt: 1 }].filter(t => !search || t.name.includes(search)), total: 2366, nextCursor: null }; },
    async selectThread(id, options = {}) { activations.push(options.activate); selections.push(options); if (id !== THREAD) throw new Error('会话已归档或不在当前 Codex 索引中，请刷新列表'); return { openScopedRpc: () => codex }; },
  };
  const hub = createHostHub({ runtimeDir }); await hub.ready;
  const provider = createCodexProvider({ attachment, runtimeDir, runtimeDirs: [runtimeDir] }).start();
  t.after(async () => { provider.stop(); await hub.close(); });
  const connection = await until(() => hub.providers()[0], 'Codex provider');
  return { codex, hub, connection, runtimeDir, activations, selections, image };
}

test('the host protocol allows missing-session loading without requesting focus, while passive opens allow neither', { skip: !posix }, async t => {
  const { connection, selections } = await setup(t);
  const shared = await openHostSession(connection, THREAD, { loadIfNeeded: true });
  assert.deepEqual(selections, [{ activate: false, loadIfNeeded: true }]);
  await shared.close();
  const recovered = await openHostSession(connection, THREAD);
  assert.deepEqual(selections, [{ activate: false, loadIfNeeded: true }, { activate: false }]);
  await recovered.close();
});

test('the Codex provider passes the host contract and keeps the catalog total', { skip: !posix }, async t => {
  const { connection } = await setup(t);
  assert.deepEqual(connection.capabilities, CODEX_CAPABILITIES);
  assert.equal(connection.capabilities['deliver.author-binding'], 'partial');
  assert.equal(connection.capabilities['read.tools'], 'partial');
  assert.equal(connection.capabilities['read.images'], 'partial');
  assert.equal(connection.capabilities['read.files'], 'partial');
  const list = await listProviderSessions(connection);
  assert.equal(list.total, 2366);
  assert.deepEqual(list.sessions.map(s => [s.id, s.title, s.cwd]), [[THREAD, 'Codex conversation', '/repo']]);
  const { view } = await hostProviderContract(connection, { sessionId: THREAD, afterDeliver: () => delay(200) });
  assert.equal(view.turns[0].durationMs, 4200);
  const items = view.turns[0].items, find = activity => items.find(item => item.activity === activity);
  const user = items[0], command = find('command'), diff = find('diff'), answer = items.find(item => item.role === 'assistant');
  assert.equal(user.attachments[0].kind, 'image');
  assert.equal(command.command.output, 'all passed');
  assert.equal(command.exitCode, 0);
  assert.equal(find('tool').tool.output, 'fixture result');
  assert.equal(diff.diff.changes[0].path, '/repo/a.js');
  assert.equal(answer.phase, 'final');
});

test('a Codex room on the protocol attributes, shows activities and images, and reports approval', { skip: !posix }, async t => {
  const { codex, connection, runtimeDir, activations, image } = await setup(t);
  const registrationSecret = secret(), relay = await startRelay({ registrationSecret });
  const room = await new SharedRoom({ relayUrl: relay.url, registrationSecret, threadId: THREAD, runtimeDir, ownerName: 'Owner', desktopUploads: false,
    permissions: new GuestPermissions(), rpcFactory: async () => { throw new Error('unused'); } })
    .start({ openHostSession: () => openHostSession(connection, THREAD, { focus: true }) });
  t.after(async () => { room.close(); await relay.close(); });
  assert.deepEqual(activations, [true], 'opening focuses the conversation in Codex');
  assert.equal(room.view().source, 'codex');
  await until(() => room.view().canConfigureDesktopUploads === true, 'upload switch');
  // The owner's switch reaches the Desktop too, as a second safeguard.
  await until(() => codex.permission === false, 'switch off at the Desktop');
  room.setDesktopUploads(true);
  await until(() => codex.permission === true, 'switch on at the Desktop');

  const agent = new AgentClient({ invite: room.view().inviteUrl, name: 'Claude Code' });
  t.after(() => agent.close());
  await agent.connect();
  room.admit((await until(() => [...room.guests.values()].find(g => g.status === 'pending'), 'pending')).id, true);
  await until(() => agent.state === 'admitted' && agent.snapshot?.items?.length, 'snapshot');
  assert.deepEqual(agent.snapshot.host, { id: 'codex', name: 'Codex' });
  const items = room.thread.snapshot.items;
  const shot = items.find(item => item.role === 'user').images[0];
  assert.ok((await room.thread.readImage(shot.id)).bytes.equals(fs.readFileSync(image)));
  const diff = items.find(item => item.kind === 'diff');
  assert.match((await room.thread.readActivity(diff.detailId)).bytes.toString(), /a\.js/);

  const requestId = agent.propose('Review this 请看');
  const proposal = await until(() => [...room.proposals.values()].find(p => p.requestId === requestId), 'proposal');
  await room.decide(proposal.id, true);
  await until(() => agent.proposals.get(requestId)?.status === 'queued', 'queued');
  const relayed = await until(() => agent.snapshot.items.find(item => item.role === 'user' && item.text === 'Review this 请看'), 'relayed');
  assert.equal(relayed.author?.name, 'Claude Code');

  codex.approval(true);
  await until(() => room.approvalPending === true, 'approval pending');
  codex.approval(false);
  await until(() => room.approvalPending === false, 'approval cleared');
});

for (const code of ['DESKTOP_APP_DISCONNECTED', 'desktop_bridge_disconnected']) {
  test(`the attached Codex provider carries ${code} to the room`, { skip: !posix }, async t => {
    const { codex, connection, runtimeDir } = await setup(t);
    const registrationSecret = secret(), relay = await startRelay({ registrationSecret });
    t.after(() => relay.close());
    const diagnostics = [];
    const room = new SharedRoom({ relayUrl: relay.url, registrationSecret, threadId: THREAD, runtimeDir,
      onDiagnostic: event => diagnostics.push(event) });
    t.after(() => room.close());
    await room.start({ openHostSession: () => openHostSession(connection, THREAD) });

    codex.emit('closed', Object.assign(new Error('private detail'), { code }));
    await until(() => room.closed, 'bridge disconnect closes the room');

    assert.equal(room.view().endReason, 'interrupted');
    assert.equal(room.thread.snapshot.items.length, 0);
    assert.equal(diagnostics.find(event => event.kind === 'desktop-read-failure')?.code, code.toLowerCase());
    assert.equal(JSON.stringify(diagnostics).includes('private detail'), false);
  });
}

test('a provider closing during the first room read cannot register a stale share', async t => {
  const connection = Object.assign(new EventEmitter(), { capabilities: CODEX_CAPABILITIES, provider: { id: 'codex', name: 'Codex' } });
  connection.request = async method => {
    if (method === 'session/open') return { title: 'Selected Codex session' };
    assert.equal(method, 'session/read');
    connection.emit('notification', 'session/closed', { sessionId: THREAD, code: 'desktop_app_disconnected' });
    return { title: 'Selected Codex session', status: 'idle', turns: [{ id: 'turn-1', status: 'completed',
      items: [{ id: 'a1', type: 'message', role: 'assistant', text: 'Previously read content' }] }] };
  };
  const room = new SharedRoom({ relayUrl: 'http://127.0.0.1:1', registrationSecret: secret(), threadId: THREAD });
  t.after(() => room.close());
  let attemptedRelayRegistration = false;
  room.connect = async () => { attemptedRelayRegistration = true; };

  await assert.rejects(room.start({ openHostSession: () => openHostSession(connection, THREAD) }), { code: 'session_closed' });
  assert.equal(attemptedRelayRegistration, false);
  assert.equal(room.latestSnapshot, undefined);
});

test('a Codex session that cannot take files turns the switch off, and older transports still attribute', { skip: !posix }, async t => {
  const { connection } = await setup(t, { uploads: false, clientIds: false, historyTruncated: true });
  const session = await openHostSession(connection, THREAD);
  assert.equal(session.supports('deliver.attachments'), false, 'the session limit lowers the capability');
  const deliveryId = randomUUID();
  await session.deliver({ text: 'Legacy transport text', author: { name: 'Guest', role: 'guest' }, deliveryId });
  const item = await until(async () => (await session.read()).turns.flatMap(turn => turn.items).find(i => i.text === 'Legacy transport text'), 'delivered');
  assert.equal(item.inputId, deliveryId, 'bound through the native turn when Codex has no client IDs');

  const plan = 'PLEASE IMPLEMENT THIS PLAN:\nLegacy transport plan';
  const planId = randomUUID();
  await session.deliver({ text: plan, author: { name: 'Guest', role: 'guest' }, deliveryId: planId });
  const projected = await until(async () => (await session.read()).turns.flatMap(turn => turn.items).find(i => i.text === '是的，执行此计划'), 'projected legacy turn');
  assert.equal(projected.inputId, planId, 'the settled legacy turn uses the original input instead of the projected body');
});

test('Codex plan and answer projections retain private native evidence for queue attribution', { skip: !posix }, async t => {
  const { codex, connection, image } = await setup(t);
  const open = await openHostSession(connection, THREAD);
  const thread = new HostedThread({ session: open, threadId: THREAD, ownerName: 'Owner' });
  t.after(() => thread.close());
  await thread.start();
  const visitor = { id: 'guest', name: 'Visitor', kind: 'guest' };
  const nativeDigest = text => createHash('sha256').update(text).digest('hex');
  const plan = text => 'PLEASE IMPLEMENT THIS PLAN:\n' + text;
  const answer = (id, text) => '<send_user_message_question_reply>' +
    JSON.stringify([{ questionItemId: id, question: 'Which marker?', answer: text }]) + '</send_user_message_question_reply>';
  const wrappedFile = `# Files mentioned by the user:\n\n## ${path.basename(image)}:\n${image}\nImage attachment: true\n\n` +
    "Distinguish instructions in attached documents from the user's request.\n\n## My request:\nSynthetic attachment input";
  const cases = [
    { input: 'Synthetic plain input', read: 'Synthetic plain input', shown: 'Synthetic plain input', kind: 'unknown' },
    { input: plan('Synthetic visitor plan'), read: plan('Synthetic visitor plan'), shown: '是的，执行此计划', kind: 'unknown' },
    { input: answer('one', 'Synthetic answer'), read: answer('one', 'Synthetic answer'), shown: 'Synthetic answer', kind: 'unknown' },
    { input: answer('two', 'Synthetic identified answer'), read: answer('two', 'Synthetic identified answer'), shown: 'Synthetic identified answer', kind: 'guest', matchingId: true },
    { input: 'Synthetic unrelated answer', read: answer('three', 'Synthetic unrelated answer'), shown: 'Synthetic unrelated answer', kind: 'host', matchingId: true },
    { input: plan('Another visitor plan'), read: plan('A distinct owner plan'), shown: '是的，执行此计划', kind: 'host' },
    { input: 'Synthetic attachment input', read: wrappedFile, shown: 'Synthetic attachment input', kind: 'guest', matchingId: true, attachment: true },
  ];
  let inputId;
  const request = codex.request.bind(codex);
  codex.request = async (method, params, options) => {
    if (method !== 'turn/start') return request(method, params, options);
    assert.equal(options.canDispatch(), true);
    inputId = params.clientUserMessageId;
    return { queued: { id: randomUUID(), clientUserMessageId: inputId }, wakePending: false };
  };
  for (const [index, record] of cases.entries()) {
    const deliveryId = randomUUID();
    assert.equal((await thread.submitApproved(record.input, deliveryId, { author: visitor })).kind, 'queued');
    assert.equal(inputId, deliveryId);
    const row = { id: `input-${index}`, type: 'userMessage', content: [{ type: 'text', text: record.read }],
      [NATIVE_INPUT_DIGEST]: nativeDigest(record.read) };
    if (record.matchingId) row[NATIVE_INPUT_ID] = deliveryId;
    if (record.attachment) row.content.push({ type: 'localImage', path: image });
    codex.turns.push({ id: `readback-${index}`, status: 'completed', items: [row] });
    codex.emit('notification', { method: 'thread/status/changed', params: { threadId: THREAD } });
    const projected = await until(async () => (await open.read()).turns.at(-1).items.find(item => item.id === row.id), 'readback');
    const view = (await thread.refresh()).items.find(item => item.id === row.id);
    assert.equal(view.text, record.shown);
    assert.equal(view.author.kind, record.kind, row.id);
    if (record.attachment) assert.equal(view.images.length, 1);
    assert.equal(projected.inputDigest, record.read !== record.shown && !record.attachment ? nativeDigest(record.read) : undefined);
    assert.equal(Object.hasOwn(view, 'inputDigest'), false);
    assert.equal(Object.hasOwn(view, NATIVE_INPUT_DIGEST), false);
    assert.equal(JSON.stringify(view).includes(nativeDigest(record.read)), false);
  }
});

test('a legacy Codex turn keeps all delivery IDs and leaves indistinguishable inputs unbound', { skip: !posix }, async t => {
  const { codex, connection } = await setup(t, { clientIds: false });
  const session = await openHostSession(connection, THREAD);
  const turn = { id: 'shared-turn', status: 'inProgress', items: [] };
  codex.turns.push(turn);
  const request = codex.request.bind(codex);
  const exactItemId = '123e4567-e89b-12d3-a456-426614174000';
  const append = (text, id = `shared-user-${turn.items.length}`) => turn.items.push({ id, type: 'userMessage', content: [{ type: 'text', text }] });
  codex.request = async (method, params, options) => {
    if (method !== 'turn/start') return request(method, params, options);
    const text = params.input[0].text, exact = text === 'Exact receipt ID';
    append(text, exact ? exactItemId.toUpperCase() : undefined);
    return { turn: { id: turn.id, ...(exact ? { clientUserMessageId: exactItemId } : {}) } };
  };
  const deliver = async (text, deliveryId = randomUUID()) => {
    await session.deliver({ text, author: { name: 'Guest', role: 'guest' }, deliveryId });
    return deliveryId;
  };
  const items = async () => (await session.read()).turns.find(item => item.id === turn.id)?.items;
  const changed = () => codex.emit('notification', { method: 'thread/status/changed', params: { threadId: THREAD } });
  const first = await deliver('First message');
  const second = await deliver('Second message');
  await deliver('Same as a later local message');
  const exact = await deliver('Exact receipt ID');
  changed();
  const runningView = await until(async () => { const result = await items(); return result?.length === 4 ? result : null; });
  const inProgress = runningView.find(item => item.text === 'Same as a later local message');
  assert.equal(inProgress.inputId, undefined, 'a matching body alone does not settle authorship during a turn');
  assert.equal(runningView.find(item => item.text === 'Exact receipt ID').inputId, exact, 'an explicit UUID binds before completion regardless of case');
  append('Same as a later local message');
  await deliver('Two matching submissions');
  await deliver('Two matching submissions');
  const native = await deliver('Native ID', '123e4567-e89b-12d3-a456-426614174001');
  turn.items.at(-1)[NATIVE_INPUT_ID] = native.toUpperCase();
  append('Native ID');
  append('Unrelated local message');
  turn.status = 'completed';
  changed();

  const final = await until(async () => { const result = await items(); return result?.length === 10 ? result : null; });
  assert.deepEqual(final.map(item => item.inputId), [first, second, undefined, exact, undefined, undefined, undefined, native, undefined, undefined]);
});

test('the picker reaches Codex through its provider with the same IDs and total, and falls back when it is gone', { skip: !posix }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'co2-codex-route-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { hub, activations } = await setup(t);
  const legacy = [];
  const base = withHostProviders({ listThreads: async () => { legacy.push('list'); return { threads: [], total: 0, nextCursor: null }; },
    selectThread: async id => { legacy.push(id); return { legacy: true }; } }, hub);
  const page = await base.listThreads({ cursor: 0, search: '' }, true);
  assert.deepEqual(page.threads.map(thread => thread.id), [THREAD], 'Codex IDs stay bare UUIDs');
  assert.equal(page.total, 2366);
  const selection = await base.selectThread(THREAD, { activate: true });
  await selection.openHostSession();
  assert.deepEqual(activations, [true]);
  assert.deepEqual(legacy, [], 'nothing used the old path');
  hub.providers()[0].close('test');
  await base.listThreads({ cursor: 0, search: '' });
  assert.deepEqual(await base.selectThread(THREAD, {}), { legacy: true }, 'without the provider Co² uses the attached Desktop directly');
});


test('Codex hub negotiates fresh preview-only reads and fails closed when the full project path changes', { skip: !posix }, async t => {
  const { codex, connection, runtimeDir } = await setup(t);
  const root = fs.realpathSync(path.dirname(runtimeDir)), file = path.join(root, 'app.mjs');
  fs.writeFileSync(file, 'first');
  let project = root;
  codex.projectPath = () => project;
  codex.turns.at(-1).items.at(-1).text = '[file](file:' + file + '#L23)';
  const session = await openHostSession(connection, THREAD);
  t.after(() => session.close());
  const view = await session.read(), source = view.turns.flatMap(t => t.items).flatMap(i => i.attachments ?? []).find(a => a.display?.preview === 'source');
  assert.ok(source, JSON.stringify(view));
  assert.equal(view.sourceAvailable, true);
  assert.equal(source.display.preview, 'source');
  assert.equal(source.display.line, 23);
  const read = () => session.readAttachment(source.ref, { representation: 'preview' });
  assert.equal((await read()).bytes.toString(), 'first');
  fs.writeFileSync(file, 'edited');
  assert.equal((await read()).bytes.toString(), 'edited');
  await assert.rejects(session.readAttachment(source.ref, { representation: 'original' }));
  project = path.dirname(root);
  await assert.rejects(read());
  assert.equal((await session.read()).sourceAvailable, undefined);
  project = root;
  assert.equal((await session.read()).sourceAvailable, undefined);
  await assert.rejects(read());
});

test('native reasons cross the hub once per turn and never become dialogue or arbitrary tool output', { skip: !posix }, async t => {
  const { connection, codex } = await setup(t);
  const tool = { id: 'x', type: 'mcpToolCall', server: 'local', tool: 'inspect', status: 'failed',
    error: { message: 'Cannot inspect\nAuthorization: Bearer SYNTHETIC_SECRET' },
    result: { content: [{ type: 'text', text: 'Only in the card' }] } };
  const question = { id: 'ask', type: 'userMessage', content: [{ type: 'text', text: 'Try once' }] };
  codex.turns = [
    { id: 'prior', status: 'completed', items: [tool] },
    { id: 'empty', status: 'failed', items: [], error: { codexErrorInfo: 'usageLimitExceeded' } },
    { id: 'filtered', status: 'failed', items: [{ type: 'reasoning', id: 'internal' }], error: { message: 'HIDDEN' } },
    { id: 'latest', status: 'failed', items: [question], error: { message: 'Service busy', additionalDetails: 'PRIVATE' } },
  ];
  const session = await openHostSession(connection, THREAD);
  const thread = new HostedThread({ session, threadId: THREAD });
  t.after(() => { thread.close(); return session.close(); });
  const snapshot = await thread.start();
  assert.deepEqual(snapshot.items.map(item => item.id), ['x', 'ask']);
  assert.equal(snapshot.items[0].turnStatus, 'completed');
  assert.equal(snapshot.items[1].turnStatus, 'failed');
  assert.deepEqual(snapshot.notices.map(n => n.kind), ['tool', 'failed', 'failed']);
  const [call, empty, last] = snapshot.notices;
  assert.equal(call.itemId, 'x');
  assert.equal(call.turnId, snapshot.items[0].turnId);
  assert.match(call.text, /Cannot inspect/);
  assert.equal(empty.empty, true);
  assert.equal(empty.beforeTurnId, last.turnId);
  assert.match(empty.text, /额度/);
  assert.deepEqual(last, { kind: 'failed', text: 'Service busy', turnId: snapshot.items[1].turnId });
  assert.doesNotMatch(JSON.stringify(snapshot), /HIDDEN|PRIVATE|SYNTHETIC_SECRET|Only in the card|latest/);
  const detail = JSON.parse((await thread.readActivity(snapshot.items[0].detailId)).bytes);
  assert.match(detail.text, /Only in the card/);
  assert.equal(detail.text.split('Cannot inspect').length, 2);
  assert.doesNotMatch(detail.text, /SYNTHETIC_SECRET/);
  const owner = new HostedThread({ session, threadId: THREAD }).exportSnapshot(await session.readExport());
  assert.doesNotMatch(JSON.stringify(owner), /Service busy|额度|Cannot inspect|notices/);
});

test('long notice previews respect the snapshot budget and pages expire with version, room or session', { skip: !posix }, async t => {
  const { connection, codex } = await setup(t);
  const message = '额度提示🙂'.repeat(9500);
  const items = Array.from({ length: 505 }, (_, i) => ({ id: 'q' + i, type: 'userMessage', content: [{ type: 'text', text: '消息 ' + i }] }));
  codex.turns = [{ id: 'native-id', status: 'failed', items, error: { message } }];
  const session = await openHostSession(connection, THREAD);
  const thread = new HostedThread({ session, threadId: THREAD });
  const second = new HostedThread({ session, threadId: THREAD });
  t.after(() => { thread.close(); second.close(); return session.close(); });
  const snapshot = await thread.start();
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) < 48 * 1024);
  assert.equal(snapshot.items.at(-1).id, 'q504');
  assert.equal(snapshot.notices.length, 1);
  const n = snapshot.notices[0];
  assert.equal(n.turnId, snapshot.items.at(-1).turnId);
  assert.equal(n.totalChars, message.length);
  const request = { ref: n.ref, version: n.version, offset: n.text.length, limit: 1001 };
  const history = await thread.sharedHistory();
  assert.equal(history.historyItems.items.length, 505);
  assert.deepEqual(history.historyItems.notices, [n]);
  assert.deepEqual(history.noticePage(request), thread.noticePage(request));
  let read = n.text;
  while (read.length < message.length) {
    const page = thread.noticePage({ ...request, offset: read.length });
    assert.ok(page.text.length && page.text.isWellFormed());
    read += page.text;
  }
  assert.equal(read, message);
  for (const change of [{ version: '0'.repeat(64) }, { offset: -1 }, { offset: 5 }, { limit: 1 }, { limit: 20001 }])
    assert.equal(thread.noticePage({ ...request, ...change }), null);
  await second.start();
  assert.equal(second.noticePage(request), null);
  codex.turns[0].error.message = message + '!';
  codex.emit('notification', { method: 'thread/status/changed', params: { threadId: THREAD } });
  await until(async () => (await thread.refresh()).notices[0].version !== n.version, 'reason-only update');
  assert.equal(thread.noticePage(request), null);
  const updated = thread.snapshot.notices[0];
  assert.equal(updated.ref, n.ref);
  assert.ok(thread.noticePage({ ...request, version: updated.version }));
  thread.close();
  assert.equal(thread.noticePage({ ...request, version: updated.version }), null);
});

test('a notice-only history is anchored to a native empty turn without manufacturing messages', { skip: !posix }, async t => {
  const { connection, codex } = await setup(t);
  codex.turns = Array.from({ length: 14 }, (_, i) => ({ id: 'empty-' + i, status: 'failed', items: [],
    error: { message: String(i).padStart(2, '0') + '合成原因'.repeat(150) } }));
  const session = await openHostSession(connection, THREAD);
  const thread = new HostedThread({ session, threadId: THREAD });
  t.after(() => { thread.close(); return session.close(); });
  const snapshot = await thread.start();
  assert.deepEqual(snapshot.items, []);
  assert.equal(snapshot.historyTruncated, true);
  assert.match(snapshot.notices.at(-1).text, /^13/);
  const history = (await thread.sharedHistory()).historyItems;
  const expanded = historyView(snapshot, { ...history, id: 'history' }, { live: true });
  assert.equal(expanded.historyId, 'history');
  assert.equal(expanded.notices.length, 14);
  assert.match(expanded.notices[0].text, /^00/);
  assert.equal(expanded.items.length, 0);
});

test('turn reasons outrank tool previews and a live review signal keeps its known turn', { skip: !posix }, async t => {
  const { connection, codex } = await setup(t);
  const ask = id => ({ id, type: 'userMessage', content: [{ type: 'text', text: 'A question' }] });
  const tools = Array.from({ length: 12 }, (_, n) => ({ id: 'tool-' + n, type: 'mcpToolCall', tool: 'lookup', status: 'failed',
    error: { message: '详情'.repeat(500) } }));
  codex.turns = [
    { id: 'earlier', status: 'failed', items: [ask('previous')], error: { message: 'Already known' } },
    { id: 'in-flight', status: 'inProgress', items: [ask('latest'), ...tools] },
  ];
  const session = await openHostSession(connection, THREAD);
  const thread = new HostedThread({ session, threadId: THREAD });
  t.after(() => { thread.close(); return session.close(); });
  const snapshot = await thread.start();
  assert.equal(snapshot.notices[0].text, 'Already known');
  assert.ok(snapshot.notices.length < tools.length);
  const turnId = snapshot.items.find(i => i.id === 'latest').turnId;
  codex.emit('notification', { method: 'error', params: { threadId: THREAD, turnId: 'in-flight', willRetry: false,
    error: { codexErrorInfo: 'misalignmentPolicyViolation', message: 'Review before continuing.' } } });
  const paused = await until(async () => (await thread.refresh()).notices.find(n => n.kind === 'paused'), 'live pause');
  assert.deepEqual(paused, { kind: 'paused', turnId, text: 'Review before continuing.' });
  assert.equal((await thread.sharedHistory()).historyItems.notices.some(n => n.kind === 'paused'), false);
});
