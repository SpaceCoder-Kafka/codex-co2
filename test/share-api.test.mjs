import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { openShareApi } from '../lib/share-api.mjs';
import { checkedProject, localProjectPath, selectApiSession } from '../lib/share-api-access.mjs';
import { DEFAULT_API_PORT, SHARE_PATH, generateCertificate, validateCertificate } from '../lib/share-api-https.mjs';
import { createManagerSettings } from '../lib/manager-settings.mjs';
import { startOwner, secret } from '../lib/host.mjs';
import { createLoopbackConnection } from '../lib/host-loopback.mjs';
import { withHostProviders } from '../lib/host-sources.mjs';
import { CODEX_CAPABILITIES, CODEX_PROVIDER } from '../lib/codex-provider.mjs';
import { SharingService } from '../lib/sharing-service.mjs';
import { checkLoopbackLan, startLoopbackLanRelay } from './helpers/lan-loopback.mjs';
import { address, browserOrigin, apiManager, guestWithInvite, testTransport, untilApi } from './helpers/share-api.mjs';

const source = randomUUID();
const input = { sessionId: source };
const view = () => ({ title: 'Synthetic private title', status: 'idle', turns: [{ id: 't', status: 'completed', items: [
  { type: 'message', id: 'q', role: 'user', text: 'Synthetic prompt' },
  { type: 'message', id: 'a', role: 'assistant', text: 'Synthetic answer' },
] }] });

async function temporary(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'co2-api-')));
  const runtimeDir = path.join(root, '.coop'), project = path.join(root, 'project'), other = project + '-other';
  const cwd = path.join(project, 'job');
  await Promise.all([fs.mkdir(cwd, { recursive: true }), fs.mkdir(other), fs.mkdir(runtimeDir, { mode: 0o700 })]);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, runtimeDir, project, cwd, other };
}

async function fixture(t, dirs, { provider = 'codex', limit = 10 } = {}) {
  const { runtimeDir, cwd, project } = dirs;
  const calls = { forks: [], opens: [], reads: [], metadata: [], relays: 0, deliveries: [], lists: 0 };
  const projects = new Map([[source, cwd]]);
  const controls = { address, available: true };
  const settings = createManagerSettings({ shareLimit: limit, autoAdmitVisitors: true, autoAdmitAgents: true });
  const connection = createLoopbackConnection({ provider: { ...CODEX_PROVIDER, id: provider },
    instance: { id: provider === 'claude-code' ? 'registry' : 'desktop' }, capabilities: CODEX_CAPABILITIES,
    handlers: {
      projectFor(id) { calls.metadata.push(id); return projects.get(id) ?? null; },
      listSessions() {
        calls.lists++;
        return { sessions: [...projects.keys()].map(id => ({ id, title: 'Synthetic session', cwd: project })), nextCursor: null };
      },
      forkStatus() { return controls.busy ? { status: 'unavailable', reason: 'busy' } : { status: 'native' }; },
      async forkSession(id) {
        const target = randomUUID(); calls.forks.push({ id, target }); projects.set(target, controls.branchCwd ?? projects.get(id));
        if (controls.wait) await controls.wait;
        if (controls.lost) throw new Error('Lost native response');
        return target;
      },
      openSession(id) { calls.opens.push(id); return { title: 'Synthetic branch' }; },
      readSession(id) { calls.reads.push(id); return controls.empty ? { ...view(), turns: [] } : view(); },
      deliver(params) { calls.deliveries.push(params.sessionId); return { outcome: 'queued' }; },
    } });
  const providers = withHostProviders({}, { providers: () => [connection, ...(controls.peers ?? [])] });
  const registrationSecret = secret();
  const lan = await startLoopbackLanRelay({ registrationSecret, lanAddress: address });
  const transport = testTransport();
  let owner;
  const api = await openShareApi({ runtimeDir, issue: req => owner.issueApiInvite(req),
    changed: () => owner.syncApiAccess(), listen: transport.listen,
    selectAddress: selected => {
      if (!controls.address || selected && selected !== controls.address) throw Error('IP changed');
      return controls.address;
    } });
  owner = await startOwner({ ownerDir: new URL('../owner', import.meta.url).pathname, runtimeDir, registrationSecret, attached: true,
    ...providers, managerSettings: settings, shareApi: api, connection: { state: 'local' }, lanConnection: { state: 'local' },
    resolveVisitorHostname: async () => undefined,
    getNetwork: () => ({ perShare: true, intranetOnly: false, lanAddress: address, interfaces: [{ address }] }),
    getInviteOrigin: local => local ? lan.inviteOrigin : null,
    ensureRelay: async local => {
      assert.equal(local, true, 'the API must never try a public relay');
      calls.relays++;
      if (!controls.available) throw Error('Synthetic relay unavailable');
      return lan.url;
    } });
  await api.start();
  let closing;
  const close = () => closing ??= (async () => {
    await api.close(); await owner.close(); connection.close(); await lan.close();
  })();
  t.after(close);
  const manager = await apiManager(t, owner);
  const add = async (data = {}) => {
    const result = await manager.api('add', { roots: [project], enabled: true, ...data });
    assert.equal(result.type, 'share-api-result', result.message);
    return result.secret;
  };
  return { calls, controls, settings, connection, projects, transport, api, owner, manager, add, close, post: transport.post };
}

function expectError(res, status, code) {
  assert.equal(res.status, status);
  assert.equal(res.data.error.code, code);
  assert.deepEqual(Object.keys(res.data), ['error']);
  assert.deepEqual(Object.keys(res.data.error).sort(), ['code', 'message', 'retryable']);
  assert.equal(typeof res.data.error.retryable, 'boolean');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.doesNotMatch(JSON.stringify(res.data), /Synthetic|inviteUrl|Bearer|#room|\.coop/);
}

test('HTTPS registration is owner-only, opt-in, private, starts without a room, and survives restart', async t => {
  const dirs = await temporary(t), f = await fixture(t, dirs);
  assert.equal(f.api.enabled, false);
  assert.equal(f.transport.bindings.length, 0);
  assert.deepEqual(f.manager.state().shareApi.keys, []);
  const unauth = new WebSocket(f.owner.baseUrl.replace('http:', 'ws:') + '/owner', { origin: f.owner.baseUrl });
  await once(unauth, 'open');
  const closed = once(unauth, 'close');
  unauth.send(JSON.stringify({ type: 'share-api', action: 'add', data: { roots: [dirs.project], enabled: true } }));
  assert.equal((await closed)[0], 1008);
  assert.equal(f.transport.bindings.length, 0);
  const observer = await apiManager(t, f.owner);
  const key = await f.add({ name: 'Synthetic tool' });
  assert.equal(key.length, 43);
  assert.deepEqual(f.manager.state().rooms, []);
  assert.equal(f.manager.state().shareApi.endpoint, 'https://' + address + ':' + DEFAULT_API_PORT + SHARE_PATH);
  await untilApi(() => observer.state().shareApi.online);
  assert.equal(JSON.stringify(observer.messages).includes(key), false);
  const pem = await f.manager.api('certificate');
  assert.match(pem.certificate, /BEGIN CERTIFICATE/);
  assert.doesNotMatch(pem.certificate, /PRIVATE/);
  const file = path.join(dirs.runtimeDir, 'share-api.json'), stored = await fs.readFile(file, 'utf8');
  assert.equal(stored.includes(key), false);
  assert.doesNotMatch(JSON.stringify(f.api.view()), /PRIVATE KEY|"(?:hash|salt|secret|tls|privateKey)":/);
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    assert.equal((await fs.stat(dirs.runtimeDir)).mode & 0o777, 0o700);
  }
  assert.equal((await f.manager.api('add', { roots: [dirs.project], secret: key })).type, 'error');
  assert.equal((await f.manager.api('configure', { enabled: true, port: 0 })).type, 'error');
  assert.equal((await f.manager.api('configure', { enabled: true, origins: ['*'] })).type, 'error');
  f.transport.occupied = true;
  assert.equal((await f.manager.api('configure', { enabled: true, port: 48321 })).type, 'error');
  assert.equal(f.api.view().port, DEFAULT_API_PORT);
  f.controls.address = null;
  assert.equal(f.api.view().online, false);
  expectError(await f.post(key, input), 503, 'INVITE_UNAVAILABLE');
  assert.equal(f.calls.metadata.length, 0);
  await f.close();
  assert.ok(f.transport.bindings.every(item => item.closed));
  const next = await fixture(t, dirs);
  assert.ok(next.api.view().online);
  assert.equal((await next.manager.api('certificate')).certificate, pem.certificate);
  assert.equal((await next.post(key, input)).status, 200);
  await next.manager.api('configure', { enabled: false });
  assert.equal(next.owner.rooms.size, 0);
  assert.ok(next.transport.bindings.at(-1).closed);
});

test('the only route has exact CORS, peer, Host, method, header and body checks before lookup', async t => {
  const f = await fixture(t, await temporary(t));
  const key = await f.add({ origins: [browserOrigin] });
  const headers = { Origin: browserOrigin, 'Access-Control-Request-Headers': 'authorization, content-type',
    'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Private-Network': 'true' };
  const options = await f.post(null, undefined, { method: 'OPTIONS', headers });
  assert.equal(options.status, 204);
  assert.equal(options.headers['access-control-allow-origin'], browserOrigin);
  assert.equal(options.headers['access-control-allow-private-network'], 'true');
  for (const change of [{ Origin: 'null' }, { Origin: browserOrigin + '.invalid' }, { 'Access-Control-Request-Headers': 'X-Secret' }]) {
    expectError(await f.post(null, undefined, { method: 'OPTIONS', headers: { ...headers, ...change } }), 403, 'REQUEST_DENIED');
  }
  for (const route of ['/owner', '/host/connect', '/guest', '/api/v1/sessions', SHARE_PATH + '?key=no']) {
    expectError(await f.post(key, input, { route }), 403, 'REQUEST_DENIED');
  }
  for (const changed of [{ Origin: 'http://tools.example.com' }, { Host: 'localhost' }, { 'X-Forwarded-For': '192.168.0.2' }]) {
    expectError(await f.post(key, input, { headers: changed }), 403, 'REQUEST_DENIED');
  }
  f.transport.peer = '203.0.113.3';
  expectError(await f.post(key, input), 403, 'REQUEST_DENIED');
  f.transport.peer = '10.0.0.2'; f.transport.local = '10.0.0.3';
  expectError(await f.post(key, input), 403, 'REQUEST_DENIED');
  f.transport.local = address;
  for (const bad of [null, secret(), 'bad']) expectError(await f.post(bad, input), 401, 'INVALID_KEY');
  for (const bad of [[], null, {}, '{', ' '.repeat(1100), { ...input, agent: 'other' }, { ...input, cwd: '/' },
    { ...input, fork: false }, { ...input, intranetOnly: false }, { sessionId: '../test' }]) {
    expectError(await f.post(key, bad), 400, 'INVALID_REQUEST');
  }
  expectError(await f.post(key, input, { method: 'GET' }), 400, 'INVALID_REQUEST');
  expectError(await f.post(key, input, { headers: { 'Content-Type': 'text/plain' } }), 400, 'INVALID_REQUEST');
  assert.equal(f.calls.metadata.length, 0);
  assert.equal(f.calls.relays, 0);
  const result = await f.post(key, input, { headers: { Origin: browserOrigin } });
  assert.equal(result.status, 200);
  assert.equal(result.headers['access-control-allow-origin'], browserOrigin);
  assert.deepEqual(Object.keys(result.data), ['inviteUrl']);
  assert.equal(result.headers['cache-control'], 'no-store');
  assert.ok(result.data.inviteUrl.startsWith('http://' + address + ':'));
  assert.equal(result.data.inviteUrl.includes(key), false);
});

test('real project hierarchy, current key authorization and exact ID precede reads, forks and invitations', async t => {
  const dirs = await temporary(t), f = await fixture(t, dirs);
  const key = await f.add(), otherKey = await f.add({ roots: [dirs.other], secret: secret() });
  const alias = path.join(dirs.project, 'outside');
  await fs.symlink(dirs.other, alias, 'dir');
  for (const cwd of [dirs.other, alias, path.join(dirs.project, 'gone'), dirs.project + '/x/../job', null, 'x'.repeat(4200), 'relative']) {
    f.projects.set(source, cwd);
    expectError(await f.post(key, input), 404, 'SESSION_UNAVAILABLE');
  }
  f.projects.set(source, dirs.cwd);
  expectError(await f.post(otherKey, input), 404, 'SESSION_UNAVAILABLE');
  expectError(await f.post(key, { sessionId: randomUUID() }), 404, 'SESSION_UNAVAILABLE');
  for (const method of ['opens', 'reads', 'forks']) assert.deepEqual(f.calls[method], []);
  assert.equal(f.calls.relays, 0);
  const first = await f.post(key, input);
  assert.equal(first.status, 200);
  const target = f.calls.forks[0].target;
  expectError(await f.post(key, { sessionId: target }), 409, 'SOURCE_REQUIRED');
  f.projects.set(target, dirs.other);
  expectError(await f.post(key, input), 404, 'SESSION_UNAVAILABLE');
  f.projects.set(target, dirs.cwd);
  await fs.rmdir(dirs.cwd);
  expectError(await f.post(key, input), 404, 'SESSION_UNAVAILABLE');
  assert.equal(f.calls.forks.length, 1);
  assert.equal(f.calls.relays, 1);
  const keyId = f.api.view().keys[0].id;
  await f.manager.api('edit', { id: keyId, enabled: false });
  expectError(await f.post(key, input), 401, 'INVALID_KEY');
  assert.equal((await guestWithInvite(t, first.data.inviteUrl)).decision, 'denied');
});

test('ten parallel requests reserve one native branch and room, produce separate visits, and reuse after release and restart', async t => {
  const dirs = await temporary(t), f = await fixture(t, dirs, { limit: 1 });
  const key = await f.add();
  const replies = await Promise.all(Array.from({ length: 10 }, () => f.post(key, input)));
  for (const reply of replies) assert.equal(reply.status, 200, reply.data.error?.code);
  const fragments = replies.map(r => new URLSearchParams(new URL(r.data.inviteUrl).hash.slice(1)));
  assert.equal(new Set(fragments.map(p => p.get('room'))).size, 1);
  assert.equal(new Set(fragments.map(p => p.get('visit'))).size, 10);
  assert.equal(f.calls.forks.length, 1);
  assert.equal(f.calls.relays, 1);
  assert.equal(f.owner.rooms.size, 1);
  assert.equal(f.manager.state().rooms[0].inviteUrl, null);
  assert.equal(f.manager.state().rooms[0].apiShare, true);
  assert.equal(f.manager.state().history.length, 0);
  const another = randomUUID(); f.projects.set(another, dirs.cwd);
  expectError(await f.post(key, { sessionId: another }), 429, 'SHARE_LIMIT_REACHED');
  const branch = f.calls.forks[0].target;
  assert.ok(f.calls.reads.every(id => id === branch));
  f.owner.revokeAll();
  assert.equal((await f.post(key, input)).status, 200);
  assert.equal(f.calls.forks.length, 1);
  const metadata = await fs.readFile(path.join(dirs.runtimeDir, 'api-forks.json'), 'utf8');
  assert.doesNotMatch(metadata, /Synthetic|invite|scope|visit|secret|cwd|keyId/i);
  await f.close();
  const restarted = await fixture(t, dirs);
  restarted.projects.set(branch, dirs.cwd);
  assert.equal(restarted.owner.rooms.size, 0);
  assert.equal((await restarted.post(key, input)).status, 200);
  assert.deepEqual(restarted.calls.forks, []);
  assert.deepEqual(restarted.calls.opens, [branch]);
});

test('one sealed browser identity wins a ticket and keeps only its own short reconnect proof', async t => {
  const f = await fixture(t, await temporary(t)), key = await f.add();
  const { inviteUrl } = (await f.post(key, input)).data;
  const room = [...f.owner.rooms.values()][0];
  assert.equal(room.permissions, null);
  assert.equal(room.recovery, null);
  assert.equal((await guestWithInvite(t, inviteUrl, { skipTicket: true })).decision, 'denied');
  assert.equal((await guestWithInvite(t, inviteUrl, { agent: true })).decision, 'denied');
  const guests = await Promise.all([guestWithInvite(t, inviteUrl), guestWithInvite(t, inviteUrl)]);
  assert.deepEqual(guests.map(g => g.decision).sort(), ['admitted', 'denied']);
  const guest = guests.find(g => g.decision === 'admitted');
  const ticket = new URLSearchParams(new URL(inviteUrl).hash.slice(1)).get('visit');
  assert.ok((await untilApi(guest.snapshot)).items.some(i => i.text === 'Synthetic answer'));
  for (const value of [ticket, guest.proof, key]) {
    assert.equal(JSON.stringify(guest.sealed.raw).includes(value), false);
    assert.equal(JSON.stringify(room.view()).includes(value), false);
  }
  assert.equal(guest.messages.some(m => m.payload?.type === 'visitor-recovery'), false);
  const id = [...room.guests.values()][0].participantId;
  assert.equal((await guestWithInvite(t, inviteUrl, { proof: guest.proof })).decision, 'denied');
  await f.manager.call({ type: 'set-auto-admit-visitors', enabled: false }, 'visitor-admission-result');
  assert.equal(room.guests.size, 1);
  guest.ws.close();
  await untilApi(() => !room.guests.size);
  assert.equal((await guestWithInvite(t, inviteUrl)).decision, 'denied');
  const again = await guestWithInvite(t, inviteUrl, { proof: guest.proof });
  assert.equal(again.decision, 'admitted');
  assert.equal([...room.guests.values()][0].participantId, id);
  await f.manager.call({ type: 'set-message-approval', role: 'visitor', required: true }, 'message-approval-result');
  const proposal = { type: 'proposal', text: 'Synthetic visitor follow-up', requestId: randomUUID() };
  again.send(proposal);
  const pending = await untilApi(() => room.view().proposals.find(p => p.status === 'pending'));
  assert.equal(f.calls.deliveries.length, 0);
  f.manager.send({ type: 'approve', roomId: room.roomId, proposalId: pending.id });
  await untilApi(() => f.calls.deliveries.length);
  again.send(proposal);
  await untilApi(() => room.view().proposals[0].status === 'queued');
  assert.deepEqual(f.calls.deliveries, [room.threadId]);
  room.removeGuest([...room.guests.keys()][0]);
  assert.equal((await guestWithInvite(t, inviteUrl, { proof: guest.proof })).decision, 'denied');
});

test('two keys reuse one API branch while a manual fork is independent, including selective revocation', async t => {
  const dirs = await temporary(t), f = await fixture(t, dirs);
  const key1 = await f.add({ roots: [dirs.project, dirs.other] }), key2 = await f.add({ roots: [dirs.cwd] });
  const [manual, link1, link2] = await Promise.all([
    f.manager.call({ type: 'share-fork', threadId: source, intranetOnly: true }),
    f.post(key1, input), f.post(key2, input),
  ]);
  assert.equal(manual.type, 'share-result', manual.message);
  assert.equal(link1.status, 200);
  assert.equal(link2.status, 200);
  const first = await guestWithInvite(t, link1.data.inviteUrl), second = await guestWithInvite(t, link2.data.inviteUrl);
  assert.ok(first.decision === 'admitted' && second.decision === 'admitted');
  assert.equal(f.calls.forks.length, 2);
  const normal = f.owner.rooms.get(manual.roomId), room = [...f.owner.rooms.values()].find(r => r.apiVisits);
  assert.notEqual(normal.threadId, room.threadId);
  assert.notEqual(normal.inviteToken, room.inviteToken);
  assert.equal(room.guests.size, 2);
  expectError(await f.post(key1, { sessionId: normal.threadId }), 409, 'SOURCE_REQUIRED');
  assert.equal((await f.manager.call({ type: 'share', threadId: room.threadId, intranetOnly: true })).type, 'error');
  const unused = await f.post(key1, input);
  const [k1, k2] = f.api.view().keys;
  await f.manager.api('edit', { id: k1.id, roots: [dirs.other] });
  await untilApi(() => first.messages.some(m => m.type === 'revoked'));
  assert.equal(room.guests.size, 1);
  assert.equal((await guestWithInvite(t, unused.data.inviteUrl)).decision, 'denied');
  expectError(await f.post(key1, input), 404, 'SESSION_UNAVAILABLE');
  assert.equal(second.ws.readyState, WebSocket.OPEN);
  assert.equal(normal.closed, false);
  await f.manager.api('edit', { id: k2.id, enabled: false });
  await untilApi(() => second.messages.some(m => m.type === 'revoked'));
  assert.equal(room.guests.size, 0);
  assert.equal(normal.closed, false);
  await f.manager.api('configure', { enabled: false });
  assert.equal(room.closed, true);
  assert.equal(normal.closed, false);
});

test('authorization is checked again after native fork, prior to opening the branch or issuing an invite', async t => {
  const dirs = await temporary(t), f = await fixture(t, dirs);
  const key = await f.add();
  const wait = Promise.withResolvers(); f.controls.wait = wait.promise;
  const pending = f.post(key, input);
  await untilApi(() => f.calls.forks.length);
  const id = f.api.view().keys[0].id;
  await f.manager.api('edit', { id, enabled: false });
  wait.resolve();
  expectError(await pending, 401, 'INVALID_KEY');
  assert.deepEqual(f.calls.opens, []);
  assert.equal(f.owner.rooms.size, 0);
  await f.manager.api('edit', { id, enabled: true });
  assert.equal((await f.post(key, input)).status, 200);
  assert.equal(f.calls.forks.length, 1);
});

test('unsupported, busy and uncertain native operations never fall back or repeat a mutation', async t => {
  const dirs = await temporary(t), f = await fixture(t, dirs);
  const key = await f.add();
  f.controls.busy = true;
  expectError(await f.post(key, input), 409, 'SESSION_BUSY');
  f.controls.busy = false;
  f.controls.lost = true;
  for (let i = 0; i < 2; i++) expectError(await f.post(key, input), 409, 'FORK_UNCONFIRMED');
  assert.equal(f.calls.forks.length, 1);
  assert.deepEqual(f.calls.reads, []);
  assert.equal(f.owner.rooms.size, 0);
  const check = await untilApi(() => f.manager.state().apiForks[0]?.pending);
  const discard = { type: 'discard-fork-check', threadId: source, operationId: check.operationId, confirmed: true };
  assert.equal((await f.manager.call(discard, 'fork-check-cleared')).type, 'error', 'requires the explicit API store');
  assert.equal((await f.manager.call({ ...discard, api: true, confirmed: false }, 'fork-check-cleared')).type, 'error');
  assert.equal((await f.manager.call({ ...discard, api: true }, 'fork-check-cleared')).type, 'fork-check-cleared');
  assert.deepEqual(f.manager.state().apiForks, []);
  assert.equal(f.calls.forks.length, 1, 'owner review never forks on its own');
});

test('an invitation failure keeps the verified native ID and frees the slot for retry', async t => {
  const f = await fixture(t, await temporary(t), { limit: 1 });
  const key = await f.add();
  f.controls.available = false;
  expectError(await f.post(key, input), 503, 'INVITE_UNAVAILABLE');
  assert.equal(f.owner.rooms.size, 0);
  f.controls.available = true;
  assert.equal((await f.post(key, input)).status, 200);
  assert.equal(f.calls.forks.length, 1);
  assert.deepEqual(f.calls.opens, [f.calls.forks[0].target, f.calls.forks[0].target]);
});

for (const provider of ['claude-code', 'deepseek-harness']) {
  test(provider + ' uses the same native ID and only opens its own verified branch', async t => {
    const f = await fixture(t, await temporary(t), { provider });
    const key = await f.add();
    const first = await f.post(key, input);
    assert.equal(first.status, 200, first.data.error?.code);
    assert.equal((await f.post(key, { ...input, agent: provider })).status, 200);
    assert.equal(f.calls.forks.length, 1);
    const target = f.calls.forks[0].target;
    assert.equal([...f.owner.rooms.values()][0].threadId, provider + ':' + target);
    assert.deepEqual(f.calls.opens, [target]);
    const guest = await guestWithInvite(t, first.data.inviteUrl);
    assert.equal(guest.decision, 'admitted');
    guest.send({ type: 'proposal', requestId: randomUUID(), text: 'Synthetic follow-up' });
    await untilApi(() => f.calls.deliveries.length);
    assert.deepEqual(f.calls.deliveries, [target]);
    assert.equal(f.calls.lists, 0, 'no list query, even when selecting a provider for the fork');
  });
}

test('ambiguous authorized IDs require a provider and cleanup cannot broaden a saved path', async t => {
  const { cwd, project, other } = await temporary(t);
  const key = { roots: [project] };
  const sourceFor = async id => ({ project: async () => id.startsWith('deepseek-harness:') ? other : cwd });
  await assert.rejects(selectApiSession(input, key, sourceFor), { code: 'AGENT_REQUIRED' });
  assert.equal((await selectApiSession({ ...input, agent: 'claude-code' }, key, sourceFor)).source, 'claude-code:' + source);
  assert.equal((await selectApiSession({ ...input, agent: 'codex' }, key, sourceFor)).source, source);
  await fs.rm(project, { recursive: true });
  await fs.symlink(other, project, 'dir');
  await assert.rejects(checkedProject({ project: async () => project }, key), { code: 'SESSION_UNAVAILABLE' });
});

test('certificate and saved key checks fail closed without exposing private runtime files', async t => {
  const { runtimeDir } = await temporary(t);
  const tls = await generateCertificate(runtimeDir, address);
  assert.equal(validateCertificate(tls, address).checkIP(address), address);
  assert.throws(() => validateCertificate(tls, '192.168.44.12'));
  assert.throws(() => validateCertificate({ ...tls, key: 'bad' }, address));
  const file = path.join(runtimeDir, 'share-api.json');
  await fs.writeFile(file, '{"enabled":true}', { mode: 0o600 });
  const api = await openShareApi({ runtimeDir, listen: () => assert.fail('must stay closed') });
  assert.equal(api.enabled, false);
  assert.equal(api.view().failed, true);
  await assert.rejects(api.manage('configure', { enabled: true }), /安全/);
  if (process.platform !== 'win32') {
    await fs.unlink(file); await fs.symlink(path.join(runtimeDir, 'missing'), file);
    assert.equal((await openShareApi({ runtimeDir })).view().failed, true);
  }
});

test('a real service and host hub reopen the API, never its room, tickets or visitor permissions', async t => {
  const services = [];
  t.after(async () => { for (const service of services) await service.close(); });
  const { runtimeDir, project, cwd } = await temporary(t);
  const transport = testTransport(), branch = randomUUID(), calls = [];
  const start = async () => {
    const service = new SharingService({ mode: 'host', attach: true, deferDesktop: true, persistentLan: true,
      hostPlugins: true, claudeCodeFallback: false, resourceRoot: path.resolve('.'), runtimeDir, lazyPublic: true }, {
      openShareApi: options => openShareApi({ ...options, listen: transport.listen }),
      lanInterfaces: () => [{ name: 'synthetic', address }], selectLanAddress: () => address,
      startTunnel: () => assert.fail('an API call must not start a tunnel'),
      startRelay: startLoopbackLanRelay, checkHealth: (origin, { signal }) => checkLoopbackLan(new URL(origin), signal),
      publishLanBonjour: async () => null, resolveVisitorHostname: async () => undefined,
      attachDesktop: async () => ({
        listThreads: async () => assert.fail('no picker required'),
        projectFor: async id => [source, branch].includes(id) ? cwd : null,
        forkStatus: async () => ({ status: 'native' }),
        forkThread: async id => { calls.push(['fork', id]); return branch; },
        selectThread: async id => { calls.push(['select', id]); },
        rpcFactory: async () => {
          const rpc = new EventEmitter();
          rpc.close = () => {};
          rpc.request = async (method, { threadId }) => {
            assert.ok(['thread/read', 'thread/resume'].includes(method));
            assert.equal(threadId, branch);
            return { thread: { id: branch, cwd, name: 'Synthetic branch', status: { type: 'idle' },
              turns: [{ id: 't', status: 'completed', items: [
                { type: 'userMessage', id: 'q', content: [{ type: 'text', text: 'Synthetic question' }] },
                { type: 'agentMessage', id: 'a', text: 'Synthetic answer' },
              ] }] } };
          };
          return rpc;
        },
        close() {},
      }),
    });
    services.push(service);
    await service.start();
    await untilApi(() => service.hostHub.providers().some(c => c.provider.id === 'codex'));
    assert.equal(service.owner.rooms.size, 0);
    assert.equal(service.defaultLan, false);
    return service;
  };
  const first = await start(), manager = await apiManager(t, first.owner);
  const { secret: key } = await manager.api('add', { enabled: true, roots: [project] });
  assert.ok(key);
  const response = await transport.post(key, input);
  assert.equal(response.status, 200, response.data.error?.code);
  const guest = await guestWithInvite(t, response.data.inviteUrl);
  assert.equal(guest.decision, 'admitted');
  assert.match(JSON.stringify(await untilApi(guest.snapshot)), /Synthetic answer/);
  const [room] = first.owner.rooms.values();
  const oldRoom = { roomId: room.roomId, inviteToken: room.inviteToken };
  assert.equal(room.threadId, branch);
  assert.equal(first.defaultLan, false);
  assert.deepEqual(first.history.list(), []);
  await first.setBackgroundEnabled(false);
  await first.setBackgroundEnabled(true);
  assert.equal(first.lan.recovery.status(oldRoom, room.inviteOrigin).status, 'unavailable');
  await first.close();
  assert.ok(transport.bindings[0].closed);
  const second = await start();
  assert.deepEqual(second.lan.recovery.waitingLanRooms(), []);
  assert.equal(second.lan.recovery.status(oldRoom, room.inviteOrigin).status, 'unavailable');
  assert.equal(transport.bindings.length, 2);
  assert.deepEqual(calls, [['fork', source], ['select', branch]]);
  const fresh = await transport.post(key, input);
  assert.equal(fresh.status, 200);
  assert.notEqual(new URLSearchParams(new URL(fresh.data.inviteUrl).hash.slice(1)).get('room'), room.roomId);
  assert.equal((await guestWithInvite(t, fresh.data.inviteUrl)).decision, 'admitted');
  assert.deepEqual(calls, [['fork', source], ['select', branch], ['select', branch]]);
});

test('the runtime selected for a Claude branch must independently confirm its project before opening', async t => {
  const dirs = await temporary(t), f = await fixture(t, dirs, { provider: 'claude-code' });
  const key = await f.add(), wait = Promise.withResolvers();
  f.controls.wait = wait.promise;
  const response = f.post(key, { ...input, agent: 'claude-code' });
  await untilApi(() => f.calls.forks.length);
  const [{ target }] = f.calls.forks;
  let cwd = dirs.other;
  const peer = createLoopbackConnection({ provider: { ...CODEX_PROVIDER, id: 'claude-code' },
    instance: { id: target }, capabilities: CODEX_CAPABILITIES, handlers: {
      projectFor(id) { assert.equal(id, target); return cwd; },
      openSession(id) { f.calls.opens.push(id); return { title: 'Synthetic' }; },
      readSession(id) { f.calls.reads.push(id); return view(); },
    } });
  t.after(() => peer.close());
  f.controls.peers = [peer];
  wait.resolve();
  expectError(await response, 404, 'SESSION_UNAVAILABLE');
  assert.deepEqual(f.calls.opens, []);
  assert.deepEqual(f.calls.reads, []);
  assert.equal(f.calls.relays, 0);
  cwd = dirs.cwd;
  assert.equal((await f.post(key, input)).status, 200);
  assert.deepEqual(f.calls.opens, [target]);
  assert.equal(f.calls.forks.length, 1);
});

test('a failed HTTPS startup never prevents revocation, reconfiguration or certificate renewal', async t => {
  const dirs = await temporary(t), f = await fixture(t, dirs);
  const key = await f.add(), id = f.api.view().keys[0].id, cert = (await f.api.manage('certificate')).certificate;
  await f.close();
  const transport = testTransport();
  transport.occupied = true;
  const api = await openShareApi({ runtimeDir: dirs.runtimeDir, selectAddress: () => address,
    changed() {}, listen: transport.listen, issue: () => assert.fail('the key must stay revoked') });
  t.after(() => api.close());
  await api.start();
  assert.equal(api.view().online, false);
  await api.manage('edit', { id, enabled: false });
  assert.equal(api.view().keys[0].enabled, false);
  assert.match(api.view().error, /端口/);
  transport.occupied = false;
  await api.manage('configure', { port: 49152, regenerate: true });
  assert.equal(api.view().online, true);
  assert.notEqual((await api.manage('certificate')).certificate, cert);
  expectError(await transport.post(key, input), 401, 'INVALID_KEY');
});

test('project authorization normalizes ordinary Windows drive aliases and rejects nonlocal or ambiguous paths', () => {
  const project = path.win32.join('C:\\', 'Jobs', 'Job 1');
  assert.equal(localProjectPath('\\\\?\\' + project, 'win32'), project);
  assert.equal(localProjectPath('C:/Jobs/Job 1', 'win32'), project);
  for (const value of ['\\\\remote\\jobs', '\\\\?\\UNC\\remote\\jobs', 'C:folder', '\\\\.\\device', 'C:\\Jobs\\..\\Other',
    'C:\\Jobs\\Other:stream', 'C:\\Jobs\\NUL', 'C:\\Jobs\\alias.']) assert.equal(localProjectPath(value, 'win32'), null);
});

test('a saved fork with missing history cannot issue an empty invitation or trigger a replacement fork', async t => {
  const f = await fixture(t, await temporary(t)), key = await f.add();
  assert.equal((await f.post(key, input)).status, 200);
  f.owner.revokeAll();
  f.controls.empty = true;
  expectError(await f.post(key, input), 409, 'SESSION_NOT_OPEN');
  assert.equal(f.owner.rooms.size, 0);
  f.controls.empty = false;
  assert.equal((await f.post(key, input)).status, 200);
  assert.equal(f.calls.forks.length, 1);
});
