import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { SharedRoom, startOwner, secret } from '../lib/host.mjs';
import { ScopedThread } from '../lib/scoped-thread.mjs';
import { startRelay } from '../lib/relay.mjs';
import { sealedGuest, sealIncoming } from './helpers/e2ee-peers.mjs';
import { AgentClient } from '../lib/agent-client.mjs';
import { createManagerSettings, DEFAULT_MESSAGE_APPROVAL } from '../lib/manager-settings.mjs';
import fs from 'node:fs';

const locales = JSON.parse(fs.readFileSync(new URL('../owner/locales.json', import.meta.url), 'utf8'));

const until = async predicate => {
  for (let i = 0; i < 300; i++) {
    const result = predicate();
    if (result) return result;
    await delay(10);
  }
  throw new Error('Synthetic message policy scenario timed out');
};
class Rpc extends EventEmitter {
  calls = [];
  async request(method, params) {
    if (method === 'turn/start') {
      this.calls.push(params);
      if (this.hold) await this.hold;
      if (this.fail) throw new Error('Synthetic uncertain response');
      return { turn: { id: randomUUID() } };
    }
    assert.ok(['thread/read', 'thread/resume'].includes(method));
    return { thread: { id: params.threadId, name: 'Synthetic thread', status: { type: 'idle' }, turns: [] } };
  }
  close() {}
}
async function fixture(t) {
  const rpc = new Rpc(), room = new SharedRoom({ relayUrl: 'http://127.0.0.1:1', registrationSecret: secret(), threadId: 'synthetic-thread' });
  room.thread = new ScopedThread({ rpc, threadId: room.threadId }); await room.thread.start(); room.state = 'online';
  room.guests.set('guest', { id: 'guest', participantId: 'synthetic-author', name: 'B', status: 'admitted' });
  sealIncoming(room);
  t.after(() => room.close());
  const send = (text, extra = {}) => {
    const requestId = randomUUID(), payload = { type: 'proposal', requestId, text, ...extra };
    room.receive({ type: 'guest-message', guestId: 'guest', payload });
    return { id: `guest:${requestId}`, payload };
  };
  return { rpc, room, send };
}

test('default direct input dispatches once to the shared thread and rejects guest capability fields', async t => {
  const { rpc, room, send } = await fixture(t);
  assert.equal(room.view().requireApproval, false);
  // Sealed frames bypass relay validation, so the host closes the connection.
  const restore = () => room.guests.set('guest', { id: 'guest', participantId: 'synthetic-author', name: 'B', status: 'admitted' });
  for (const invalid of [() => send('invalid', { requireApproval: false }), () => send('invalid', { threadId: 'other' }),
    () => room.receive({ type: 'guest-message', guestId: 'guest', payload: { type: 'set-message-policy', requireApproval: false } })]) {
    invalid(); assert.equal(room.guests.has('guest'), false); restore();
  }
  assert.equal(room.proposals.size, 0);
  const input = send('Exact synthetic input');
  await until(() => room.proposals.get(input.id)?.status === 'accepted');
  const [accepted] = room.view().proposals;
  assert.equal(accepted.preview, 'Exact synthetic input');
  assert.equal(accepted.text, '');
  room.receive({ type: 'guest-message', guestId: 'guest', payload: input.payload });
  assert.deepEqual(rpc.calls, [{ threadId: 'synthetic-thread', input: [{ type: 'text', text: 'Exact synthetic input' }] }]);
  room.guests.get('guest').status = 'pending'; send('not admitted'); assert.equal(room.proposals.size, 1);
});

test('a stale Desktop input fails before dispatch and a new input can proceed after recovery', async t => {
  const { room, rpc, send } = await fixture(t);
  const delivered = [];
  room.deliver = (payload, guestId) => delivered.push({ payload, guestId });
  rpc.validateSubmission = () => { throw Object.assign(new Error('synthetic'), { code: 'DESKTOP_STALE_USER_MESSAGE' }); };
  const blocked = send('first input');
  await until(() => room.proposals.get(blocked.id)?.status === 'failed');
  assert.equal(rpc.calls.length, 0);
  assert.ok(delivered.some(({ payload, guestId }) => guestId === 'guest' && payload.requestId === blocked.payload.requestId &&
    payload.status === 'failed' && payload.message.includes('这条消息尚未发送')));
  delete rpc.validateSubmission;
  room.receive({ type: 'guest-message', guestId: 'guest', payload: blocked.payload });
  assert.equal(rpc.calls.length, 0);
  const fresh = send('first input');
  await until(() => room.proposals.get(fresh.id)?.status === 'accepted');
  assert.equal(rpc.calls.length, 1);
});

test('local policy controls new input; switching off never drains existing pending decisions', async t => {
  const { rpc, room, send } = await fixture(t);
  for (const invalid of ['false', null, 0, undefined]) assert.throws(() => room.setRequireApproval(invalid), /布尔/);
  room.setRequireApproval(true);
  const pending = send('Manual approval'), rejected = send('Manual rejection');
  assert.equal(rpc.calls.length, 0);
  room.setRequireApproval(false);
  assert.equal(room.proposals.get(pending.id).status, 'pending');
  const direct = send('Direct input'); await until(() => room.proposals.get(direct.id)?.status === 'accepted');
  await room.decide(pending.id, true); await room.decide(rejected.id, false);
  assert.equal(room.proposals.get(rejected.id).status, 'rejected');
  assert.deepEqual(rpc.calls.map(c => c.input[0].text), ['Direct input', 'Manual approval']);
  await assert.rejects(room.decide(pending.id, true), /已处理/);
});

test('proposal previews are bounded to one line and cleared when a share ends', async t => {
  const { room, send } = await fixture(t);
  room.setRequireApproval(true);
  const multiline = send('First line\r\nSecond line');
  const long = send('𠮷'.repeat(257));
  const view = id => room.view().proposals.find(proposal => proposal.id === id);
  assert.equal(view(multiline.id).preview, 'First line....');
  assert.equal(view(multiline.id).text, multiline.payload.text);
  assert.equal(view(long.id).preview, '𠮷'.repeat(256) + '....');
  await room.decide(multiline.id, true);
  assert.equal(view(multiline.id).preview, 'First line....');
  assert.equal(view(multiline.id).text, '');
  room.close();
  assert.ok(room.view().proposals.every(proposal => !proposal.text && !proposal.preview));
});

test('an approved input the host Agent refuses is reported as not sent with a fixed reason, never as declined', async t => {
  const { room, send } = await fixture(t);
  room.requireApproval = true;
  const events = []; room.onDiagnostic = event => events.push(event);
  const refusals = [
    ['DESKTOP_QUEUE_DAEMON_UNSUPPORTED', 'notSubmitted', '检测到 Codex 常驻服务接口，当前提交方式无法安全使用，消息尚未提交。'],
    ['DESKTOP_QUEUE_FILE_CONTEXT', 'notSubmitted', '文字中包含 Codex 会识别为附件的文件描述。请通过附件按钮选择文件，或移除文件描述后再发送。'],
    ['provider_specific', 'rejected', '主机 Agent 没有接收这条消息，消息尚未提交，可以重新发送。'],
  ];
  for (const [code, outcome, message] of refusals) {
    room.thread.submitApproved = async () => { throw Object.assign(new Error('Synthetic provider detail <private>'), { code, outcome }); };
    const input = send('Approved synthetic input');
    assert.equal(room.proposals.get(input.id).status, 'pending');
    await room.decide(input.id, true);
    const card = room.view().proposals.find(p => p.id === input.id);
    assert.deepEqual({ status: card.status, message: card.message }, { status: 'failed', message });
    assert.ok(Object.hasOwn(locales.en, message), message);
    assert.deepEqual({ kind: events.at(-1).kind, status: events.at(-1).status, code: events.at(-1).code }, { kind: 'submission', status: 'failed', code });
  }
  const declined = send('Declined synthetic input');
  await room.decide(declined.id, false);
  assert.equal(room.proposals.get(declined.id).status, 'rejected');
  assert.equal(room.proposals.get(declined.id).message, undefined);
});

test('direct inputs check admission again before queued dispatch and never retry uncertain results', async t => {
  const { rpc, room, send } = await fixture(t);
  let release; rpc.hold = new Promise(resolve => { release = resolve; });
  const first = send('Already dispatched'); await until(() => rpc.calls.length === 1);
  const queued = send('Revoke before dispatch'); room.removeGuest('guest'); release();
  // Never written to the thread: reported as not sent, not as the owner declining it.
  await until(() => room.proposals.get(queued.id)?.status === 'failed');
  assert.equal(room.proposals.get(queued.id).message, '提交前授权已失效，消息尚未提交。');
  assert.equal(rpc.calls.length, 1);
  await until(() => room.proposals.get(first.id)?.status === 'accepted');
  room.guests.set('guest', { id: 'guest', name: 'B', status: 'admitted' }); rpc.fail = true;
  const uncertain = send('Uncertain input'); await until(() => room.proposals.get(uncertain.id)?.status === 'unknown');
  room.receive({ type: 'guest-message', guestId: 'guest', payload: uncertain.payload });
  assert.equal(rpc.calls.length, 2);
  room.close(); send('After close'); assert.equal(room.proposals.size, 3);
  assert.throws(() => room.setRequireApproval(false), /不可用/);
});

async function admissionFixture(t, operation, messageApproval) {
  const registrationSecret = secret(), rpc = new Rpc();
  const relay = await startRelay({ registrationSecret }); t.after(() => relay.close());
  const owner = await startOwner({ relayUrl: relay.url, registrationSecret, rpcFactory: async () => rpc,
    managerSettings: createManagerSettings({ messageApproval }),
    ownerDir: new URL('../owner', import.meta.url).pathname }); t.after(() => owner.close());
  const client = async (origin, path, key) => {
    const ws = new WebSocket(origin.replace('http:', 'ws:') + path, { origin, headers: key ? {
      'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) Version/17.2 Mobile/15E148 Safari/604.1',
      'X-Forwarded-For': '192.168.40.23',
    } : {} });
    const messages = [];
    t.after(() => ws.terminate());
    if (key) sealedGuest(ws, { key });
    ws.on('message', b => messages.push(JSON.parse(b))); await once(ws, 'open');
    return { ws, messages, send: m => ws.send(JSON.stringify(m)), next: type => until(() => messages.find(m => m.type === type)) };
  };
  const unauth = await client(owner.baseUrl, '/owner');
  const closed = once(unauth.ws, 'close'); unauth.send({ type: operation, enabled: true }); await closed;
  const local = await client(owner.baseUrl, '/owner');
  local.send({ type: 'auth', token: new URLSearchParams(new URL(owner.url).hash.slice(1)).get('owner') });
  const { settings } = await local.next('state');
  assert.equal(settings.autoAdmitVisitors, false);
  assert.equal(settings.autoAdmitAgents, false);
  for (const input of [{ enabled: 'true' }, { enabled: true, roomId: 'fake' }]) {
    local.send({ type: operation, ...input });
  }
  await until(() => local.messages.filter(m => m.operation === operation).length === 2);
  local.send({ type: 'share', threadId: 'synthetic-thread', autoAdmitVisitors: true, autoAdmitAgents: true });
  const { roomId } = await local.next('share-result'), room = owner.rooms.get(roomId);
  const join = async (sessionId, key = room.e2eeKey) => {
    const peer = await client(relay.url, '/guest', key);
    peer.send({ type: 'join', roomId, inviteToken: room.inviteToken, sessionId, name: '访客' });
    const { guestId } = await peer.next('pending');
    return { ...peer, guestId };
  };
  return { rpc, relay, owner, client, local, roomId, room, join };
}

test('only the local manager enables temporary browser admission after a valid sealed handshake', async t => {
  const { rpc, relay, client, local, roomId, room, join } = await admissionFixture(t, 'set-auto-admit-visitors', { visitor: true, agent: false });
  const approved = await join(secret());
  await until(() => room.guests.get(approved.guestId)?.status === 'pending');
  local.send({ type: 'admit', roomId, guestId: approved.guestId }); await approved.next('admitted');
  const pending = await join(secret()); await until(() => room.guests.has(pending.guestId));
  local.send({ type: 'set-auto-admit-visitors', enabled: true });
  assert.equal((await local.next('visitor-admission-result')).enabled, true);
  assert.equal(room.guests.get(pending.guestId).status, 'pending');
  const status = async inviteToken => {
    const probe = await client(relay.url, '/recovery');
    probe.send({ type: 'status', roomId, inviteToken });
    return probe.next('recovery-status');
  };
  assert.equal((await status(room.inviteToken)).autoAdmitVisitors, true);
  assert.equal((await status(secret())).autoAdmitVisitors, undefined);
  const invalid = await join(secret(), secret());
  await invalid.next('e2ee-failed');
  assert.equal(room.guests.has(invalid.guestId), false);
  const missing = await join(undefined);
  await until(() => room.guests.get(missing.guestId)?.status === 'pending');
  const sessionId = secret();
  const agent = new AgentClient({ invite: room.view().inviteUrl, name: 'Synthetic Agent', sessionId });
  t.after(() => agent.close()); await agent.connect();
  const agentGuest = await until(() => [...room.guests.values()].find(g => g.agent));
  const first = await join(sessionId), second = await join(secret());
  await first.next('admitted'); await second.next('admitted');
  await until(() => first.messages.some(m => m.payload?.type === 'snapshot'));
  assert.equal(agentGuest.status, 'pending', 'a matching pending Agent is never admitted by the switch');
  const label = peer => room.view().guests.find(g => g.id === peer.guestId);
  const visitor = label(first);
  assert.equal(visitor.automatic, true);
  assert.equal(visitor.name, 'iPhone · Safari');
  assert.deepEqual(visitor.device, { platform: 'iPhone', browser: 'Safari' });
  assert.equal(label(second).name, visitor.name);
  assert.notEqual(room.guests.get(first.guestId).participantId, room.guests.get(second.guestId).participantId);
  assert.equal(agentGuest.device, undefined);
  assert.equal('resumeHash' in visitor || 'session' in visitor || 'visitorCode' in visitor, false);
  assert.equal(first.messages.find(m => m.payload?.type === 'visitor-label').payload.name, visitor.name);
  assert.equal(first.messages.some(m => m.payload?.type === 'visitor-recovery'), false);
  assert.equal(room.permissions.grants(room.admissionScope).length, 1);
  const requestId = randomUUID();
  first.send({ type: 'proposal', requestId, text: 'Still requires approval' });
  await until(() => first.messages.some(m => m.payload?.requestId === requestId && m.payload.status === 'pending'));
  assert.equal(rpc.calls.length, 0);
  local.send({ type: 'remove-guest', roomId, guestId: first.guestId });
  await first.next('revoked');
  const removed = await join(sessionId);
  await until(() => room.guests.get(removed.guestId)?.status === 'pending');
  assert.deepEqual(label(removed).device, visitor.device);
  assert.equal(room.guests.get(second.guestId).status, 'admitted');
  local.send({ type: 'set-auto-admit-visitors', enabled: false });
  await second.next('revoked');
  assert.equal(room.guests.get(approved.guestId).status, 'admitted');
  assert.equal(room.guests.get(pending.guestId).status, 'pending');
  const after = await join(secret());
  await until(() => room.guests.get(after.guestId)?.status === 'pending');
  assert.equal(after.messages.some(m => m.type === 'data'), false);
});

test('Agent auto-admission is temporary, role-specific and independent of message review', async t => {
  const { rpc, owner, local, roomId, room, join } = await admissionFixture(t, 'set-auto-admit-agents', DEFAULT_MESSAGE_APPROVAL);
  const connect = async (name, sessionId = secret(), target = room) => {
    const agent = new AgentClient({ invite: target.view().inviteUrl, name, sessionId });
    t.after(() => agent.close());
    await agent.connect();
    const guest = await until(() => [...target.guests.values()].find(g => g.name === name));
    return { agent, guest };
  };
  const manual = await connect('Manual');
  assert.equal(manual.guest.status, 'pending');
  local.send({ type: 'admit', roomId, guestId: manual.guest.id });
  await until(() => manual.agent.snapshot);
  const waiting = await connect('Waiting');
  const toggle = async (role, enabled) => {
    local.send({ type: 'set-auto-admit-' + role + 's', enabled });
    await until(() => local.messages.some(m => m.type === role + '-admission-result' && m.enabled === enabled));
  };
  await toggle('agent', true);
  const duplicate = await connect('Duplicate', waiting.agent.sessionId);
  assert.equal(waiting.guest.status, 'pending');
  assert.equal(duplicate.guest.status, 'pending');
  const browser = await join(secret());
  await until(() => room.guests.get(browser.guestId)?.status === 'pending');
  const sessionId = secret(), direct = await connect('Direct', sessionId);
  await until(() => direct.agent.snapshot);
  assert.equal(direct.guest.automatic, true);
  assert.equal(room.permissions.grants(room.admissionScope).length, 1);
  assert.equal(direct.agent.requireApproval, true);
  const requestId = direct.agent.propose('Still needs approval');
  await until(() => direct.agent.proposals.get(requestId)?.status === 'pending');
  assert.equal(rpc.calls.length, 0);
  await toggle('visitor', true);
  const visitor = await join(sessionId);
  await visitor.next('admitted');
  assert.notEqual(room.guests.get(visitor.guestId).participantId, direct.guest.participantId);
  local.send({ type: 'share', threadId: 'future-thread' });
  const next = await until(() => [...owner.rooms.values()].find(r => r.threadId === 'future-thread' && r.state === 'online'));
  const future = await connect('Future', secret(), next);
  await until(() => future.agent.snapshot);
  local.send({ type: 'remove-guest', roomId: next.roomId, guestId: future.guest.id });
  await until(() => future.agent.endReason === 'revoked');
  assert.equal((await connect('Removed', future.agent.sessionId, next)).guest.status, 'pending');
  await toggle('agent', false);
  await until(() => direct.agent.endReason === 'revoked');
  assert.equal(manual.agent.state, 'admitted');
  assert.equal(room.guests.get(visitor.guestId).status, 'admitted');
  assert.equal((await connect('Returning', sessionId)).guest.status, 'pending');
  assert.equal(waiting.guest.status, 'pending');
});

test('authenticated owner approval controls apply separately to existing and future shares', async t => {
  const registrationSecret = secret(), rpc = new Rpc();
  const relay = await startRelay({ registrationSecret }); t.after(() => relay.close());
  const owner = await startOwner({ relayUrl: relay.url, registrationSecret, rpcFactory: async () => rpc,
    managerSettings: createManagerSettings({ messageApproval: DEFAULT_MESSAGE_APPROVAL }),
    ownerDir: new URL('../owner', import.meta.url).pathname }); t.after(() => owner.close());
  const messages = [], local = new WebSocket(owner.baseUrl.replace('http:', 'ws:') + '/owner', { origin: owner.baseUrl });
  t.after(() => local.terminate()); local.on('message', b => messages.push(JSON.parse(b))); await once(local, 'open');
  const send = m => local.send(JSON.stringify(m));
  send({ type: 'auth', token: new URLSearchParams(new URL(owner.url).hash.slice(1)).get('owner') });
  await until(() => messages.some(m => m.type === 'state'));
  send({ type: 'share', threadId: 'synthetic-thread', requireApproval: 'false' });
  await until(() => messages.some(m => m.type === 'error')); assert.equal(owner.rooms.size, 0);
  send({ type: 'share', threadId: 'synthetic-thread' });
  await until(() => messages.some(m => m.type === 'share-result'));
  const room = [...owner.rooms.values()][0]; assert.equal(room.requireApproval, false);
  const guestMessages = [], guest = new WebSocket(relay.url.replace('http:', 'ws:') + '/guest', { origin: relay.url });
  t.after(() => guest.terminate()); sealedGuest(guest, { key: room.e2eeKey }); guest.on('message', b => guestMessages.push(JSON.parse(b))); await once(guest, 'open');
  guest.send(JSON.stringify({ type: 'join', roomId: room.roomId, inviteToken: room.inviteToken, name: 'Synthetic B' }));
  await until(() => room.guests.size === 1);
  assert.equal(guestMessages.some(m => m.type === 'data'), false);
  send({ type: 'admit', roomId: room.roomId, guestId: [...room.guests.keys()][0] });
  await until(() => guestMessages.some(m => m.payload?.type === 'message-policy' && m.payload.requireApproval === false));
  const directId = randomUUID(); guest.send(JSON.stringify({ type: 'proposal', requestId: directId, text: 'Default direct' }));
  await until(() => guestMessages.some(m => m.payload?.requestId === directId && m.payload.status === 'accepted'));
  await until(() => messages.some(m => m.rooms?.[0]?.proposals.some(p => p.requestId === directId && p.preview === 'Default direct' && p.text === '')));
  assert.ok(guestMessages.filter(m => m.payload?.requestId === directId).every(m => !('preview' in m.payload)));
  send({ type: 'set-message-approval', role: 'visitor', required: true });
  await until(() => guestMessages.some(m => m.payload?.requireApproval === true));
  const pendingId = randomUUID(); guest.send(JSON.stringify({ type: 'proposal', requestId: pendingId, text: 'Requires decision' }));
  await until(() => [...room.proposals.values()].some(p => p.requestId === pendingId));
  assert.equal(rpc.calls.length, 1); assert.equal(room.view().requireApproval, true);

  send({ type: 'share', threadId: 'another-thread', requireApproval: false });
  const secondResult = await until(() => messages.find(m => m.type === 'share-result' && m.threadId === 'another-thread'));
  const second = owner.rooms.get(secondResult.roomId);
  assert.equal(second.view().requireApproval, true, 'a per-share value cannot override the global policy');
  send({ type: 'set-message-policy', roomId: second.roomId, requireApproval: false });
  await until(() => messages.some(m => m.type === 'error' && m.operation === 'set-message-policy'));
  assert.equal(second.view().requireApproval, true);

  const agent = new AgentClient({ invite: second.view().inviteUrl, name: 'Synthetic Agent' });
  t.after(() => agent.close()); await agent.connect();
  const pendingAgent = await until(() => [...second.guests.values()].find(g => g.agent && g.status === 'pending'));
  send({ type: 'admit', roomId: second.roomId, guestId: pendingAgent.id });
  await until(() => agent.state === 'admitted' && agent.hostOnline);
  assert.equal(agent.requireApproval, true);
  const agentPendingId = agent.propose('Agent message awaiting review');
  await until(() => agent.proposals.get(agentPendingId)?.status === 'pending');

  send({ type: 'set-message-approval', role: 'agent', required: false });
  await until(() => agent.requireApproval === false);
  const newAgentId = agent.propose('Agent message sent directly');
  await until(() => agent.proposals.get(newAgentId)?.status === 'accepted');
  assert.equal(agent.proposals.get(agentPendingId).status, 'pending');
  assert.equal(guestMessages.findLast(m => m.payload?.type === 'message-policy').payload.requireApproval, true);
  assert.equal(rpc.calls.length, 2);

  send({ type: 'set-message-approval', role: 'visitor', required: false });
  await until(() => room.view().requireApproval === false && second.view().requireApproval === false);
  assert.equal(guestMessages.findLast(m => m.payload?.requestId === pendingId).payload.status, 'pending');
  send({ type: 'approve', roomId: room.roomId, proposalId: `${[...room.guests.keys()][0]}:${pendingId}` });
  await until(() => guestMessages.some(m => m.payload?.requestId === pendingId && m.payload.status === 'accepted'));
  assert.equal(rpc.calls.length, 3);
});
