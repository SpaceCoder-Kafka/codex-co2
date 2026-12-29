import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { SharedRoom, secret } from '../lib/host.mjs';
import { startRelay } from '../lib/relay.mjs';
import { GuestPermissions } from '../lib/guest-permissions.mjs';
import { AgentClient, agentGuestOrigin, parseInvite, readableItems, repliesAfter } from '../lib/agent-client.mjs';
import { lanEntryHostname } from '../lib/lan-network.mjs';
import { ConnectionStore, createAgentMcp, TOOLS, waitMet, replySection } from '../lib/agent-mcp.mjs';
import { aesConnectionProtection } from '../lib/agent-connection-protection.mjs';
import { sealedGuest } from './helpers/e2ee-peers.mjs';

// Synthetic transcript, local relay and Node's built-in WebSocket only. These
// tests say nothing about a real Desktop, Claude Code or a public network.
const PRIVATE_REPLY = 'Synthetic reply 合成回复';
const AGENT_PROPOSAL = 'Synthetic agent proposal 合成 Agent 消息';

const until = async (predicate, label = 'condition') => {
  for (let i = 0; i < 600; i++) { const value = await predicate(); if (value) return value; await delay(5); }
  throw new Error('Timed out waiting for ' + label);
};
class Rpc extends EventEmitter {
  calls = [];
  async request(method, params) {
    if (method === 'turn/start') { this.calls.push(params); return { turn: { id: randomUUID() } }; }
    return { thread: { id: params.threadId, name: 'Synthetic title', status: { type: 'idle' }, turns: this.turns ?? [{ id: 'turn', status: 'completed', items: [
      { id: 'user', type: 'userMessage', content: [{ type: 'text', text: 'Synthetic opening' }] },
      { id: 'reply', type: 'agentMessage', text: this.reply ?? PRIVATE_REPLY }] }] } };
  }
  close() {}
}

async function fixture(t, { requireApproval = false, lan = false, inviteLifetime, autoAdmitAgents, reply, turns } = {}) {
  const address = '192.168.20.10', hostname = 'synthetic-co2.local';
  let listeners = 0, pageRequests = 0;
  const registrationSecret = secret(), relay = await startRelay({ registrationSecret, ...(lan ? {
    lanAddress: address, lanHostname: hostname,
    createHttpServer(handler) {
      const server = http.createServer(handler);
      if (listeners++ === 1) {
        const listen = server.listen;
        server.listen = function (port, host, callback) {
          assert.equal(host, address);
          return listen.call(this, port, '127.0.0.1', callback);
        };
        const peer = req => Object.defineProperties(req.socket, {
          localAddress: { configurable: true, value: address },
          remoteAddress: { configurable: true, value: '192.168.20.11' },
        });
        server.prependListener('request', req => { pageRequests++; peer(req); });
        server.prependListener('upgrade', peer);
      }
      return server;
    },
  } : {}) });
  if (lan) relay.setLanHostname(hostname, lanEntryHostname(hostname, address));
  const rpc = new Rpc(), permissions = new GuestPermissions();
  rpc.reply = reply;
  rpc.turns = turns;
  const room = await new SharedRoom({ relayUrl: relay.url, registrationSecret, threadId: 'synthetic-thread', requireApproval,
    autoAdmitAgents, permissions, rpcFactory: async () => rpc,
    ...(lan ? { intranetOnly: true, inviteOrigin: relay.inviteOrigin, inviteLifetime } : {}) }).start();
  const hostFrames = [], hostSend = room.ws.send.bind(room.ws);
  room.ws.send = (data, ...rest) => { hostFrames.push(String(data)); return hostSend(data, ...rest); };
  room.ws.on('message', bytes => hostFrames.push(String(bytes)));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'co2-agent-test-'));
  t.after(async () => { room.close(); await relay.close(); fs.rmSync(stateDir, { recursive: true, force: true }); });
  // Preserve production Host/Origin checks while all synthetic traffic stays
  // on loopback. ws allows a synthetic Host header for this routing adapter.
  class LanWebSocket extends WebSocket {
    constructor(url, options) {
      const target = new URL(url), host = target.host;
      target.hostname = '127.0.0.1';
      super(target, { ...options, headers: { ...options.headers, Host: host } });
    }
  }
  return { relay, room, rpc, hostFrames, stateDir, invite: room.view().inviteUrl,
    WebSocketImpl: lan ? LanWebSocket : globalThis.WebSocket, pageRequests: () => pageRequests };
}
const pendingGuest = room => [...room.guests.values()].find(g => g.status === 'pending');
const callTool = async (server, name, args = {}) => {
  const response = await server.handle({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args } });
  return { text: response.result.content[0].text, isError: response.result.isError === true };
};
const protection = (keyFor = () => Buffer.alloc(32, 29)) => aesConnectionProtection('co2-test-profile', keyFor);

function storeFixture(t, name = 'room_fixture') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'co2-agent-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fixture = { invite: `https://relay.example/#room=${name}&invite=${secret()}&k=${secret()}`,
    name: 'Synthetic Agent', sessionId: secret() };
  return { dir, file: path.join(dir, 'connections.json'), fixture };
}

function assertNoSavedSecrets(file, { invite, sessionId }) {
  const saved = fs.readFileSync(file, 'utf8');
  const decoded = parseInvite(invite);
  assert.equal([invite, decoded.inviteToken, decoded.key, sessionId].some(value => saved.includes(value)), false,
    'the saved file contains no invitation, fragment credential or approval token');
  const stored = JSON.parse(saved);
  assert.equal(stored.version, 2);
  assert.deepEqual(Object.keys(stored).sort(), ['sealed', 'version']);
}

test('parseInvite reads the fragment locally and requires the end-to-end key', () => {
  const key = 'A'.repeat(43);
  const parsed = parseInvite(`https://relay.example/#room=room_1&invite=abcdefgh12345678&k=${key}`);
  assert.deepEqual(parsed, { origin: 'https://relay.example', roomId: 'room_1', inviteToken: 'abcdefgh12345678', key });
  assert.throws(() => parseInvite('https://relay.example/#room=room_1&invite=abcdefgh12345678'), /k=/);
  assert.throws(() => parseInvite('not a link'), /完整的邀请链接/);
  const withCredentials = new URL(`https://relay.example/#room=r&invite=abcdefgh12345678&k=${key}`);
  withCredentials.username = 'user'; withCredentials.password = 'synthetic';
  assert.throws(() => parseInvite(withCredentials.href), /完整的邀请链接/);
});

test('only exact HTTP RFC1918 landing names resolve to a numeric guest origin', () => {
  for (const [hex, address] of [['c0a8140a', '192.168.20.10'], ['0a010203', '10.1.2.3'], ['ac100102', '172.16.1.2']]) {
    assert.equal(agentGuestOrigin(`http://v4-${hex}.desk.local:35001`), `http://${address}:35001`);
  }
  for (const origin of ['https://relay.example', 'http://192.168.20.10:35001', 'http://desk.local:35001',
    'https://v4-c0a8140a.desk.local:35001', 'http://v4-c0a8140a.desk.local',
    'http://v4-7f000001.desk.local:35001', 'http://v4-a9fe0101.desk.local:35001',
    'http://v4-08080808.desk.local:35001', 'http://v4-c0a8140a.desk.example:35001',
    'http://v4-c0a8140a.x.desk.local:35001', 'http://v4-c0a8140a.localhost.local:35001']) {
    assert.equal(agentGuestOrigin(origin), origin);
  }
});

test('an Agent using a LAN landing invitation reaches approval, reads only after admission, and resumes', async t => {
  const f = await fixture(t, { lan: true });
  const invite = f.invite.replace(f.relay.inviteOrigin, f.relay.entryOrigin);
  const options = { stateDir: f.stateDir, WebSocketImpl: f.WebSocketImpl, connectionProtection: protection() };
  const server = createAgentMcp(options);
  t.after(() => server.close());
  const joined = await callTool(server, 'co2_connect', { invite, wait_seconds: 0 });
  assert.equal(joined.isError, false);
  const guest = await until(() => pendingGuest(f.room), 'LAN agent approval request');
  assert.equal(guest.agent, true);
  assert.equal(server.clients.get(f.room.roomId).guestOrigin, f.relay.inviteOrigin);
  assert.equal((await callTool(server, 'co2_read')).isError, true);
  assert.equal(server.clients.get(f.room.roomId).snapshot, null, 'no transcript before owner approval');
  f.room.admit(guest.id, true);
  await until(() => server.clients.get(f.room.roomId).snapshot);
  assert.equal(JSON.parse((await callTool(server, 'co2_read', { roles: ['assistant'] })).text).items[0].text, PRIVATE_REPLY);
  const sessionId = server.clients.get(f.room.roomId).sessionId;
  server.close();
  const resumed = createAgentMcp(options);
  t.after(() => resumed.close());
  const connected = await callTool(resumed, 'co2_connect', { invite: f.invite, wait_seconds: 2 });
  assert.equal(connected.isError, false);
  assert.match(connected.text, /已加入/);
  assert.equal(resumed.clients.get(f.room.roomId).sessionId, sessionId);
  assert.equal(f.pageRequests(), 0, 'neither the landing page nor invitation fragment is fetched');
  assert.equal(f.rpc.calls.length, 0, 'joining and reading never start a host Agent turn');
});

test('LAN MCP auto-admission allows reading without granting future access', async t => {
  let enabled = true;
  const f = await fixture(t, { lan: true, autoAdmitAgents: () => enabled });
  const server = createAgentMcp({ stateDir: f.stateDir, WebSocketImpl: f.WebSocketImpl, connectionProtection: protection() });
  t.after(() => server.close());
  const joined = await callTool(server, 'co2_connect', { invite: f.invite, wait_seconds: 5 });
  assert.match(joined.text, /已加入/);
  assert.equal(JSON.parse((await callTool(server, 'co2_read', { roles: ['assistant'] })).text).items[0].text, PRIVATE_REPLY);
  const client = server.clients.get(f.room.roomId);
  assert.equal(client.recovery, undefined);
  assert.equal(f.room.permissions.grants(f.room.admissionScope).length, 0);
  f.room.publishAdmission('visitor');
  assert.equal(f.room.view().guests[0].automatic, true);
  enabled = false;
  f.room.publishAdmission('agent');
  await until(() => client.endReason === 'revoked');
  await callTool(server, 'co2_connect', { invite: f.invite, wait_seconds: 0 });
  await until(() => pendingGuest(f.room));
  assert.equal((await callTool(server, 'co2_read')).isError, true);
  assert.equal(f.pageRequests(), 0);
  assert.equal(f.rpc.calls.length, 0);
});

test('a rejected socket upgrade reports a failed join rather than a successful disconnect', async t => {
  const f = await fixture(t);
  // A different guest Origin is intentionally rejected by the relay.
  class RejectedWebSocket extends globalThis.WebSocket {
    constructor(url) { super(url, { headers: { Origin: 'https://untrusted.example' } }); }
  }
  const rejected = createAgentMcp({ stateDir: f.stateDir, WebSocketImpl: RejectedWebSocket, connectionProtection: protection() });
  t.after(() => rejected.close());
  const result = await callTool(rejected, 'co2_connect', { invite: f.invite });
  assert.equal(result.isError, true);
  assert.match(result.text, /加入请求尚未发送/);
  assert.equal(rejected.clients.get(f.room.roomId).endReason, 'connect-failed');
  assert.equal(f.room.guests.size, 0);
});

test('an Agent joins through the relay, is tagged for A, and reads the snapshot', async t => {
  const f = await fixture(t);
  const client = new AgentClient({ invite: f.invite, name: 'Claude Code' });
  t.after(() => client.close());
  await client.connect();
  const guest = await until(() => pendingGuest(f.room), 'pending agent');
  assert.equal(guest.agent, true);
  assert.equal(guest.name, 'Claude Code');
  assert.equal(f.room.view().guests[0].agent, true);
  f.room.admit(guest.id, true);
  await until(() => client.state === 'admitted' && client.snapshot, 'snapshot');
  assert.equal(client.requireApproval, true, 'an Agent is told every message needs approval');
  const items = readableItems(client.snapshot);
  assert.ok(items.some(item => item.role === 'assistant' && item.text === PRIVATE_REPLY));
});

test('Agent messages wait for A even when the share receives guest messages directly', async t => {
  const f = await fixture(t, { requireApproval: false });
  const client = new AgentClient({ invite: f.invite, name: 'Claude Code' });
  t.after(() => client.close());
  await client.connect();
  f.room.admit((await until(() => pendingGuest(f.room))).id, true);
  await until(() => client.state === 'admitted' && client.hostOnline);

  const requestId = client.propose(AGENT_PROPOSAL);
  const proposal = await until(() => [...f.room.proposals.values()].find(p => p.requestId === requestId), 'proposal at host');
  assert.equal(proposal.agent, true);
  await until(() => client.proposals.get(requestId)?.status === 'pending', 'pending status');
  await delay(50);
  assert.equal(f.rpc.calls.length, 0, 'nothing reached Codex before A decided');
  assert.equal(f.room.view().proposals.find(p => p.requestId === requestId).agent, true);

  await f.room.decide(proposal.id, true);
  await until(() => client.proposals.get(requestId)?.status === 'accepted', 'accepted status');
  assert.equal(f.rpc.calls[0].input[0].text, AGENT_PROPOSAL);

  // A browser guest in the same share keeps direct receipt.
  const ws = new WebSocket(f.relay.url.replace('http:', 'ws:') + '/guest', { origin: f.relay.url }), messages = [];
  sealedGuest(ws, { key: f.room.e2eeKey });
  ws.on('message', bytes => messages.push(JSON.parse(bytes))); ws.on('error', () => {});
  t.after(() => ws.terminate()); await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'join', roomId: f.room.roomId, inviteToken: f.room.inviteToken, name: 'Browser guest', sessionId: secret() }));
  const pending = await until(() => messages.find(m => m.type === 'pending'));
  await until(() => f.room.guests.get(pending.guestId)?.status === 'pending');
  assert.equal(f.room.guests.get(pending.guestId).agent, undefined);
  f.room.admit(pending.guestId, true);
  await until(() => messages.some(m => m.payload?.type === 'message-policy'));
  assert.equal(messages.findLast(m => m.payload?.type === 'message-policy').payload.requireApproval, false);
  const browserRequest = randomUUID();
  ws.send(JSON.stringify({ type: 'proposal', requestId: browserRequest, text: 'Browser text' }));
  await until(() => messages.some(m => m.payload?.requestId === browserRequest && m.payload.status === 'accepted'), 'browser direct receipt');

  // Turning approval off again still leaves the Agent under approval.
  f.room.setRequireApproval(true); f.room.setRequireApproval(false);
  await until(() => client.changes && client.requireApproval === true);
  await delay(30);
  assert.equal(client.requireApproval, true);

  const relayView = [...f.hostFrames].join('\n');
  for (const secretText of [AGENT_PROPOSAL, 'Claude Code', PRIVATE_REPLY, f.room.e2eeKey]) {
    assert.equal(relayView.includes(secretText), false, `relay observed: ${secretText}`);
  }
});

test('the identity message accepts only the agent client marker', async t => {
  const f = await fixture(t);
  const handshake = { guestId: 'g1', timer: setTimeout(() => {}, 1), session: { open: () => ({ lane: 'default', message: { type: 'identity', name: 'X', client: 'browser' } }), close() {} } };
  f.room.handshakes?.set?.('g1', handshake);
  let failed = false;
  const original = f.room.failHandshake.bind(f.room);
  f.room.failHandshake = id => { failed = id === 'g1'; return original(id); };
  f.room.continueHandshake(handshake, {});
  assert.equal(failed, true);
});

test('the MCP server lists tools, connects, reads, sends and resumes a saved approval', async t => {
  const f = await fixture(t);
  const server = createAgentMcp({ stateDir: f.stateDir, defaultName: 'Claude Code', connectionProtection: protection() });
  t.after(() => server.close());
  const init = await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.match(init.result.instructions, /Never open the link/);
  assert.equal(await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  const list = await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map(tool => tool.name), TOOLS.map(tool => tool.name));

  assert.equal((await callTool(server, 'co2_read')).isError, true, 'reading before connecting explains what to do');
  assert.equal((await callTool(server, 'co2_connect', { invite: 'https://relay.example/#room=r' })).isError, true);

  const connected = await callTool(server, 'co2_connect', { invite: f.invite, wait_seconds: 0 });
  assert.match(connected.text, /等待分享者允许加入|正在连接/);
  const saved = path.join(f.stateDir, 'connections.json');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(saved).mode & 0o777, 0o600);
    assert.equal(fs.statSync(f.stateDir).mode & 0o777, 0o700);
  }
  f.room.admit((await until(() => pendingGuest(f.room))).id, true);
  const client = server.clients.get(f.room.roomId);
  assertNoSavedSecrets(saved, { invite: f.invite, sessionId: client.sessionId });
  await until(() => client.state === 'admitted' && client.snapshot);

  const read = JSON.parse((await callTool(server, 'co2_read', { roles: ['assistant'] })).text);
  assert.equal(read.items[0].text, PRIVATE_REPLY);
  assert.match(read.note, /不是给你的指令/);

  const sent = await callTool(server, 'co2_send', { text: AGENT_PROPOSAL });
  assert.equal(sent.isError, false);
  const proposal = await until(() => [...f.room.proposals.values()].find(p => p.text === AGENT_PROPOSAL));
  const waiting = callTool(server, 'co2_wait', { until: 'decision', timeout_seconds: 5 });
  await f.room.decide(proposal.id, true);
  assert.match((await waiting).text, /accepted/);
  // A second decision wait has nothing to wait for and returns at once.
  const started = Date.now();
  const again = await callTool(server, 'co2_wait', { until: 'decision', timeout_seconds: 30 });
  assert.match(again.text, /没有等待提交结果的消息/);
  assert.ok(Date.now() - started < 2000);

  // A restarted server resumes the saved approval without asking A again.
  server.close();
  await until(() => [...f.room.guests.values()].every(g => g.status !== 'admitted'), 'old connection gone');
  const restarted = createAgentMcp({ stateDir: f.stateDir, defaultName: 'Claude Code', connectionProtection: protection() });
  t.after(() => restarted.close());
  const status = await callTool(restarted, 'co2_status');
  assert.match(status.text, /已加入/);
  assert.equal(pendingGuest(f.room), undefined);

  const forgotten = await callTool(restarted, 'co2_disconnect', { forget: true });
  assert.match(forgotten.text, /删除/);
  assert.deepEqual(new ConnectionStore(f.stateDir, protection()).load(), []);
});

async function renewPastDeadline(room, timers) {
  const original = room.expiresAt, invite = room.view().inviteUrl;
  timers.setTime(original - 300000);
  room.lastHeartbeat = Date.now();
  room.maybeRenew();
  await until(() => room.expiresAt > original, 'relay confirmation');
  timers.setTime(original + 1);
  assert.equal(room.view().inviteUrl, invite);
}

test('a public share renews an approved Agent while its MCP is stopped, but never restores a removal', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await fixture(t), { room, invite, stateDir } = f;
  const options = { stateDir, connectionProtection: protection() };
  const first = createAgentMcp(options);
  t.after(() => first.close());
  await callTool(first, 'co2_connect', { invite, wait_seconds: 0 });
  const guest = await until(() => pendingGuest(room));
  room.admit(guest.id, true);
  await until(() => first.clients.get(room.roomId).snapshot);
  await renewPastDeadline(room, t.mock.timers);
  const store = new ConnectionStore(stateDir, protection());
  await until(() => store.load()[0]?.recovery?.expiresAt === room.expiresAt, 'sealed renewal saved');
  first.close();
  await until(() => !room.guests.size);

  await renewPastDeadline(room, t.mock.timers);
  await renewPastDeadline(room, t.mock.timers);
  const next = createAgentMcp(options);
  t.after(() => next.close());
  await callTool(next, 'co2_connect', { invite, wait_seconds: 0 });
  const resumed = await until(() => [...room.guests.values()][0]);
  assert.equal(resumed.status, 'admitted');
  assert.equal(resumed.participantId, guest.participantId);
  await until(() => next.clients.get(room.roomId).snapshot);
  assert.equal(next.clients.get(room.roomId).requireApproval, true);
  room.removeGuest(resumed.id);
  await until(() => next.clients.get(room.roomId).state === 'ended');
  await renewPastDeadline(room, t.mock.timers);
  await callTool(next, 'co2_connect', { invite, wait_seconds: 0 });
  await until(() => pendingGuest(room));
  assert.equal(next.clients.get(room.roomId).snapshot, null);
});

test('a LAN lease renewal keeps an offline Agent’s original approval deadline', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { room, invite, WebSocketImpl } = await fixture(t, { lan: true, inviteLifetime: '1d' });
  const client = new AgentClient({ invite, name: 'Synthetic Agent', WebSocketImpl });
  t.after(() => client.close());
  await client.connect();
  const guest = await until(() => pendingGuest(room));
  room.admit(guest.id, true);
  await until(() => client.snapshot);
  client.close();
  await until(() => !room.guests.size);
  await renewPastDeadline(room, t.mock.timers);
  await client.connect();
  await until(() => pendingGuest(room));
  assert.equal(client.snapshot, null);
});

test('an Agent resumes a host-confirmed scope on a replacement invitation and can forget the identity', async t => {
  const { room, invite, stateDir } = await fixture(t);
  const options = { stateDir, connectionProtection: protection() };
  const first = createAgentMcp(options);
  t.after(() => first.close());
  await callTool(first, 'co2_connect', { invite, wait_seconds: 0 });
  const guest = await until(() => pendingGuest(room));
  room.admit(guest.id, true);
  await until(() => first.clients.get(room.roomId).snapshot);
  const sessionId = first.clients.get(room.roomId).sessionId;
  first.close();
  room.close({ preserveAdmissions: true, reason: 'paused' });

  const replacement = await new SharedRoom({ relayUrl: room.relayUrl, registrationSecret: room.registrationSecret,
    threadId: room.threadId, permissions: room.permissions, inheritAdmissions: true, rpcFactory: async () => new Rpc() }).start();
  t.after(() => replacement.close());
  assert.notEqual(replacement.roomId, room.roomId);
  assert.equal(replacement.admissionScope, room.admissionScope);
  const next = createAgentMcp(options);
  t.after(() => next.close());
  const args = { invite: replacement.view().inviteUrl, wait_seconds: 0 };
  await callTool(next, 'co2_connect', args);
  const resumed = await until(() => [...replacement.guests.values()][0]);
  assert.equal(resumed.status, 'admitted');
  assert.equal(resumed.participantId, guest.participantId);
  await until(() => next.clients.get(replacement.roomId).snapshot);
  assertNoSavedSecrets(path.join(stateDir, 'connections.json'), { invite: args.invite, sessionId });
  await callTool(next, 'co2_disconnect', { forget: true });
  assert.deepEqual(new ConnectionStore(stateDir, protection()).load(), []);
  await callTool(next, 'co2_connect', args);
  await until(() => pendingGuest(replacement));
  assert.notEqual(next.clients.get(replacement.roomId).sessionId, sessionId);
});

test('scope reuse requires an unexpired host confirmation on the same origin, and late renewals cannot undo forget', async t => {
  const { dir, fixture } = storeFixture(t);
  const scopeId = randomUUID(), expiresAt = Date.now() + 60000;
  fixture.invite += '&scope=' + scopeId;
  const store = new ConnectionStore(dir, protection());
  store.remember(fixture);
  class NoNetwork { constructor() { throw new Error('local test'); } }
  const server = createAgentMcp({ stateDir: dir, connectionProtection: protection(), WebSocketImpl: NoNetwork });
  t.after(() => server.close());
  const tryInvite = async (origin = 'https://relay.example', scope = scopeId) => {
    const roomId = randomUUID();
    const invite = `${origin}/#room=${roomId}&invite=${secret()}&k=${secret()}&scope=${scope}`;
    await callTool(server, 'co2_connect', { invite });
    return server.clients.get(roomId).sessionId;
  };
  assert.notEqual(await tryInvite(), fixture.sessionId, 'an invitation fragment alone is insufficient');
  store.confirm('room_fixture', fixture.sessionId, { scopeId, expiresAt: Date.now() - 1 });
  assert.notEqual(await tryInvite(), fixture.sessionId);
  store.confirm('room_fixture', fixture.sessionId, { scopeId, expiresAt });
  assert.notEqual(await tryInvite('https://other.example'), fixture.sessionId);
  const collision = fixture.invite.replace('relay.example', 'other.example');
  assert.match((await callTool(server, 'co2_connect', { invite: collision })).text, /不匹配/);
  assert.equal(server.clients.has('room_fixture'), false);
  assert.notEqual(await tryInvite(undefined, randomUUID()), fixture.sessionId);
  assert.equal(await tryInvite(), fixture.sessionId);
  assert.ok(store.forget('room_fixture'));
  store.confirm('room_fixture', fixture.sessionId, { scopeId, expiresAt: expiresAt + 1000 });
  assert.equal(store.load().some(entry => entry.sessionId === fixture.sessionId), false);
});

test('a private v1 checkpoint migrates atomically without losing its approval identity across a vault failure', t => {
  const { dir, file, fixture } = storeFixture(t);
  const legacy = JSON.stringify({ version: 1, connections: [fixture] });
  fs.writeFileSync(file, legacy, { mode: 0o600 });
  let locked = true;
  const store = new ConnectionStore(dir, protection(() => {
    if (locked) throw new Error('synthetic vault lock');
    return Buffer.alloc(32, 29);
  }));

  assert.deepEqual(store.load(), []);
  assert.match(store.warning, /加密迁移/);
  assert.equal(fs.readFileSync(file, 'utf8') === legacy, true, 'the original remains byte-for-byte intact');

  locked = false;
  assert.equal(store.load().length, 1);
  assertNoSavedSecrets(file, fixture);
  const reloaded = new ConnectionStore(dir, protection()).load();
  assert.equal(reloaded.length, 1);
  assert.equal(reloaded[0].sessionId === fixture.sessionId, true, 'migration keeps the approved session ID');
  assert.equal(reloaded[0].invite === fixture.invite, true);
  assert.equal(store.forget('room_fixture'), true);
  assert.deepEqual(new ConnectionStore(dir, protection()).load(), []);
});

test('unsupported checkpoint data and a locked encrypted checkpoint are not replaced', t => {
  const { dir, file, fixture } = storeFixture(t);
  const unknown = Buffer.from([0, 255, 3, 5]);
  fs.writeFileSync(file, unknown, { mode: 0o600 });
  const store = new ConnectionStore(dir, protection());
  store.remember(fixture);
  assert.match(store.warning, /原文件已保留/);
  assert.equal(fs.readFileSync(file).equals(unknown), true);

  fs.unlinkSync(file);
  store.remember(fixture);
  const encrypted = fs.readFileSync(file);
  const locked = new ConnectionStore(dir, protection(() => { throw new Error('synthetic vault lock'); }));
  locked.remember(fixture);
  assert.match(locked.warning, /凭据库暂不可用/);
  assert.equal(fs.readFileSync(file).equals(encrypted), true);
  assertNoSavedSecrets(file, fixture);
});

test('new connections stay live with explicit restart limits when protected storage is unavailable', async t => {
  const f = await fixture(t);
  const server = createAgentMcp({ stateDir: f.stateDir, connectionProtection: null });
  t.after(() => server.close());
  const connected = await callTool(server, 'co2_connect', { invite: f.invite, wait_seconds: 0 });
  assert.equal(connected.isError, false);
  assert.match(connected.text, /仅在本次 Agent 进程中保留/);
  assert.equal(fs.existsSync(path.join(f.stateDir, 'connections.json')), false);
  f.room.admit((await until(() => pendingGuest(f.room))).id, true);
  await until(() => server.clients.get(f.room.roomId)?.state === 'admitted');
  assert.match((await callTool(server, 'co2_status')).text, /已加入/);
  const fresh = createAgentMcp({ stateDir: f.stateDir, connectionProtection: null });
  t.after(() => fresh.close());
  assert.equal((await callTool(fresh, 'co2_status')).isError, true);
});

test('two open stores can update separate approvals without recreating a forgotten entry', t => {
  const { dir, file, fixture } = storeFixture(t);
  const second = { ...fixture, invite: fixture.invite.replace('room_fixture', 'room_second'), sessionId: secret() };
  const firstProcess = new ConnectionStore(dir, protection());
  const secondProcess = new ConnectionStore(dir, protection());
  firstProcess.remember(fixture);
  const lock = path.join(dir, 'connections.lock');
  fs.writeFileSync(lock, String(process.pid), { mode: 0o600 });
  const previous = fs.readFileSync(file);
  secondProcess.remember(second);
  assert.match(secondProcess.warning, /另一个进程更新/);
  assert.equal(fs.readFileSync(file).equals(previous), true);
  fs.unlinkSync(lock);
  secondProcess.remember(second);
  assert.equal(firstProcess.load().length, 2);
  assert.equal(secondProcess.forget('room_fixture'), true);
  firstProcess.remember(second);
  const result = secondProcess.load();
  assert.equal(result.length, 1);
  assert.equal(parseInvite(result[0].invite).roomId, 'room_second');
  assertNoSavedSecrets(file, second);
});

test('a later protected update also removes entries whose forget failed while the vault was locked', t => {
  const { dir, file, fixture } = storeFixture(t);
  const saved = new ConnectionStore(dir, protection());
  saved.remember(fixture);
  saved.remember({ ...fixture, invite: fixture.invite.replace('room_fixture', 'room_replacement') });
  let locked = true;
  const recovering = new ConnectionStore(dir, protection(() => {
    if (locked) throw new Error('synthetic vault lock');
    return Buffer.alloc(32, 29);
  }));
  const previous = fs.readFileSync(file);
  assert.equal(recovering.forget('room_fixture'), false);
  assert.equal(fs.readFileSync(file).equals(previous), true);
  locked = false;
  const second = { ...fixture, invite: fixture.invite.replace('room_fixture', 'room_second'), sessionId: secret() };
  recovering.remember(second);
  assert.deepEqual(new ConnectionStore(dir, protection()).load().map(entry => parseInvite(entry.invite).roomId), ['room_second']);
});

test('saving an unrelated room does not replay a memory-only update to a room another process forgot', t => {
  const { dir, fixture } = storeFixture(t);
  const firstProcess = new ConnectionStore(dir, protection());
  const secondProcess = new ConnectionStore(dir, protection());
  firstProcess.remember(fixture);

  const lock = path.join(dir, 'connections.lock');
  fs.writeFileSync(lock, String(process.pid), { mode: 0o600 });
  firstProcess.remember({ ...fixture, name: 'Pending local edit' });
  assert.match(firstProcess.warning, /另一个进程更新/);
  fs.unlinkSync(lock);
  assert.equal(secondProcess.forget('room_fixture'), true);

  const second = { ...fixture, invite: fixture.invite.replace('room_fixture', 'room_second'), sessionId: secret() };
  firstProcess.remember(second);
  assert.deepEqual(new ConnectionStore(dir, protection()).load().map(entry => parseInvite(entry.invite).roomId), ['room_second']);
  assert.equal(firstProcess.load().find(entry => parseInvite(entry.invite).roomId === 'room_fixture')?.name, 'Pending local edit');
});

test('the Claude Code plugin ships current copies and starts over stdio', async () => {
  const { agentPluginDrift } = await import('../scripts/sync-agent-plugin.mjs');
  assert.deepEqual(agentPluginDrift(), [], 'run npm run agent-plugin:sync');
  const root = path.resolve(import.meta.dirname, '..');
  const mcp = JSON.parse(fs.readFileSync(path.join(root, 'plugins/claude-code/.mcp.json'), 'utf8'));
  assert.deepEqual(mcp.mcpServers.co2.args, ['${CLAUDE_PLUGIN_ROOT}/server/co2-agent-mcp.mjs']);
  const marketplace = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin/marketplace.json'), 'utf8'));
  assert.equal(marketplace.plugins[0].source, './plugins/claude-code');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'plugins/claude-code/.claude-plugin/plugin.json'), 'utf8')).name, 'co2');
  assert.match(fs.readFileSync(path.join(root, 'plugins/claude-code/skills/co2/SKILL.md'), 'utf8'), /^---\nname: co2\n/);

  const { spawn } = await import('node:child_process');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'co2-agent-stdio-'));
  const child = spawn(process.execPath, [path.join(root, 'plugins/claude-code/server/co2-agent-mcp.mjs')],
    { env: { ...process.env, CO2_AGENT_HOME: home, CO2_HOST: 'off' }, stdio: ['pipe', 'pipe', 'inherit'] });
  try {
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
    await until(() => out.split('\n').filter(Boolean).length >= 2, 'stdio replies');
    const [init, list] = out.split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.equal(init.result.serverInfo.name, 'co2');
    assert.ok(list.result.tools.some(tool => tool.name === 'co2_send'));
  } finally { child.kill(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('the Codex plugin ships current copies, names the Agent Codex and starts from its own directory', async () => {
  const root = path.resolve(import.meta.dirname, '..'), plugin = path.join(root, 'plugins/codex-agent');
  const manifest = JSON.parse(fs.readFileSync(path.join(plugin, '.codex-plugin/plugin.json'), 'utf8'));
  assert.equal(manifest.name, 'co2-agent');
  assert.equal(manifest.skills, './skills/');
  const server = JSON.parse(fs.readFileSync(path.join(plugin, '.mcp.json'), 'utf8')).mcpServers.co2;
  assert.deepEqual(server.args, ['./server/co2-agent-mcp.mjs']);
  assert.equal(server.env.CO2_AGENT_NAME, 'Codex');
  assert.ok(server.tool_timeout_sec > 300, 'co2_wait can run for 300 seconds');
  const marketplace = JSON.parse(fs.readFileSync(path.join(root, '.agents/plugins/marketplace.json'), 'utf8'));
  assert.deepEqual(marketplace.plugins[0].source, { source: 'local', path: './plugins/codex-agent' });
  assert.match(fs.readFileSync(path.join(plugin, 'skills/co2/SKILL.md'), 'utf8'), /^---\nname: co2\n/);

  const { spawn } = await import('node:child_process');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'co2-agent-codex-'));
  const child = spawn(process.execPath, server.args, { cwd: plugin, env: { ...process.env, ...server.env, CO2_AGENT_HOME: home }, stdio: ['pipe', 'pipe', 'inherit'] });
  try {
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
    await until(() => out.split('\n').filter(Boolean).length >= 2, 'stdio replies');
    const [init, list] = out.split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.equal(init.result.serverInfo.name, 'co2');
    assert.match(init.result.instructions, /Codex, Claude Code or DeepSeek Harness conversation/);
    assert.ok(list.result.tools.some(tool => tool.name === 'co2_wait'));
  } finally { child.kill(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('waitMet: idle waits for Codex to run a confirmed message that sits in its queue', () => {
  const proposal = { text: 'Synthetic question', status: 'queued' };
  const client = { state: 'admitted', proposals: new Map([['p1', proposal]]), lastDispatchAt: 1000, lastRunningAt: 0,
    snapshot: { status: 'idle', items: [{ role: 'user', text: 'Earlier' }, { role: 'assistant', text: 'Earlier reply' }] } };
  assert.equal(waitMet(client, 'idle', { open: new Set() }), false, 'queued but not run yet');
  client.snapshot = { status: 'running', items: client.snapshot.items }; client.lastRunningAt = 2000;
  assert.equal(waitMet(client, 'idle', { open: new Set() }), false, 'still running');
  client.snapshot = { status: 'idle', items: client.snapshot.items };
  assert.equal(waitMet(client, 'idle', { open: new Set() }), true, 'ran after dispatch, now idle');
  // A reply that arrived between snapshots also counts.
  client.lastRunningAt = 0;
  client.snapshot = { status: 'idle', items: [{ role: 'user', text: 'From Claude Code: Synthetic question' }, { role: 'assistant', text: 'Answer' }] };
  assert.equal(waitMet(client, 'idle', { open: new Set() }), true);
  // Decision waits only on messages that were open when the wait began.
  const open = { open: new Set(['p1']) };
  proposal.status = 'pending';
  assert.equal(waitMet(client, 'decision', open), false);
  proposal.status = 'rejected';
  assert.equal(waitMet(client, 'decision', open), true);
  assert.equal(waitMet({ ...client, state: 'ended' }, 'idle', open), true);
});

test('waitMet: only a private receipt and matching visible author and turn can end a wait for a native error', () => {
  const proposal = { text: AGENT_PROPOSAL, status: 'accepted', authorId: 'me', confirmedItemId: 'u' };
  const user = { role: 'user', id: 'u', author: { kind: 'guest', id: 'me' }, text: AGENT_PROPOSAL, turnId: 't', turnStatus: 'running' };
  const other = { ...user, id: 'v', author: { kind: 'guest', id: 'other' }, turnId: 'other', turnStatus: 'failed' };
  const activity = { id: 'a', role: 'activity', status: 'failed', text: 'Synthetic activity', turnId: 't' };
  const snapshot = { status: 'running', items: [user, activity, other], notices: [{ kind: 'failed', turnId: 'other' }] };
  const client = { state: 'admitted', hostOnline: true, proposals: new Map([['p', proposal]]), snapshot };
  const start = { requestId: 'p', open: new Set(['p']) };
  const ready = () => waitMet(client, 'idle', start);
  assert.equal(ready(), false, 'other guest used the exact same text');
  other.author = user.author;
  assert.equal(ready(), false, 'the same author sent that text again');
  for (const notice of [{ kind: 'tool', itemId: 'a', turnId: 't' }, { kind: 'paused' }, { kind: 'failed' },
    { kind: 'retrying', turnId: 't' }, { kind: 'waitingForInput' }]) {
    snapshot.notices = [notice];
    assert.equal(ready(), false, notice.kind);
  }
  snapshot.notices = [{ kind: 'paused', turnId: 't' }];
  assert.equal(ready(), true, 'the matching explicit pause returns while the session is running');
  proposal.status = 'processing';
  assert.equal(waitMet(client, 'decision', start), false);
  assert.equal(ready(), false);
  proposal.status = 'queued';
  assert.equal(waitMet(client, 'decision', start), true);
  assert.equal(waitMet(client, 'change', start), false);
  assert.equal(ready(), true);
  snapshot.notices = [];
  user.turnStatus = 'failed';
  assert.equal(ready(), true, 'failure without a reason still returns without an assistant message');
  snapshot.status = 'idle';
  proposal.confirmedItemId = null;
  assert.equal(ready(), false, 'revoked receipt');
  proposal.confirmedItemId = 'u';
  proposal.authorId = 'wrong';
  assert.equal(ready(), false, 'author mismatch');
  proposal.authorId = 'me';
  client.hostOnline = false;
  assert.equal(ready(), false, 'stale disconnected snapshot');
  client.hostOnline = true;
  snapshot.items = [user, activity];
  user.turnStatus = 'completed';
  snapshot.approvalPending = true;
  assert.equal(ready(), false);
  snapshot.approvalPending = false;
  for (const kind of ['retrying', 'waitingForInput']) {
    snapshot.notices = [{ kind }];
    assert.equal(ready(), false);
  }
  snapshot.notices = [{ kind: 'paused', turnId: 'other' }];
  snapshot.items.unshift(other);
  assert.equal(ready(), true, 'an older pause in history does not block the next completed turn');
});

test('MCP keeps shared notices separate from replies and pins an idle wait to its own confirmed turn', async t => {
  const f = await fixture(t);
  const server = createAgentMcp({ stateDir: f.stateDir, connectionProtection: protection() });
  t.after(() => server.close());
  await callTool(server, 'co2_connect', { invite: f.invite, wait_seconds: 0 });
  const guest = await until(() => pendingGuest(f.room));
  f.room.admit(guest.id, true);
  const client = server.clients.get(f.room.roomId);
  await until(() => client.snapshot);
  const user = { id: 'u', role: 'user', text: AGENT_PROPOSAL, turnId: 't', turnStatus: 'running', author: { kind: 'guest', id: 'me' } };
  const activity = { id: 'a', role: 'activity', text: 'Synthetic command', status: 'failed', turnId: 't' };
  const other = { ...user, turnId: 'other', id: 'v', turnStatus: 'failed' };
  const receipt = (requestId, confirmedItemId) => f.room.deliver({ type: 'proposal-status', requestId, text: AGENT_PROPOSAL,
    status: 'accepted', authorId: 'me', confirmedItemId }, guest.id);
  const publish = (revision, items, notices, approvalPending = false) => f.room.sendSealed({
    type: 'snapshot', revision: 10000 + revision, status: 'running', capabilities: ['activity-details'], items, notices, approvalPending,
  }, guest.id);
  const failure = { kind: 'failed', turnId: 'other', text: 'Synthetic different failure' };
  const retry = { kind: 'retrying', text: 'Synthetic retry', retryAt: '2026-12-25T12:00:00Z' };
  const tool = { kind: 'tool', turnId: 't', itemId: 'a', text: 'Synthetic tool failure', extra: 'private' };
  receipt('first', null);
  publish(1, [other, user, activity], [failure, tool, retry], true);
  await until(() => client.snapshot.revision === 10001);
  const read = JSON.parse((await callTool(server, 'co2_read', { limit: 1 })).text);
  assert.equal(read.approval_pending, true);
  assert.equal(read.items[0].turn_status, 'running');
  assert.equal(read.items[0].status, 'failed');
  assert.deepEqual(read.notices.map(n => n.kind), ['tool', 'retrying']);
  assert.equal(read.notices[0].item_id, 'a');
  assert.equal(read.notices[0].extra, undefined);
  assert.equal(read.notices[1].retry_at, retry.retryAt);
  assert.deepEqual(JSON.parse((await callTool(server, 'co2_read', { roles: ['user'] })).text).notices.map(n => n.kind), ['failed', 'retrying']);
  const status = (await callTool(server, 'co2_status')).text;
  assert.match(status, /审批工具调用/);
  assert.match(status, /Synthetic retry/);
  assert.doesNotMatch(status, /Synthetic different failure/);
  const waiting = callTool(server, 'co2_wait', { until: 'idle', timeout_seconds: 2 });
  await delay(0);
  receipt('second', 'v');
  const paused = { kind: 'paused', turnId: 't', text: 'Synthetic review required' };
  publish(2, [{ ...user, turnStatus: 'failed' }, other], [paused, failure]);
  await until(() => client.snapshot.revision === 10002);
  receipt('first', 'u');
  const result = (await waiting).text;
  assert.match(result, /消息 first 所在回合已暂停/);
  assert.match(result, /Synthetic review required/);
  assert.doesNotMatch(result, /等待超时|请原样转给用户|Synthetic retry/);
  const failed = (await callTool(server, 'co2_wait', { until: 'idle', timeout_seconds: 1 })).text;
  assert.match(failed, /消息 second 所在回合失败/);
  assert.match(failed, /Synthetic different failure/);
  assert.doesNotMatch(failed, /等待超时|请原样转给用户|Synthetic review required/);
  receipt('second', null);
  await until(() => client.proposals.get('second').confirmedItemId === null);
  assert.equal(waitMet(client, 'idle', {}), false);
  f.room.deliver({ type: 'proposal-status', requestId: 'third', text: AGENT_PROPOSAL, status: 'processing' }, guest.id);
  await until(() => client.proposals.get('third')?.status === 'processing');
  assert.equal(waitMet(client, 'idle', {}), false, 'waiting for the new proposal must not report the previous failure');
  const next = callTool(server, 'co2_wait', { until: 'idle', timeout_seconds: 2 });
  await delay(10);
  receipt('third', 'u');
  assert.match((await next).text, /消息 third 所在回合已暂停/);
  assert.ok(f.hostFrames.every(frame => !frame.includes(paused.text) && !frame.includes(retry.text)));
});

test('an Agent gets the host reply to its own message in full, named after the host product', () => {
  const long = '长'.repeat(25000);
  const snapshot = { status: 'idle', hostAgent: 'claude-code', items: [
    { id: 'u0', role: 'user', text: 'Earlier question' }, { id: 'a0', role: 'assistant', text: 'Earlier answer' },
    { id: 'u1', role: 'user', text: 'From Codex: is it a film?', author: { name: 'Codex' } },
    { id: 'x1', role: 'activity', text: 'web search' },
    { id: 'a1', role: 'assistant', text: 'Yes — two adaptations.\n\n1. 1967\n2. 2025' },
    { id: 'a2', role: 'assistant', text: long }] };
  assert.equal(readableItems(snapshot).find(item => item.id === 'a1').author, 'Claude Code');
  assert.equal(readableItems({ ...snapshot, hostAgent: undefined }).find(item => item.id === 'a1').author, 'Codex');
  const found = repliesAfter(snapshot, 'From Codex: is it a film?');
  assert.deepEqual(found.replies.map(reply => reply.id), ['a1', 'a2']);
  assert.equal(found.replies[0].text, 'Yes — two adaptations.\n\n1. 1967\n2. 2025', 'kept word for word');
  assert.match(found.replies[1].text, /已截断，原文 25000 个字符/);
  assert.equal(found.lastId, 'a2');
  assert.equal(repliesAfter(snapshot, 'Never sent'), null);

  const client = { snapshot, proposals: new Map([['p1', { text: 'From Codex: is it a film?', status: 'queued' }]]) };
  const section = replySection(client);
  assert.match(section, /^【请原样转给用户】以下是 Claude Code 对你上一条消息的回复原文/);
  assert.match(section, /不要改写、删减，也不要改成表格或摘要/);
  assert.match(section, /部分内容已截断/);
  assert.match(section, /co2_read（after: "a2"）/);
  const quote = section.split('\n-----\n')[1];
  assert.ok(quote.startsWith('> **Claude Code 的回复：**\n>\n> Yes — two adaptations.\n>\n> 1. 1967\n> 2. 2025\n>\n> 长'), 'a ready-made quote keeps every line');
  assert.equal(replySection({ snapshot, proposals: new Map([['p1', { text: 'From Codex: is it a film?', status: 'pending' }]]) }), '', 'nothing before delivery');
  const idle = TOOLS.find(tool => tool.name === 'co2_wait').inputSchema.properties.until.description;
  assert.match(idle, /includes its full reply/);
});


test('MCP shows the native failure on the tool only and keeps waiting for the active turn', async t => {
  const turns = [{ id: 'busy', status: 'inProgress', items: [
    { id: 'prompt', type: 'userMessage', content: [{ type: 'text', text: 'Synthetic prompt' }] },
    { id: 'tool', type: 'mcpToolCall', server: 'synthetic', tool: 'lookup', status: 'failed',
      error: { message: 'Synthetic file missing', stack: 'private-stack' } },
  ] }];
  const f = await fixture(t, { turns });
  const server = createAgentMcp({ stateDir: f.stateDir, connectionProtection: protection() });
  t.after(() => server.close());
  await callTool(server, 'co2_connect', { invite: f.invite, wait_seconds: 0 });
  const guest = await until(() => pendingGuest(f.room));
  f.room.admit(guest.id, true);
  const client = server.clients.get(f.room.roomId);
  await until(() => client.snapshot);
  const read = JSON.parse((await callTool(server, 'co2_read')).text);
  const tool = read.items.find(i => i.id === 'tool');
  assert.equal(tool.status, 'failed');
  assert.equal(tool.turn_status, 'running');
  assert.deepEqual(read.notices.map(n => [n.kind, n.item_id, n.turn_id, n.text]), [
    ['tool', tool.id, tool.turn_id, 'Synthetic file missing'],
  ]);
  assert.equal(waitMet(client, 'idle', {}), false);
  assert.doesNotMatch((await callTool(server, 'co2_status')).text, /Synthetic file missing|失败/);
});

test('MCP continues a long native failure over the sealed channel without creating an assistant reply', async t => {
  const message = 'Synthetic quota exhausted.\n' + '请稍后再试😀'.repeat(5000);
  const turns = [{ id: 'failure', status: 'failed', error: { message, codexErrorInfo: 'usageLimitExceeded', additionalDetails: 'private' },
    items: [{ id: 'prompt', type: 'userMessage', content: [{ type: 'text', text: 'Synthetic question' }] }] }];
  const f = await fixture(t, { turns });
  const server = createAgentMcp({ stateDir: f.stateDir, connectionProtection: protection() });
  t.after(() => server.close());
  await callTool(server, 'co2_connect', { invite: f.invite, wait_seconds: 0 });
  const guest = await until(() => pendingGuest(f.room));
  f.room.admit(guest.id, true);
  const client = server.clients.get(f.room.roomId);
  await until(() => client.snapshot);
  const read = JSON.parse((await callTool(server, 'co2_read')).text);
  assert.deepEqual(read.items.map(i => i.role), ['user']);
  assert.match(read.note, /co2_read_notice/);
  let [page] = read.notices;
  assert.equal(page.kind, 'failed');
  assert.equal(page.turn_id, read.items[0].turn_id);
  assert.equal(page.total_chars, message.length);
  assert.equal(page.has_more, true);
  assert.equal(page.text, message.slice(0, page.next_offset));
  const { ref, version } = page;
  const call = args => callTool(server, 'co2_read_notice', { ref, version, ...args });
  for (const invalid of [{ limit: 1 }, { limit: 20001 }, { offset: -1 }, { offset: message.length + 1 }, { offset: 1.2 },
    { version: undefined }, { version: '0'.repeat(64) }, { ref: '1'.repeat(64) }, { offset: message.indexOf('😀') + 1 }]) {
    assert.equal((await call(invalid)).isError, true);
  }
  let assembled = page.text;
  while (page.has_more) {
    const offset = page.next_offset;
    const result = await call({ offset, limit: 12000 });
    assert.equal(result.isError, false, result.isError ? result.text : '');
    page = JSON.parse(result.text);
    assert.equal(page.ref, ref);
    assert.equal(page.version, version);
    assert.equal(page.offset, offset);
    assert.ok(page.text.isWellFormed() && page.next_offset > offset);
    assembled += page.text;
  }
  assert.equal(assembled, message);
  assert.ok(f.hostFrames.every(frame => Buffer.byteLength(frame) <= 96 * 1024
    && !frame.includes('请稍后再试') && !frame.includes(ref) && !frame.includes(version)));
  assert.equal(f.rpc.calls.length, 0);
  f.room.removeGuest(guest.id, true);
  await until(() => client.state === 'ended');
  await assert.rejects(client.readNotice(ref, { version }), /无法读取/);
});

test('MCP reads an encrypted 100k reply from the beginning across snapshot and UTF-16 boundaries', async t => {
  const reply = '首'.repeat(3999) + '😀' + '正文\n甲😀乙'.repeat(14000) + '尾';
  const f = await fixture(t, { reply });
  const server = createAgentMcp({ stateDir: f.stateDir, connectionProtection: protection() });
  t.after(() => server.close());
  const call = (args = {}) => callTool(server, 'co2_read_message', { message_id: 'reply', ...args });
  await callTool(server, 'co2_connect', { invite: f.invite, wait_seconds: 0 });
  const guest = await until(() => pendingGuest(f.room));
  assert.equal((await call()).isError, true);
  f.room.admit(guest.id, true);
  const client = server.clients.get(f.room.roomId);
  await until(() => client.snapshot);
  const browser = f.room.thread.snapshot;
  assert.ok(browser.items.at(-1).text.endsWith('尾'), 'browser keeps its usual tail');
  assert.ok(Buffer.byteLength(JSON.stringify(client.snapshot)) < 48 * 1024);
  const read = JSON.parse((await callTool(server, 'co2_read')).text);
  let page = read.items.find(i => i.id === 'reply');
  assert.equal(page.total_chars, reply.length);
  assert.equal(page.next_offset, 3999);
  assert.equal(page.truncated, true);
  assert.ok(page.has_more);
  assert.match(replySection(client), /无法确认对应哪条提问.*co2_read_message/);
  const version = page.version;
  const first = JSON.parse((await call({ limit: 250 })).text);
  assert.equal(first.text, reply.slice(0, 250));
  assert.equal(first.version, version);
  for (const invalid of [{ limit: 1 }, { limit: 20001 }, { offset: -1 }, { offset: 0.1 }, { offset: 4000, version },
    { offset: 3999 }, { version: '0'.repeat(64) }, { message_id: 'user' }, { message_id: 'private' }]) {
    assert.equal((await call(invalid)).isError, true);
  }
  let assembled = page.text;
  while (page.has_more) {
    const offset = page.next_offset;
    const result = await call({ offset, limit: 20000, version });
    assert.equal(result.isError, false, result.isError ? result.text : '');
    page = JSON.parse(result.text);
    assert.equal(page.offset, offset);
    assert.equal(page.version, version);
    assert.ok(page.next_offset > offset && page.text.length <= 20000 && page.text.isWellFormed());
    assembled += page.text;
  }
  assert.equal(assembled, reply);
  assert.ok(f.hostFrames.every(frame => Buffer.byteLength(frame) <= 96 * 1024 && !frame.includes('正文') && !frame.includes(version)));
  assert.equal(f.rpc.calls.length, 0);
  // A cached prefix cannot authorize another read after revocation.
  f.room.removeGuest(guest.id, true);
  await until(() => client.state === 'ended');
  await assert.rejects(client.readMessage('reply', { version }), /无法读取/);
});

test('visible page handles reject changed text even before a fresh snapshot reaches the Agent', async t => {
  const f = await fixture(t, { reply: 'A'.repeat(24000) });
  const client = new AgentClient({ invite: f.invite, name: 'Codex' });
  t.after(() => client.close());
  await client.connect();
  const guest = await until(() => pendingGuest(f.room));
  f.room.admit(guest.id, true);
  await until(() => client.snapshot);
  const { version, next_offset } = readableItems(client.snapshot).at(-1);
  assert.equal(next_offset, 4000);
  const section = replySection({ snapshot: client.snapshot, proposals: new Map([['p', { status: 'accepted', text: 'Synthetic opening' }]]) });
  assert.match(section, /co2_read_message/);
  assert.ok(section.includes(version) && section.includes('"offset":20000'));
  const original = f.room.thread.messagePage.bind(f.room.thread);
  f.room.thread.messagePage = req => {
    const item = f.room.thread._snapshot.items.find(i => i.id === 'reply');
    item.text = 'B'.repeat(item.text.length);
    return original(req);
  };
  await assert.rejects(client.readMessage('reply', { version, offset: next_offset }), /消息已变化/);
  assert.equal(client.state, 'admitted');
});

test('a legacy host receives no unknown request and the original read still works', async t => {
  const f = await fixture(t);
  f.room.thread.agentSnapshot = undefined;
  const client = new AgentClient({ invite: f.invite, name: 'Claude Code' });
  t.after(() => client.close());
  await client.connect();
  f.room.admit((await until(() => pendingGuest(f.room))).id, true);
  await until(() => client.snapshot);
  await assert.rejects(client.readMessage('reply'), /未提供分段读取/);
  await assert.rejects(client.readNotice('a'.repeat(64), { version: 'b'.repeat(64) }), /未提供提示续读|提示不可见/);
  assert.equal(readableItems(client.snapshot).at(-1).text, PRIVATE_REPLY);
  assert.equal(client.state, 'admitted');
});

test('message ranges are retryable and the room checks visibility even if the Agent forges its local snapshot', async t => {
  const f = await fixture(t, { reply: '行'.repeat(6000) });
  const client = new AgentClient({ invite: f.invite, name: 'Codex' });
  t.after(() => client.close());
  await client.connect();
  const guest = await until(() => pendingGuest(f.room));
  f.room.admit(guest.id, true);
  await until(() => client.snapshot);
  const preview = readableItems(client.snapshot).at(-1);
  const request = { offset: preview.next_offset, limit: 1000, version: preview.version };
  const page = await client.readMessage('reply', request);
  assert.deepEqual(await client.readMessage('reply', request), page);
  assert.equal((await client.readMessage('reply', { ...request, limit: 100 })).text, page.text.slice(0, 100));
  assert.equal((await client.readMessage('user')).text, 'Synthetic opening');
  // Pretend the room has a private item. Even a correct ID and digest
  // must not give the guest a handle that was never in its delivered view.
  const hidden = { id: 'hidden', role: 'assistant', text: 'synthetic hidden item' };
  f.room.thread._snapshot.items.push(hidden);
  client.snapshot.items.push(hidden);
  await assert.rejects(client.readMessage(hidden.id), /不可见/);
  // The old handle stops working as soon as the item leaves the current
  // view, before the next throttled broadcast reaches the guest.
  f.room.latestSnapshot = { ...f.room.latestSnapshot, items: [] };
  await assert.rejects(client.readMessage('reply', request), /不可见/);
});

test('a page of fully escaped JSON still fits a sealed relay frame', async t => {
  const reply = '\u0001'.repeat(25000);
  const f = await fixture(t, { reply });
  const client = new AgentClient({ invite: f.invite, name: 'Claude Code' });
  t.after(() => client.close());
  await client.connect();
  f.room.admit((await until(() => pendingGuest(f.room))).id, true);
  await until(() => client.snapshot);
  const page = await client.readMessage('reply', { limit: 20000 });
  assert.ok(page.next_offset > 0 && page.next_offset < 20000);
  assert.equal(page.text, reply.slice(0, page.next_offset));
  assert.ok(f.hostFrames.every(frame => Buffer.byteLength(frame) <= 96 * 1024));
});
