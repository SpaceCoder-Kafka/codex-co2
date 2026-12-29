import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { createForkShares, openForkShares } from '../lib/fork-shares.mjs';
import { startOwner, secret } from '../lib/host.mjs';
import { startRelay } from '../lib/relay.mjs';
import { createManagerSettings, openManagerSettings } from '../lib/manager-settings.mjs';
import { createLoopbackConnection } from '../lib/host-loopback.mjs';
import { withHostProviders } from '../lib/host-sources.mjs';
import { CODEX_CAPABILITIES, CODEX_PROVIDER } from '../lib/codex-provider.mjs';

const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
const current = () => true;
const view = () => ({ title: 'Private title', status: 'idle', turns: [{ id: 't', status: 'completed', items: [
  { type: 'message', id: 'm', role: 'user', text: 'Private question' },
  { type: 'message', id: 'n', role: 'assistant', text: 'Private answer' },
] }] });
const session = sessionId => ({ sessionId, provider: CODEX_PROVIDER, supports: key => key === 'deliver.text', read: async () => view() });
const native = create => async () => ({ status: async () => ({ status: 'native' }), create });
async function temporary(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'co2-forks-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const runtime = path.join(dir, '.coop');
  await fs.mkdir(runtime, { mode: 0o700 });
  return runtime;
}

test('old preferences default to direct sharing, new preferences are private, typed and atomic with other edits', async t => {
  const dir = await temporary(t), file = path.join(dir, 'settings.json');
  await fs.writeFile(file, JSON.stringify({ version: 1, shareLimit: 4 }), { mode: 0o600 });
  const settings = await openManagerSettings(file);
  assert.equal(settings.get().forkByDefault, false);
  for (const invalid of [0, 1, 'true', null, undefined, {}]) await assert.rejects(settings.setForkByDefault(invalid), /无效/);
  await Promise.all([settings.setForkByDefault(true), settings.setShareLimit(8)]);
  const saved = await openManagerSettings(file);
  assert.equal(saved.get().forkByDefault, true); assert.equal(saved.get().shareLimit, 8);
  if (process.platform !== 'win32') assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  const failed = createManagerSettings({ persist: async () => { throw Error('read only'); } });
  await assert.rejects(failed.setForkByDefault(true)); assert.equal(failed.get().forkByDefault, false);
  await fs.writeFile(file, JSON.stringify({ version: 1, shareLimit: 4, forkByDefault: 1 }));
  await assert.rejects(openManagerSettings(file), /不兼容/);
});

test('the private mapping survives restarts and history eviction, with no messages, titles or link credentials', async t => {
  const dir = await temporary(t), file = path.join(dir, 'share-forks.json');
  let store = await openForkShares(dir, native(() => b));
  const candidate = await store.resolve(a, current);
  assert.equal(store.get(a).threadId, undefined);
  assert.equal(store.get(a).pending.threadId, b);
  await candidate.verify(session(b));
  // More mappings than the share history limit, including simultaneous disk writes.
  store = await openForkShares(dir, native(() => randomUUID()));
  await Promise.all(Array.from({ length: 52 }, async () => {
    const source = randomUUID(), child = await store.resolve(source, current);
    await child.verify(session(child.threadId));
  }));
  await store.close();
  const restored = await openForkShares(dir);
  assert.deepEqual(restored.get(a), { sourceId: a, threadId: b, method: 'native', previous: [] });
  assert.equal(restored.list().length, 53);
  if (process.platform !== 'win32') assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  const text = await fs.readFile(file, 'utf8');
  assert.doesNotMatch(text, /private|title|invite|admission|secret|author|credential|token|cwd/i);
  await fs.writeFile(file, JSON.stringify({ version: 1, branches: [restored.get(a), restored.get(a)] }));
  await assert.rejects(openForkShares(dir), { code: 'fork_store' });
  await fs.writeFile(file, '{');
  await assert.rejects(openForkShares(dir), { code: 'fork_store' });
  if (process.platform !== 'win32') {
    await fs.unlink(file); await fs.symlink(path.join(dir, 'missing'), file);
    await assert.rejects(openForkShares(dir), { code: 'fork_store' });
  }
});

test('a lost creation reply is reconciled by operation ID across restart without a second native mutation', async t => {
  const dir = await temporary(t), attempts = [];
  const sourceFor = native((op, { reconcile }) => {
    attempts.push({ op, reconcile });
    if (!reconcile) throw Error('lost reply');
    return b;
  });
  const first = await openForkShares(dir, sourceFor);
  await assert.rejects(first.resolve(a, current), { code: 'fork_unconfirmed' });
  const op = first.get(a).pending.operationId;
  const second = await openForkShares(dir, sourceFor);
  await assert.rejects(second.discard(a, randomUUID()), { code: 'fork_stale' });
  await (await second.resolve(a, current)).verify(session(b));
  assert.equal(second.get(a).threadId, b);
  assert.deepEqual(attempts, [{ op, reconcile: false }, { op, reconcile: true }]);
  assert.equal(second.get(a).pending, undefined);
});

test('an interrupted durable write never promotes or forgets a fork and cannot cause blind creation', async () => {
  for (const failAt of [1, 2, 3]) {
    let writes = 0, mutations = 0, checks = 0;
    const store = createForkShares({
      entries: [{ sourceId: a, threadId: b, previous: [], method: 'native' }],
      sourceFor: native((_, { reconcile }) => { if (reconcile) checks++; else mutations++; return c; }),
      persist() { if (++writes === failAt) throw Error('disk'); },
    });
    const promote = async () => (await store.resolve(a, current)).verify(session(c));
    await assert.rejects(promote(), { code: 'fork_store' });
    assert.equal(store.get(a).threadId, b);
    assert.equal(mutations, failAt === 1 ? 0 : 1);
    await promote();
    assert.equal(mutations, 1); assert.equal(checks, failAt === 2 ? 1 : 0);
    assert.deepEqual(store.get(a), { sourceId: a, threadId: c, method: 'native', previous: [b] });
  }
});

test('unverified candidates cannot replace a live association and dismissing a pending record preserves the old ID', async () => {
  const existing = { sourceId: a, threadId: b, previous: [], method: 'native' };
  for (const invalid of [a, a.toUpperCase(), b, 'claude-code:' + c, 'not a session', '']) {
    const store = createForkShares({ entries: [existing], sourceFor: native(() => invalid) });
    await assert.rejects(store.resolve(a, current), { code: 'fork_unconfirmed' });
    assert.equal(store.get(a).threadId, b);
  }
  const store = createForkShares({ entries: [existing], sourceFor: native(() => c) });
  const candidate = await store.resolve(a, current);
  for (const invalid of [null, session(a), { ...session(c), closed: true }, { ...session(c), supports: () => false },
    { ...session(c), provider: { id: 'another' } }, { ...session(c), read: () => ({ ...view(), status: 'offline' }) },
    { ...session(c), read: () => ({ ...view(), turns: [{ items: [{ type: 'message', text: ' ' }] }] }) },
    { ...session(c), read: () => ({ ...view(), turns: [] }) }]) {
    await assert.rejects(candidate.verify(invalid), error => ['invalid_fork_result', 'fork_unverified'].includes(error.code));
    assert.equal(store.get(a).threadId, b);
  }
  await store.discard(a, store.get(a).pending.operationId);
  assert.deepEqual(store.get(a), existing);
});

test('transient or unsupported hosts never trigger a copy, an original share or a retry after ambiguous completion', async () => {
  for (const status of ['unknown', 'unavailable', 'unsupported']) {
    const store = createForkShares({ sourceFor: () => ({ status: () => ({ status }), create: () => assert.fail('unexpected mutation') }) });
    assert.deepEqual(await store.status(a), { status });
    await assert.rejects(store.resolve(a, current), { code: 'fork_unavailable' });
    assert.equal(store.get(a), undefined);
  }
  for (const outcome of ['rejected', 'notSubmitted', 'unknown']) {
    const store = createForkShares({ sourceFor: native(() => { throw Object.assign(Error('provider'), { outcome }); }) });
    await assert.rejects(store.resolve(a, current), { code: outcome === 'unknown' ? 'fork_unconfirmed' : 'fork_rejected' });
    assert.equal(!!store.get(a)?.pending, outcome === 'unknown');
  }
});

async function until(fn) {
  for (let n = 0; n < 800; n++) { const value = fn(); if (value) return value; await delay(10); }
  assert.fail('Timed out waiting for synthetic manager');
}

async function manager(t, owner) {
  const socket = new WebSocket(owner.baseUrl.replace('http:', 'ws:') + '/owner', { origin: owner.baseUrl });
  const messages = [], send = frame => socket.send(JSON.stringify(frame));
  t.after(() => socket.terminate());
  socket.on('message', data => messages.push(JSON.parse(data)));
  await once(socket, 'open');
  send({ type: 'auth', token: new URLSearchParams(new URL(owner.url).hash.slice(1)).get('owner') });
  const state = () => messages.findLast(m => m.type === 'state');
  await until(state);
  const call = (m, expected = 'share-result') => {
    const start = messages.length; send(m);
    return until(() => messages.slice(start).find(reply => reply.type === expected || reply.type === 'error'));
  };
  const revoke = async roomId => {
    send({ type: 'revoke', roomId });
    await until(() => !state().rooms.some(room => room.roomId === roomId && room.state !== 'revoked'));
  };
  return { call, state, revoke, send, socket };
}

const share = (args = {}) => ({ type: 'share-fork', threadId: a, ownerName: 'Owner', intranetOnly: false, ...args });
async function service(t, options = {}) {
  const runtimeDir = options.dir ?? await temporary(t);
  const found = { mutations: [], reads: [], probes: [], opened: [], relays: [] };
  const controls = { available: true, verified: true, online: true, ...options };
  const connection = createLoopbackConnection({ provider: CODEX_PROVIDER, instance: { id: 'desktop' },
    capabilities: { ...CODEX_CAPABILITIES, ...(options.legacy && { 'sessions.fork': 'none' }) },
    handlers: {
      listSessions() { return { sessions: [{ id: a, title: 'Source' }], nextCursor: null }; },
      forkStatus(id) { found.probes.push(id); return controls.available ? { status: 'native' } : { status: 'unavailable', reason: 'busy' }; },
      async forkSession(id) {
        found.mutations.push(id);
        if (controls.wait) await controls.wait;
        if (controls.lost) throw Error('unknown outcome');
        return controls.next ?? (found.mutations.length === 1 ? b : c);
      },
      openSession(id) { found.opened.push(id); return { title: id === a ? 'Source' : 'Branch' }; },
      readSession(id) { found.reads.push(id); return { ...view(), ...(!controls.verified && { turns: [] }) }; },
      deliver() { assert.fail('Fork or verification must never prompt the model'); },
    },
  });
  const providers = withHostProviders({}, { providers: () => [connection] });
  const registrationSecret = secret(), lanAddress = '192.168.40.2';
  const relay = await startRelay({ registrationSecret });
  // Keep even the synthetic LAN listener on loopback.
  let listeners = 0;
  const lan = await startRelay({ registrationSecret, lanAddress, createHttpServer(handler) {
    const server = http.createServer(handler);
    if (++listeners === 2) {
      const listen = server.listen;
      server.listen = function(port, _host, done) { return listen.call(this, port, '127.0.0.1', done); };
    }
    return server;
  } });
  const settings = createManagerSettings({ shareLimit: options.limit ?? 10 });
  const owner = await startOwner({ ownerDir: new URL('../owner', import.meta.url).pathname, runtimeDir, registrationSecret, attached: true,
    ...providers, managerSettings: settings, connection: { state: 'local' }, lanConnection: { state: 'local' },
    getNetwork: () => ({ perShare: true, intranetOnly: false, lanAddress, interfaces: [{ address: lanAddress }] }),
    getInviteOrigin: local => local ? lan.inviteOrigin : relay.url,
    ensureRelay: async local => {
      found.relays.push(local);
      if (controls.failure) throw controls.failure;
      if (!controls.online) throw Error('offline');
      return local ? lan.url : relay.url;
    },
  });
  let closing;
  const close = () => closing ??= (async () => {
    await owner.close(); connection.close(); await Promise.all([relay.close(), lan.close()]);
  })();
  t.after(close);
  return { owner, close, settings, found, controls, runtimeDir, first: await manager(t, owner), second: await manager(t, owner) };
}

test('only an authenticated local manager can probe, create, dismiss or change the fork default', async t => {
  const { owner, first, second, found } = await service(t);
  const setting = { type: 'set-fork-default', enabled: true };
  const probe = { type: 'fork-status', threadId: a, requestId: 9 };
  for (const m of [setting, probe, share(), { type: 'discard-fork-check', threadId: a }]) {
    const denied = new WebSocket(owner.baseUrl.replace('http:', 'ws:') + '/owner', { origin: owner.baseUrl });
    await once(denied, 'open'); denied.send(JSON.stringify(m));
    assert.equal((await once(denied, 'close'))[0], 1008);
  }
  assert.equal(first.state().settings.forkByDefault, false);
  assert.deepEqual(found.probes, []);
  assert.equal((await first.call({ ...setting, roomId: 'untrusted' })).type, 'error');
  assert.equal((await first.call({ ...setting, enabled: 1 })).type, 'error');
  assert.equal((await first.call(setting, 'fork-default-result')).enabled, true);
  await until(() => second.state().settings.forkByDefault);
  assert.deepEqual(await first.call(probe, 'fork-status'), { ...probe, status: 'native' });
  for (const invalid of [{ intranetOnly: undefined }, { intranetOnly: false, inviteLifetime: '1h' },
    { threadId: 'bad' }, { threadId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'.toUpperCase() },
    { ownerName: '' }, { resumeOperation: randomUUID() }, { expectedBranch: b },
    { prompt: 'never' }, { method: 'copy' }, { roomId: 'fake' }, { requireApproval: false }]) {
    assert.equal((await first.call(share(invalid))).type, 'error', JSON.stringify(invalid));
  }
  assert.deepEqual(found.mutations, []); assert.deepEqual(found.reads, []); assert.deepEqual(found.relays, []);
  const normal = await first.call(share({ type: 'share' }));
  assert.equal(normal.threadId, a, normal.message);
  assert.deepEqual(found.mutations, []);
});

test('two simultaneous scopes create one fork, count one session and never transfer invitations to a rebuild', async t => {
  const delayFork = Promise.withResolvers();
  const { owner, first, second, settings, found } = await service(t, { wait: delayFork.promise, limit: 1 });
  const one = first.call(share());
  await until(() => found.mutations.length === 1);
  assert.equal((await second.call(share({ type: 'share' }))).code, 'SHARE_LIMIT_REACHED',
    'the native operation reserves a slot before B has an ID');
  const two = second.call(share({ intranetOnly: true, inviteLifetime: '1h' }));
  delayFork.resolve();
  const [publicLink, lanLink] = await Promise.all([one, two]);
  for (const result of [publicLink, lanLink]) {
    assert.equal(result.type, 'share-result', result.message);
    assert.equal(result.threadId, b); assert.equal(result.sourceId, a);
  }
  assert.notEqual(publicLink.roomId, lanLink.roomId);
  const pub = owner.rooms.get(publicLink.roomId), local = owner.rooms.get(lanLink.roomId);
  assert.equal(pub.thread, local.thread);
  assert.notEqual(pub.inviteToken, local.inviteToken); assert.notEqual(pub.admissionScope, local.admissionScope);
  assert.deepEqual(found.mutations, [a]); assert.deepEqual(found.opened, [b]);
  assert.ok(found.reads.every(id => id === b));
  assert.equal((await first.call(share({ type: 'share' }))).code, 'SHARE_LIMIT_REACHED');
  assert.equal((await first.call(share({ threadId: randomUUID() }))).code, 'SHARE_LIMIT_REACHED');
  assert.deepEqual(found.mutations, [a]);
  await settings.setShareLimit(2);
  const direct = await first.call(share({ type: 'share' }));
  assert.equal(direct.threadId, a);
  assert.notEqual(owner.rooms.get(direct.roomId).thread, pub.thread);
  const rebuild = share({ rebuildFrom: b, expectedBranch: b });
  assert.match((await first.call(rebuild)).message, /全部共享/);
  await first.revoke(publicLink.roomId);
  assert.ok(!local.closed && pub.closed);
  assert.match((await first.call(rebuild)).message, /全部共享/);
  await first.revoke(lanLink.roomId);
  const fresh = await first.call(rebuild);
  assert.equal(fresh.threadId, c, fresh.message);
  const next = owner.rooms.get(fresh.roomId);
  assert.ok(pub.closed && local.closed && !owner.rooms.get(direct.roomId).closed);
  assert.notEqual(next.admissionScope, pub.admissionScope);
  assert.notEqual(next.inviteToken, pub.inviteToken);
  assert.deepEqual(first.state().forks, [{ sourceId: a, threadId: c, method: 'native', previous: [b] }]);
  assert.match((await second.call(rebuild)).message, /分支状态已改变/);
  assert.deepEqual(found.mutations, [a, a]);
});

test('verification precedes relay setup, and reconnecting after invitation failure reuses the verified ID without consulting A', async t => {
  const { first, found, controls, runtimeDir } = await service(t, { verified: false });
  assert.match((await first.call(share())).message, /验证/);
  assert.deepEqual(found.relays, []);
  const record = first.state().forks[0];
  assert.equal(record.threadId, undefined);
  assert.equal(record.pending.threadId, b);
  assert.match((await first.call(share({ type: 'share', threadId: b }))).message, /待核对/);
  controls.verified = true; controls.online = false;
  const retry = await first.call(share({ resumeOperation: record.pending.operationId }));
  assert.match(retry.message, /邀请未生成/);
  assert.equal(first.state().forks[0].threadId, b);
  assert.equal((await openForkShares(runtimeDir)).get(a).threadId, b);
  const probes = found.probes.length;
  controls.available = false; controls.online = true;
  const shared = await first.call(share({ expectedBranch: b }));
  assert.equal(shared.threadId, b, shared.message);
  assert.deepEqual(found.mutations, [a]); assert.equal(found.probes.length, probes);
  assert.ok(found.reads.every(id => id === b));
  await first.revoke(shared.roomId);
  controls.available = true; controls.online = false;
  assert.match((await first.call(share({ rebuildFrom: b }))).message, /邀请未生成/);
  assert.equal(first.state().forks[0].threadId, c);
  controls.online = true;
  assert.equal((await first.call(share())).threadId, c);
  assert.deepEqual(found.mutations, [a, a]);
});

test('a fresh owner reuses a verified branch after a failed invitation even with A now unavailable', async t => {
  const before = await service(t, { online: false });
  assert.match((await before.first.call(share())).message, /邀请未生成/);
  assert.deepEqual(before.found.mutations, [a]);
  await before.close();
  const { first, found } = await service(t, { dir: before.runtimeDir, available: false });
  assert.equal(first.state().forks[0].threadId, b);
  assert.equal((await first.call(share({ expectedBranch: b, intranetOnly: true, inviteLifetime: '1h' }))).threadId, b);
  assert.deepEqual(found.relays, [true]);
  assert.deepEqual(found.mutations, []); assert.deepEqual(found.probes, []); assert.deepEqual(found.opened, [b]);
});

test('new, reused and rebuilt forks retain a safe public DNS error and retry the same verified branch', async t => {
  const failure = Object.assign(Error('https://private.invalid/NEVER_EXPORT'), { code: 'PUBLIC_HEALTH_TIMEOUT', reason: 'dns' });
  const { first, found, controls, owner } = await service(t, { failure });
  for (const [request, target] of [[share(), b], [share({ expectedBranch: b }), b], [share({ rebuildFrom: b }), c]]) {
    const reply = await first.call(request);
    assert.equal(reply.type, 'error');
    assert.equal(reply.code, failure.code);
    assert.match(reply.message, /域名解析失败.*邀请未生成.*分支已保留/);
    assert.doesNotMatch(JSON.stringify(reply), /private\.invalid|NEVER_EXPORT/);
    assert.equal(first.state().forks[0].threadId, target);
    assert.equal(owner.rooms.size, 0);
    failure.code = 'PUBLIC_HEALTH_FAILED';
  }
  controls.failure = undefined;
  const retry = await first.call(share({ expectedBranch: c }));
  assert.equal(retry.threadId, c);
  assert.deepEqual(found.mutations, [a, a]);
  assert.ok(found.reads.every(id => id !== a));
});

test('uncertain outcomes require explicit dismissal of the matching operation before another creation', async t => {
  const { first, second, controls, found } = await service(t, { lost: true });
  assert.match((await first.call(share())).message, /待核对/);
  const { operationId } = first.state().forks[0].pending;
  controls.lost = false;
  assert.match((await second.call(share({ resumeOperation: operationId }))).message, /待核对/);
  assert.match((await first.call(share())).message, /待核对/);
  assert.deepEqual(found.mutations, [a]); assert.deepEqual(found.opened, []); assert.deepEqual(found.relays, []);
  const discard = { type: 'discard-fork-check', threadId: a, operationId, confirmed: true };
  for (const invalid of [{ confirmed: false }, { operationId: randomUUID() }, { threadId: b }]) {
    assert.equal((await first.call({ ...discard, ...invalid })).type, 'error');
    assert.equal(first.state().forks[0].pending.operationId, operationId);
  }
  assert.equal((await first.call(discard, 'fork-check-cleared')).type, 'fork-check-cleared');
  assert.deepEqual(first.state().forks, []);
  assert.match((await second.call(share({ resumeOperation: operationId }))).message, /状态已改变/);
  assert.equal((await first.call(share())).threadId, c);
  assert.deepEqual(found.mutations, [a, a]); assert.deepEqual(found.opened, [c]);
});

test('an unverified replacement leaves the old branch shareable and cannot be promoted under an active invitation', async t => {
  const { first, second, found, controls } = await service(t);
  const initial = await first.call(share());
  await first.revoke(initial.roomId);
  controls.verified = false;
  assert.match((await first.call(share({ rebuildFrom: b, expectedBranch: b }))).message, /验证/);
  const record = first.state().forks[0];
  assert.equal(record.threadId, b); assert.equal(record.pending.threadId, c);
  controls.verified = true;
  const old = await second.call(share({ expectedBranch: b }));
  assert.equal(old.threadId, b);
  const resume = share({ resumeOperation: record.pending.operationId, expectedBranch: b });
  assert.match((await first.call(resume)).message, /全部共享/);
  await second.revoke(old.roomId);
  assert.equal((await first.call(resume)).threadId, c);
  assert.deepEqual(found.mutations, [a, a]);
  assert.deepEqual(first.state().forks, [{ sourceId: a, threadId: c, previous: [b], method: 'native' }]);
});

test('legacy host and unsafe branch file disable fork operations while direct sharing remains available', async t => {
  const dir = await temporary(t);
  await fs.writeFile(path.join(dir, 'share-forks.json'), '{', { mode: 0o600 });
  for (const options of [{ legacy: true }, { dir }]) {
    const { first, found } = await service(t, options);
    assert.equal((await first.call(share())).type, 'error');
    assert.deepEqual(found.mutations, []); assert.deepEqual(found.opened, []);
    assert.equal((await first.call(share({ type: 'share' }))).threadId, a);
  }
});
