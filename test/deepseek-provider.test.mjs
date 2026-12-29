import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createDeepseekProvider, deepseekView, DEEPSEEK_CAPABILITIES } from '../lib/deepseek-provider.mjs';
import { createHostHub } from '../lib/host-hub.mjs';
import { normalizeView } from '../lib/host-protocol.mjs';
import { hostProviderContract } from './helpers/host-contract.mjs';
import { withProviderApi, untilApi } from './helpers/share-api.mjs';
import { harnessNode, subscribeHarness } from '../plugins/deepseek-harness/index.mjs';

test('native hot unload cancels polling before Cordis services become inactive', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let active = true, polls = 0, cleanup, removed = 0;
  const ctx = { effect(fn) { cleanup = fn(); return cleanup; }, on() { return () => removed++; },
    get agents() { assert.ok(active, 'accessed an inactive Cordis service'); return { list() { polls++; return [{ id: 'main' }]; } }; } };
  const changes = [];
  subscribeHarness(ctx, (kind, id) => changes.push([kind, id]));
  t.mock.timers.tick(1000); assert.equal(polls, 1);
  cleanup(); active = false; t.mock.timers.tick(5000);
  assert.equal(polls, 1); assert.equal(removed, 5); assert.deepEqual(changes, [['changed', 'main']]);
});

test('Electron lacking ChaCha uses only its bundled verified Node; missing crypto fails closed', () => {
  const executable = '/Applications/Harness.app/Contents/MacOS/Harness'; let called;
  assert.equal(harnessNode({ executable, platform: 'darwin', ciphers: [], probe: (file, args) => { called = { file, args }; } }), '/Applications/Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node');
  assert.match(called.args[1], /chacha20-poly1305/);
  assert.throws(() => harnessNode({ executable, ciphers: [], probe: () => { throw new Error('missing runtime'); } }), /missing runtime/);
  assert.equal(harnessNode({ executable: '/node', ciphers: ['chacha20-poly1305'], probe: () => assert.fail('unnecessary probe') }), '/node');
});

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'co2-deepseek-'));
  await fs.chmod(dir, 0o700);
  const events = [], agents = new Map(); let listener, pending = false, readCount = 0;
  const append = (type, data, time = events.length * 1000) => events.push({ type, data, time, seq: events.length });
  append('turn/start', { turn: 1 });
  append('user/message', { id: 'u', role: 'user', content: [{ type: 'text', text: 'Question' }], source: { kind: 'user' } });
  append('assistant/message', { message: { content: [{ type: 'text', text: 'Answer' }, { type: 'reasoning', text: 'PRIVATE REASONING' }] } });
  append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  const session = { id: 'main', header: { cwd: '/synthetic', createdAt: 1000 }, inheritedEventCount: 0,
    get seq() { return events.length; }, snapshotEvents(from = 0) { readCount++; return events.slice(from); } };
  const agent = { id: session.id, session, status: 'idle', followup(message) {
    append('agent/inbox/spliced', { inserted: [message] });
    append('turn/start', { turn: 2 }); append('user/message', message);
    append('assistant/message', { message: { content: [{ type: 'text', text: 'Synthetic reply' }] } });
    append('turn/end', { turn: 2, reason: { kind: 'completed' } }); listener('changed', session.id);
  } };
  agents.set('main', agent);
  agents.set('child', { ...agent, id: 'child', session: { ...session, id: 'child', header: { cwd: '/synthetic', origin: 'subagent' } } });
  const runtime = { listAgents: () => [...agents.values()], getAgent: id => agents.get(id), title: () => 'Synthetic Harness',
    approvalPending: () => pending, subscribe(fn) { listener = fn; return () => {}; },
    readAttachment: async () => Buffer.from('fixture'), saveAttachment: async () => { throw new Error('unexpected'); } };
  const hub = createHostHub({ runtimeDir: dir }); await hub.ready;
  const provider = createDeepseekProvider({ runtime, runtimeDirs: [dir] }); provider.start();
  t.after(async () => { provider.stop(); await hub.close(); await fs.rm(dir, { recursive: true, force: true }); });
  for (let i = 0; i < 100 && !hub.providers().length; i++) await delay(10);
  const connection = hub.providers()[0]; assert.ok(connection);
  return { dir, hub, provider, connection, session, agent, agents, runtime, events, append, readCount: () => readCount,
    close() { agents.delete('main'); listener('closed', 'main'); },
    approval(value) { pending = value; listener('changed', 'main'); } };
}

test('Harness passes the common host contract through the real authenticated hub', async t => {
  const s = await setup(t); await hostProviderContract(s.connection, { sessionId: 'main' });
});

test('catalog reads metadata only and excludes child sessions; unopened bodies fail closed', async t => {
  const s = await setup(t);
  const list = await s.connection.request('sessions/list', {});
  assert.deepEqual(list.sessions.map(s => s.id), ['main']); assert.equal(s.readCount(), 0);
  await assert.rejects(s.connection.request('session/open', { sessionId: 'child' }), { code: 'session_unavailable' });
  await assert.rejects(s.connection.request('session/read', { sessionId: 'main' }), { code: 'session_not_open' });
});

test('message projection drops reasoning, system context and subagent tools, maps plan and applied diff', () => {
  const events = [
    ['turn/start', {}], ['system/message', { text: 'SECRET' }],
    ['user/message', { source: { kind: 'user', rpcId: 'co2-019b0000-0000-7000-8000-000000000001' }, content: [{ type: 'text', text: 'hi' }] }],
    ['user/message', { source: { kind: 'injected' }, content: [{ type: 'text', text: 'SECRET' }] }],
    ['assistant/message', { message: { content: [{ type: 'reasoning', text: 'SECRET' }, { type: 'text', text: 'hello' }] } }],
    ['tool/call', { callId: 'sub', name: 'subagent', arguments: '{}' }],
    ['tool/result', { message: { toolCallId: 'sub', content: [{ type: 'text', text: 'SECRET' }] } }],
    ['tool/call', { callId: 'cmd', name: 'bash', arguments: '{"command":"echo ok"}' }],
    ['tool/result', { message: { toolCallId: 'cmd', content: [{ type: 'text', text: 'ok' }] } }],
    ['tool/call', { callId: 'edit', name: 'apply_patch', arguments: '{}' }],
    ['tool/result', { message: { toolCallId: 'edit', content: [] }, meta: { diffs: [{ path: 'a', oldText: 'old', newText: 'new' }] } }],
    ['todo/write', { todos: [{ content: 'verify', status: 'in_progress' }] }],
    ['turn/end', { reason: { kind: 'completed' } }],
  ].map(([type, data], seq) => ({ type, data, seq, time: seq * 100 }));
  const view = normalizeView(deepseekView(events, { title: 'test' }), DEEPSEEK_CAPABILITIES);
  assert.equal(JSON.stringify(view).includes('SECRET'), false);
  const items = view.turns[0].items;
  assert.equal(items.find(i => i.role === 'user').inputId, '019b0000-0000-7000-8000-000000000001');
  assert.equal(items.find(i => i.activity === 'plan').plan.steps[0].status, 'running');
  assert.equal(items.find(i => i.activity === 'command').command.output, 'ok');
  assert.equal(items.find(i => i.activity === 'diff').diff.changes[0].diff, '-old\n+new');
  assert.equal(view.turns[0].durationMs, 1200);
});

test('duplicate delivery is idempotent and cannot resolve native approval', async t => {
  const s = await setup(t); s.hub.handle('delivery/confirm', () => ({ allowed: true }));
  await s.connection.request('session/open', { sessionId: 'main' }); s.approval(true);
  const params = { sessionId: 'main', deliveryId: randomUUID(), text: 'repeat', author: { name: 'Test', role: 'agent' } };
  await Promise.all([s.connection.request('session/deliver', params), s.connection.request('session/deliver', params)]);
  await s.connection.request('session/deliver', params);
  assert.equal(s.events.filter(e => e.type === 'user/message' && e.data.source.rpcId === `co2-${params.deliveryId}`).length, 1);
  assert.equal((await s.connection.request('session/read', { sessionId: 'main' })).approvalPending, true);
  await assert.rejects(s.connection.request('approval/respond', { sessionId: 'main' }), { code: 'method_not_found' });
});

test('revocation or replacing the live agent while confirmation waits prevents submission', async t => {
  const s = await setup(t); await s.connection.request('session/open', { sessionId: 'main' });
  const params = { sessionId: 'main', deliveryId: randomUUID(), text: 'never submit', author: { name: 'Test', role: 'guest' } };
  s.hub.handle('delivery/confirm', () => { s.agents.set('main', { ...s.agent }); return { allowed: true }; });
  await assert.rejects(s.connection.request('session/deliver', params), { code: 'session_replaced', outcome: 'notSubmitted' });
  assert.equal(s.events.some(e => e.data?.content?.[0]?.text === params.text), false);
});

test('attachment capabilities are scoped to the selected session and revoked on close', async t => {
  const s = await setup(t);
  s.append('user/message', { source: { kind: 'user' }, content: [{ type: 'file', attachment: { attachmentId: 'fixture', name: 'fixture.txt', bytes: 7 } }] });
  await s.connection.request('session/open', { sessionId: 'main' });
  const view = await s.connection.request('session/read', { sessionId: 'main' });
  const ref = view.turns.flatMap(t => t.items).flatMap(i => i.attachments ?? [])[0].ref;
  const params = { sessionId: 'main', ref, offset: 0, length: 7 };
  assert.equal(Buffer.from((await s.connection.request('session/readAttachment', params)).data, 'base64').toString(), 'fixture');
  await assert.rejects(s.connection.request('session/readAttachment', { ...params, ref: 'arbitrary-path' }), { code: 'invalid_attachment' });
  await s.connection.request('session/close', { sessionId: 'main' });
  await assert.rejects(s.connection.request('session/readAttachment', params), { code: 'session_not_open' });
});

test('session disposal actively closes the share', async t => {
  const s = await setup(t); await s.connection.request('session/open', { sessionId: 'main' });
  const notice = new Promise(resolve => s.connection.on('notification', (method, params) => { if (method === 'session/closed') resolve(params); }));
  s.close(); assert.equal((await notice).sessionId, 'main');
  await assert.rejects(s.connection.request('session/read', { sessionId: 'main' }), { code: 'session_not_open' });
});

test('native Harness fork uses an inclusive frozen boundary, preserves the workspace and delivers only to the seeded child', async t => {
  const s = await setup(t), { connection, runtime, agent, session } = s;
  s.events[1].data.content.push({ type: 'file', attachment: { attachmentId: 'inherited', name: 'fixture.txt', bytes: 7 } });
  assert.deepEqual(await connection.request('sessions/project', { sessionId: 'main' }), { sessionId: 'main', cwd: session.header.cwd });
  assert.deepEqual(await connection.request('sessions/project', { sessionId: 'missing' }), { sessionId: 'missing', cwd: null });
  const query = () => connection.request('sessions/forkStatus', { sessionId: 'main' });
  const fork = () => connection.request('sessions/fork', { sessionId: 'main', operationId: randomUUID() });
  assert.deepEqual(await query(), { status: 'unavailable', reason: 'version' });
  runtime.canFork = () => true;
  let calls = 0;
  const copied = [];
  runtime.fork = (id, atSeq) => {
    calls++;
    assert.equal(id, 'main'); assert.equal(atSeq, s.events.length - 1);
    copied.push(...structuredClone(s.events.slice(0, atSeq + 1)));
    // This source message arrives after the explicit boundary.
    s.append('user/message', { role: 'user', content: [{ type: 'text', text: 'only-A' }], source: { kind: 'user' } });
    const sessionId = 'session-' + randomUUID();
    const child = { id: sessionId, header: { ...session.header, isSeeded: true }, inheritedEventCount: copied.length,
      get seq() { return copied.length; }, snapshotEvents: from => copied.slice(from) };
    s.agents.set(sessionId, { id: sessionId, status: 'idle', session: child, followup(message) {
      copied.push({ type: 'turn/start', data: { turn: 2 }, seq: copied.length, time: 4100 });
      copied.push({ type: 'user/message', data: message, seq: copied.length, time: 4200 });
    } });
    return { sessionId };
  };
  agent.status = 'running'; await assert.rejects(fork(), { outcome: 'notSubmitted' });
  agent.status = 'idle'; s.approval(true); await assert.rejects(fork(), { outcome: 'notSubmitted' }); s.approval(false);
  assert.deepEqual(await query(), { status: 'native' }); assert.equal(s.readCount(), 0);
  assert.equal(calls, 0);
  const { sessionId } = await fork();
  assert.equal(calls, 1); assert.equal(s.readCount(), 0);
  await connection.request('session/open', { sessionId });
  s.hub.handle('delivery/confirm', () => ({ allowed: true }));
  await connection.request('session/deliver', { sessionId, deliveryId: randomUUID(), text: 'only-B', author: { role: 'agent', name: 'Test' } });
  const history = JSON.stringify(await connection.request('session/read', { sessionId }));
  assert.match(history, /Question/); assert.match(history, /Answer/);
  assert.match(history, /only-B/); assert.doesNotMatch(history, /only-A|PRIVATE REASONING/);
  assert.doesNotMatch(JSON.stringify(s.events), /only-B/);
  await connection.request('session/close', { sessionId });
  await connection.request('session/open', { sessionId });
  const reopened = await connection.request('session/read', { sessionId });
  const [file] = reopened.turns.flatMap(t => t.items).flatMap(i => i.attachments ?? []);
  assert.equal(file.name, 'fixture.txt');
  const chunk = await connection.request('session/readAttachment', { sessionId, ref: file.ref, offset: 0, length: 7 });
  assert.equal(Buffer.from(chunk.data, 'base64').toString(), 'fixture');
});

test('Harness refuses subagents and any child with a wrong cut, missing channel or different workspace', async t => {
  const s = await setup(t);
  s.runtime.canFork = () => true;
  for (const bad of ['same', 'no-agent', 'cut', 'cwd', 'delivery']) {
    s.runtime.fork = () => {
      if (bad === 'same') return { sessionId: 'main' };
      const id = randomUUID();
      if (bad !== 'no-agent') s.agents.set(id, { id, followup: bad === 'delivery' ? undefined : () => {},
        session: { ...s.session, id, header: { cwd: bad === 'cwd' ? '/other' : '/synthetic', isSeeded: true },
          inheritedEventCount: s.session.seq + Number(bad === 'cut') } });
      return { sessionId: id };
    };
    await assert.rejects(s.connection.request('sessions/fork', { sessionId: 'main', operationId: randomUUID() }),
      { code: 'fork_unconfirmed', outcome: 'unknown' });
  }
  await assert.rejects(s.connection.request('sessions/fork', { sessionId: 'child', operationId: randomUUID() }), { outcome: 'notSubmitted' });
});

test('the Harness provider handles a share API invite, then reuses its seeded branch and live replies', async t => {
  const s = await setup(t), { runtime, hub, dir, session } = s;
  const runtimeDir = path.join(dir, '.coop'), cwd = path.join(dir, 'project');
  session.header.cwd = cwd;
  await fs.mkdir(cwd);
  const childId = 'api-' + randomUUID();
  let forks = 0;
  runtime.listAgents = () => assert.fail('API selection must be by ID');
  runtime.canFork = () => true;
  runtime.fork = (id, atSeq) => {
    forks++;
    assert.equal(id, 'main');
    assert.equal(atSeq, session.seq - 1);
    const events = structuredClone(s.events);
    const append = (type, data) => events.push({ type, data, seq: events.length, time: events.length * 1000 });
    const child = { id: childId, header: { ...session.header, isSeeded: true }, inheritedEventCount: events.length,
      get seq() { return events.length; }, snapshotEvents: from => events.slice(from) };
    s.agents.set(childId, { id: childId, status: 'idle', session: child, followup(message) {
      append('turn/start', { turn: 2 }); append('user/message', message);
      append('assistant/message', { message: { content: [{ type: 'text', text: 'Synthetic branch reply' }] } });
      append('turn/end', { turn: 2, reason: { kind: 'completed' } });
    } });
    return { sessionId: childId };
  };
  await withProviderApi(t, { hub, runtimeDir, cwd, sessionId: 'main', agent: 'deepseek-harness' },
    async ({ guest, room, rejoin }) => {
      assert.equal(room.threadId, 'deepseek-harness:' + childId);
      assert.ok(guest.snapshot().items.some(item => item.text === 'Answer'));
      assert.doesNotMatch(JSON.stringify(guest.snapshot()), /PRIVATE REASONING/);
      guest.send({ type: 'proposal', requestId: randomUUID(), text: 'Follow up on Harness API fork' });
      const answered = visitor => visitor.snapshot()?.items.some(item => item.text === 'Synthetic branch reply');
      await untilApi(() => answered(guest), 'Harness follow-up');
      assert.ok(answered(await rejoin()));
      assert.equal(forks, 1);
      assert.equal(s.readCount(), 0);
      assert.doesNotMatch(JSON.stringify(s.events), /Follow up on Harness API fork/);
    });
});
