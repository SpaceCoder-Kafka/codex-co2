import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import dns from 'node:dns';
import { EventEmitter, on, once } from 'node:events';
import fs from 'node:fs/promises';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import tls from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { SharingService } from '../lib/sharing-service.mjs';
import { createLoopbackConnection } from '../lib/host-loopback.mjs';
import { withHostProviders } from '../lib/host-sources.mjs';
import { CODEX_CAPABILITIES, CODEX_PROVIDER } from '../lib/codex-provider.mjs';
import { secret } from '../lib/host.mjs';
import { e2ee } from '../lib/e2ee.mjs';
import { startRelay } from '../lib/relay.mjs';
import { checkLoopbackLan, startLoopbackLanRelay } from './helpers/lan-loopback.mjs';
import { checkHealth } from '../lib/network.mjs';
import { sealedGuest } from './helpers/e2ee-peers.mjs';

async function until(predicate) {
  for (let i = 0; i < 500; i++) {
    const result = predicate();
    if (result) return result;
    await delay(10);
  }
  throw new Error('Synthetic tunnel timed out');
}

// A disposable TLS terminator forwards only to the real guest listener on
// loopback. Trust the test certificate in this test worker, never in the OS.
async function fixture(t, { lan = false, attachment } = {}) {
  const root = await fs.mkdtemp('/tmp/co2-public-');
  let service;
  t.after(async () => {
    try { await service?.close(); }
    finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  const config = path.join(root, 'test.cnf'), key = path.join(root, 'test.key'), cert = path.join(root, 'test.crt');
  await fs.writeFile(config, '[req]\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\n[ext]\nsubjectAltName=IP:127.0.0.1,DNS:synthetic-tunnel.trycloudflare.com\n');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-config', config, '-keyout', key, '-out', cert], { stdio: 'pipe', timeout: 10000 });
  const trust = tls.getCACertificates();
  tls.setDefaultCACertificates([await fs.readFile(cert, 'utf8')]);
  t.after(() => tls.setDefaultCACertificates(trust));
  const sockets = new Set(), routes = [], calls = [];
  const network = { blocked: false, starts: 0, failures: 0, child: new EventEmitter() };
  const server = tls.createServer({ key: await fs.readFile(key), cert: await fs.readFile(cert) }, socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
    socket.once('data', first => {
      const route = first.toString().split(' ')[1];
      routes.push(route);
      if (route === '/guest' && (network.blocked || network.failures > 0)) {
        if (network.failures) network.failures--;
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const upstream = net.connect(Number(new URL(network.target).port), '127.0.0.1');
      upstream.on('error', () => socket.destroy());
      upstream.once('close', () => socket.destroy());
      socket.once('close', () => upstream.destroy());
      upstream.write(first);
      socket.pipe(upstream).pipe(socket);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `https://127.0.0.1:${server.address().port}`;
  const interrupt = () => { for (const socket of sockets) socket.destroy(); };
  t.after(() => { interrupt(); return new Promise(resolve => server.close(resolve)); });
  service = new SharingService({ mode: 'host', attach: true, lazyPublic: true,
    resourceRoot: fileURLToPath(new URL('../', import.meta.url)), runtimeDir: path.join(root, '.coop'),
    publicHealthTimeoutMs: 6000, healthIntervalMs: 60000 }, {
    startTunnel: async url => {
      network.starts++;
      network.target = url;
      return { url: origin, child: network.child, close: async () => interrupt() };
    },
    lanInterfaces: () => [],
    ...(lan && {
      lanInterfaces: () => network.address ? [{ name: 'synthetic', address: network.address }] : [],
      selectLanAddress: address => {
        if (!network.address || (address && address !== network.address)) throw new Error('Synthetic interface unavailable');
        return network.address;
      },
      publishLanBonjour: async () => null,
      startRelay: options => options.lanAddress ? startLoopbackLanRelay(options) : startRelay(options),
      checkHealth: (url, options) => options.direct ? checkLoopbackLan(new URL(url), options.signal) : checkHealth(url, options),
    }),
    attachDesktop: async () => attachment ?? ({
      listThreads: async () => [], selectThread: async () => {}, close() {},
      rpcFactory: async () => {
        const rpc = new EventEmitter(), turns = [];
        if (network.source) turns.push({ id: 'answer', status: 'completed', items: [
          { id: 'citation', type: 'agentMessage', text: '[source](file:' + network.source + '#L1)' },
        ] });
        network.sessions = (network.sessions ?? 0) + 1;
        if (network.switchable) {
          rpc.canConfigureLocalUploads = () => true;
          rpc.canUploadAttachments = () => network.uploads === true;
          rpc.setLocalUploadPermission = value => { network.uploads = value; };
        }
        rpc.close = () => { network.closes = (network.closes ?? 0) + 1; };
        rpc.request = async (method, params) => {
          calls.push(method);
          if (method === 'turn/start') {
            const item = { id: randomUUID(), type: 'userMessage', content: [{ type: 'text', text: params.input[0].text }] };
            const turn = { id: randomUUID(), status: 'completed', items: [item] };
            turns.push(turn);
            rpc.emit('notification', { method: 'item/started', params: { threadId: params.threadId, turnId: turn.id, item } });
            return { turn: { id: turn.id, clientUserMessageId: item.id } };
          }
          assert.ok(['thread/read', 'thread/resume'].includes(method));
          return { thread: { id: params.threadId, name: 'Synthetic public room', cwd: network.source && path.dirname(network.source), status: { type: 'idle' }, turns: structuredClone(turns) } };
        };
        return rpc;
      },
    }),
  });
  if (lan) network.address = '192.168.44.11';
  await service.start();
  const owner = service.owner;
  const manager = new WebSocket(owner.baseUrl.replace('http:', 'ws:') + '/owner', { origin: owner.baseUrl });
  const received = [];
  manager.on('message', bytes => received.push(JSON.parse(bytes)));
  manager.on('error', () => {});
  t.after(() => manager.terminate());
  await once(manager, 'open');
  const send = message => manager.send(JSON.stringify(message));
  send({ type: 'auth', token: new URLSearchParams(new URL(owner.url).hash.slice(1)).get('owner') });
  await until(() => received.some(m => m.type === 'state'));
  return { service, origin, network, calls, interrupt, routes, manager, send, received };
}

test('a cached DNS miss verifies the same Quick Tunnel over TLS and WSS before reporting online', async t => {
  const { service, network, origin, received, routes } = await fixture(t);
  const host = 'synthetic-tunnel.trycloudflare.com', publicOrigin = 'https://' + host;
  const { startTunnel } = service.dependencies;
  service.dependencies.startTunnel = async (...args) => ({ ...await startTunnel(...args), url: publicOrigin });
  const error = Object.assign(Error('Synthetic cached negative answer'), { code: 'ENOTFOUND' });
  const system = dns.lookup;
  t.mock.method(dns, 'lookup', (name, ...args) => name === host
    ? queueMicrotask(() => args.at(-1)(error)) : system(name, ...args));
  for (const method of ['resolve4', 'resolve6']) t.mock.method(dns.Resolver.prototype, method, (_host, cb) => queueMicrotask(() => cb(error)));
  const queries = [], verifiedNames = [];
  const get = https.get, connect = tls.connect;
  t.mock.method(https, 'get', (url, options, cb) => {
    if (url.hostname === host) return get(url, options, cb);
    assert.equal(url.hostname, 'cloudflare-dns.com');
    assert.equal(url.searchParams.get('name'), host);
    queries.push(url.searchParams.get('type'));
    const record = { name: host, type: queries.at(-1) === 'A' ? 1 : 28 };
    const body = { TC: false, Status: 0, Question: [record], Answer: record.type === 1 ? [{ ...record, data: '104.16.0.1' }] : [] };
    queueMicrotask(() => cb(Object.assign(Readable.from([JSON.stringify(body)]), { statusCode: 200, headers: { 'content-type': 'application/dns-json' } })));
    return new EventEmitter();
  });
  // Exercise the real lookup for both sockets, then route the test connection
  // exclusively to the local fixture, preserving TLS SNI and certificate checks.
  t.mock.method(tls, 'connect', (options, ...args) => {
    assert.equal(options.host, host);
    assert.equal(options.servername, host);
    assert.notEqual(options.rejectUnauthorized, false);
    const lookup = (name, opts, cb) => options.lookup(name, opts, (err, records) => {
      if (err) return cb(err);
      assert.equal(opts.all ? records[0].address : records, '104.16.0.1');
      verifiedNames.push(name);
      if (opts.all) cb(null, [{ address: '127.0.0.1', family: 4 }]);
      else cb(null, '127.0.0.1', 4);
    });
    return connect({ ...options, port: Number(new URL(origin).port), lookup }, ...args);
  });
  assert.equal(await service.publicEndpoint.relayForShare(), publicOrigin);
  assert.deepEqual(queries, ['A', 'AAAA']);
  assert.deepEqual(verifiedNames, [host, host]);
  assert.deepEqual(routes, ['/health', '/guest']);
  assert.equal(network.starts, 1);
  assert.equal(service.publicEndpoint.connection.state, 'online');
  assert.ok(received.some(m => m.connections?.public.stage === 'dns-check'));
  assert.equal((await checkHealth(publicOrigin, { quickTunnel: true, guestProbeId: 'wrong-tunnel' })).ok, false);
});

test('a fresh DNS retry keeps one verified fork, checks HTTPS and WSS, and never replaces the published address', { timeout: 25000 }, async t => {
  const source = randomUUID(), branch = randomUUID(), forks = [], opened = [];
  const peer = createLoopbackConnection({ provider: CODEX_PROVIDER, instance: { id: 'desktop' }, capabilities: CODEX_CAPABILITIES,
    handlers: {
      forkStatus: () => ({ status: 'native' }),
      forkSession(id) { forks.push(id); return branch; },
      openSession(id) { opened.push(id); return { title: 'Synthetic fork' }; },
      readSession(id) {
        assert.equal(id, branch);
        return { status: 'idle', title: 'Synthetic fork', turns: [{ id: 'turn', status: 'completed', items: [
          { id: 'answer', type: 'message', role: 'assistant', text: 'Synthetic answer' },
        ] }] };
      },
      deliver() { assert.fail('Preparing a public link must never prompt the model'); },
    } });
  const attachment = withHostProviders({ close: () => peer.close() }, { providers: () => [peer] });
  const { service, origin, received, send, routes, manager } = await fixture(t, { attachment });
  const first = 'https://unpublished.invalid', { startTunnel, checkHealth } = service.dependencies;
  let starts = 0, misses = 0, closed = 0, publishedDnsFailure = false;
  service.dependencies.startTunnel = async (...args) => {
    if (++starts === 1) return { url: first, close: async () => { closed++; } };
    assert.equal(closed, 1);
    assert.equal(service.owner.rooms.size, 0);
    return startTunnel(...args);
  };
  service.dependencies.checkHealth = (url, options) => {
    if (url === first) {
      misses++;
      assert.deepEqual(forks, [source]); assert.deepEqual(opened, [branch]);
      return { ok: false, reason: 'ENOTFOUND' };
    }
    assert.equal(url, origin);
    return publishedDnsFailure ? { ok: false, reason: 'EAI_AGAIN' } : checkHealth(url, options);
  };
  const result = async request => {
    const replies = on(manager, 'message', { close: ['close'] });
    send(request);
    for await (const [bytes] of replies) {
      const reply = JSON.parse(bytes);
      if (reply.type === 'share-result' || reply.type === 'error') return reply;
    }
    assert.fail('Owner disconnected during public setup');
  };
  const reply = await result({ type: 'share-fork', threadId: source, ownerName: 'Owner', intranetOnly: false });
  assert.equal(reply.type, 'share-result', reply.message);
  assert.equal(reply.sourceId, source); assert.equal(reply.threadId, branch);
  assert.deepEqual(forks, [source]); assert.deepEqual(opened, [branch]);
  assert.equal(starts, 2); assert.equal(misses, 4);
  assert.deepEqual(routes, ['/health', '/guest']);
  assert.ok(received.some(m => m.connections?.public.stage === 'dns-retry'));
  assert.ok(received.some(m => m.connections?.public.dnsRetry === true));
  assert.ok(received.every(m => !JSON.stringify(m).includes(first)));
  assert.equal(service.owner.rooms.size, 1);
  const room = service.owner.rooms.get(reply.roomId), link = room.view().inviteUrl;
  assert.equal(new URL(link).origin, origin);
  publishedDnsFailure = true;
  for (let i = 0; i < 5; i++) await service.checkConnection(false);
  assert.equal(service.publicEndpoint.connection.state, 'unavailable');
  assert.equal(starts, 2); assert.equal(room.view().inviteUrl, link);
  publishedDnsFailure = false;
  await service.checkConnection(false);
  assert.equal(service.publicEndpoint.connection.state, 'online');
  assert.equal(room.view().inviteUrl, link);
  assert.equal(starts, 2);
});

test('public shares keep registration local and recover the same sealed room after a tunnel disruption', { timeout: 30000 }, async t => {
  const { service, origin, network, interrupt, routes, calls, send, received } = await fixture(t);
  network.failures = 1; // /health succeeds but the first WebSocket upgrade fails.
  send({ type: 'share', threadId: 'synthetic', localRegistrationUrl: 'http://127.0.0.1:1' });
  const result = await until(() => received.find(m => ['share-result', 'error'].includes(m.type)));
  assert.equal(result.type, 'share-result', result.message);
  assert.equal(routes.filter(route => route === '/guest').length, 2);
  const room = service.owner.rooms.get(result.roomId), relay = service.relay;
  const link = room.view().inviteUrl, host = room.ws;
  assert.equal(room.relayUrl, relay.registrationUrl);
  assert.equal(network.target, relay.url);
  assert.notEqual(relay.url, relay.registrationUrl);
  assert.equal(new URL(link).origin, origin);
  assert.equal(routes.includes('/host'), false);
  assert.ok(received.every(m => !JSON.stringify(m).includes(relay.registrationUrl)));
  assert.equal((await checkHealth(origin, { guestProbeId: 'different-instance' })).ok, false);
  const sessionId = secret();
  const join = async () => {
    const ws = new WebSocket(origin.replace('https:', 'wss:') + '/guest', { origin });
    const messages = [];
    sealedGuest(ws, { key: room.e2eeKey });
    ws.on('error', () => {});
    ws.on('message', bytes => messages.push(JSON.parse(bytes)));
    await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'join', roomId: room.roomId, inviteToken: room.inviteToken, sessionId, name: 'Synthetic guest' }));
    return messages;
  };
  const guest = await join();
  const guestId = await until(() => [...room.guests.keys()][0]);
  send({ type: 'admit', roomId: room.roomId, guestId });
  await until(() => guest.some(m => m.payload?.type === 'snapshot'));
  const before = calls.length;
  network.blocked = true;
  interrupt();
  await until(() => !room.guests.size);
  for (let i = 0; i < 3; i++) await service.checkConnection();
  assert.equal(service.connection.state, 'unavailable');
  send({ type: 'share', threadId: 'second' });
  const failure = await until(() => received.find(m => m.type === 'error' && m.operation === 'share'));
  assert.match(failure.message, /WebSocket/);
  assert.equal(service.owner.rooms.size, 1);
  assert.equal(room.state, 'online');
  assert.equal(room.ws, host);
  assert.equal(room.view().inviteUrl, link);
  network.blocked = false;
  await service.checkConnection();
  assert.equal(service.connection.state, 'online');
  const returned = await join();
  await until(() => returned.some(m => m.payload?.type === 'visitor-recovery' && m.payload.resumed));
  await until(() => returned.some(m => m.payload?.type === 'snapshot'));
  assert.equal(calls.length, before);
  const guestChecks = routes.filter(route => route === '/guest').length;
  network.failures = 1;
  send({ type: 'share', threadId: 'second' });
  await until(() => received.some(m => m.type === 'share-result' && m.threadId === 'second'));
  assert.equal(routes.filter(route => route === '/guest').length, guestChecks + 2);
  assert.equal(service.owner.rooms.size, 2);
  assert.equal(room.guests.size, 1);
  assert.equal(room.ws, host);
  assert.ok(received.some(m => m.connection?.stage === 'recheck'));
  assert.equal(network.starts, 1);
  assert.equal(room.view().inviteUrl, link);
  assert.ok(routes.every(route => route === '/health' || route === '/guest'));
  const oldId = relay.guestProbeId;
  network.child.emit('exit', 23, null);
  assert.equal(service.connection.state, 'stopped');
  assert.equal(relay.guestProbeId, undefined);
  assert.equal(room.closed, true);
  assert.equal((await checkHealth(origin, { guestProbeId: oldId })).ok, false);
  assert.equal(network.starts, 1);
});

async function mixedFixture(t) {
  const fixtureData = await fixture(t, { lan: true });
  const { service, network, manager, send, received } = fixtureData;
  const state = () => received.findLast(m => m.type === 'state');
  const action = async (request, result) => {
    // Startup includes durable LAN checkpoint writes and a TLS health check.
    // Listen for the actual outcome under the test's deadline.
    const responses = on(manager, 'message', { close: ['close'] });
    send(request);
    for await (const [bytes] of responses) {
      const response = JSON.parse(bytes);
      if (response.type === 'state') continue;
      assert.equal(response.type, result, response.message);
      return response;
    }
    assert.fail('Manager disconnected during ' + request.type);
  };
  const share = async (threadId, intranetOnly, type = 'share') => {
    const result = await action({ type, threadId, intranetOnly,
      ...(intranetOnly && { inviteLifetime: '7d', lanAddress: network.address }) }, 'share-result');
    return service.owner.rooms.get(result.roomId);
  };
  const peer = async (room, via, path = '/guest', sessionId = secret(), recoveryMessage = { type: 'status' }) => {
    const origin = via.inviteOrigin, url = new URL(path, origin);
    url.protocol = via.intranetOnly ? 'ws:' : 'wss:';
    if (via.intranetOnly) url.hostname = '127.0.0.1';
    const ws = new WebSocket(url, { origin, headers: { Host: new URL(origin).host } });
    if (path === '/guest') sealedGuest(ws, { key: room.e2eeKey });
    const messages = [];
    ws.on('message', bytes => messages.push(JSON.parse(bytes)));
    ws.on('error', () => {});
    t.after(() => ws.terminate());
    await once(ws, 'open');
    ws.send(JSON.stringify({ roomId: room.roomId, inviteToken: room.inviteToken,
      ...(path === '/guest' ? { type: 'join', name: via.intranetOnly ? 'LAN guest' : 'Public guest', sessionId } : recoveryMessage) }));
    return { ws, messages };
  };
  const admit = async room => {
    const guest = await peer(room, room);
    const guestId = await until(() => [...room.guests.keys()][0]);
    send({ type: 'admit', roomId: room.roomId, guestId });
    await until(() => guest.messages.some(m => m.payload?.type === 'snapshot'));
    return guest.ws;
  };
  return { ...fixtureData, state, action, share, peer, admit };
}

test('public and LAN shares coexist, reject each other’s invitations and survive independent repairs', { timeout: 30000 }, async t => {
  const { service, network, state, action, share, peer, admit } = await mixedFixture(t);
  const a = await share('public-a', false), original = a.view().inviteUrl;
  const firstGuest = await admit(a);
  await service.setBackgroundEnabled(true);
  const b = await share('lan-b', true), privateLink = b.view().inviteUrl;
  const secondGuest = await admit(b);
  const c = await share('public-c', false);
  await action({ type: 'share', threadId: b.threadId }, 'error');
  assert.equal(state().rooms.filter(room => room.threadId === b.threadId).length, 1, 'an old manager cannot add public access implicitly');
  assert.equal(network.starts, 1);
  assert.equal(a.inviteOrigin, c.inviteOrigin);
  assert.notEqual(a.relayUrl, b.relayUrl);
  assert.equal(a.recovery, service.publicEndpoint.recovery);
  assert.equal(b.recovery, service.lan.recovery);
  assert.equal(state().connections.public.state, 'online');
  assert.equal(state().connections.lan.state, 'local');
  assert.equal(state().network.intranetOnly, false);
  assert.deepEqual(state().rooms.map(r => r.inviteUrl).sort(), [original, privateLink, c.view().inviteUrl].sort());
  assert.equal(firstGuest.readyState, WebSocket.OPEN);
  assert.equal(secondGuest.readyState, WebSocket.OPEN);
  const checkpoint = JSON.parse(await fs.readFile(path.join(service.p.runtimeDir, 'lan-invite-recovery.json'), 'utf8'));
  assert.deepEqual(checkpoint.rooms.map(r => r.threadId), ['lan-b']);
  for (const [room, wrong] of [[a, b], [b, a]]) {
    const denied = await peer(room, wrong);
    await until(() => denied.messages.some(m => m.type === 'join-rejected'));
    assert.equal(denied.messages.some(m => m.type === 'pending' || m.payload), false);
    const status = await peer(room, wrong, '/recovery');
    await until(() => status.messages.some(m => m.type === 'recovery-status' && m.status === 'unavailable'));
    assert.equal(room.guests.size, 1);
  }
  await action({ type: 'share', threadId: 'lan-b', intranetOnly: true }, 'error');
  assert.equal(b.view().inviteUrl, privateLink);
  await action({ type: 'rebuild-relay', intranetOnly: false }, 'connection-result');
  assert.ok(a.closed && c.closed);
  assert.equal(b.state, 'online');
  assert.equal(secondGuest.readyState, WebSocket.OPEN);
  assert.equal(state().rooms.find(r => r.roomId === b.roomId).inviteUrl, privateLink);
  const replacement = await share('public-a', false, 'reshare');
  const guest = await admit(replacement), replacementLink = replacement.view().inviteUrl;
  network.address = '192.168.44.22';
  await action({ type: 'set-network-mode', intranetOnly: true, lanAddress: network.address }, 'network-result');
  const moved = [...service.owner.rooms.values()].find(room => !room.closed && room.threadId === b.threadId);
  assert.equal(new URL(moved.inviteOrigin).hostname, network.address);
  assert.equal(moved.inviteExpiresAt, b.inviteExpiresAt);
  assert.equal(state().network.intranetOnly, false, 'address repair must not change the next invitation');
  assert.equal(replacement.view().inviteUrl, replacementLink);
  assert.equal(guest.readyState, WebSocket.OPEN);
  await action({ type: 'rebuild-relay', intranetOnly: true }, 'connection-result');
  assert.ok(moved.closed);
  assert.equal(replacement.state, 'online');
  assert.equal(guest.readyState, WebSocket.OPEN);
  await action({ type: 'reshare', threadId: b.threadId, intranetOnly: false }, 'error');
  assert.equal(state().network.intranetOnly, false);
  const result = await action({ type: 'reshare', threadId: b.threadId, inviteLifetime: '1d' }, 'share-result');
  const restored = service.owner.rooms.get(result.roomId);
  assert.equal(restored.intranetOnly, true);
  assert.equal(state().network.intranetOnly, true);
  network.child.emit('exit', 23, null);
  await until(() => state().connections.public.state === 'stopped');
  assert.equal(restored.state, 'online');
  assert.equal(state().rooms.find(r => r.roomId === restored.roomId).inviteUrl, restored.view().inviteUrl);
  assert.ok(replacement.closed);
  assert.equal(network.starts, 2);
});

test('add a public invitation to a live LAN conversation without replacing the link, guest, approval or host session', { timeout: 30000 }, async t => {
  const { service, network, state, action, share, peer, send, calls } = await mixedFixture(t);
  const threadId = 'both';
  const project = await fs.realpath(await fs.mkdtemp('/tmp/co2-mixed-project-'));
  t.after(() => fs.rm(project, { recursive: true, force: true }));
  network.source = path.join(project, 'demo.mjs');
  await fs.writeFile(network.source, 'synthetic LAN source');
  await action({ type: 'set-share-limit', shareLimit: 1 }, 'settings-result');
  await service.setBackgroundEnabled(true);
  const lan = await share(threadId, true), link = lan.view().inviteUrl, expires = lan.inviteExpiresAt;
  const identity = secret();
  const join = async room => {
    const guest = await peer(room, room, '/guest', identity);
    const visitor = await until(() => [...room.guests.values()][0]);
    assert.equal(visitor.status, 'pending', 'same visitor secret does not grant entry through a different invitation');
    send({ type: 'admit', roomId: room.roomId, guestId: visitor.id });
    await until(() => guest.messages.some(m => m.payload?.type === 'snapshot'));
    return guest;
  };
  const inside = await join(lan);
  const shared = await share(threadId, false);
  assert.equal(shared.thread, lan.thread);
  assert.equal(network.sessions, 1);
  assert.equal(service.status.rooms, 1);
  assert.equal((await action({ type: 'share', threadId: 'over-limit', intranetOnly: false }, 'error')).code, 'SHARE_LIMIT_REACHED');
  assert.equal(lan.view().inviteUrl, link);
  assert.equal(lan.inviteExpiresAt, expires);
  assert.equal(inside.ws.readyState, WebSocket.OPEN);
  for (const key of ['roomId', 'e2eeKey', 'inviteToken', 'admissionScope']) assert.notEqual(shared[key], lan[key]);
  const outside = await join(shared);
  const source = visitor => visitor.messages.findLast(m => m.payload?.type === 'snapshot')?.payload.items[0].previews?.[0];
  assert.equal(source(inside).id, undefined);
  assert.equal(source(outside).id, undefined);
  await action({ type: 'set-source-access', roomId: lan.roomId, enabled: true, path: network.source }, 'error');
  assert.equal(lan.view().sourceEnabled, false);
  send({ type: 'set-source-access', roomId: lan.roomId, enabled: true });
  const fileId = await until(() => source(inside).id);
  assert.equal(shared.view().sourceEnabled, false);
  assert.equal(source(outside).id, undefined);
  for (const visitor of [inside, outside]) visitor.ws.send(JSON.stringify({ type: 'file-request', fileId }));
  const chunk = await until(() => inside.messages.find(m => m.payload?.type === 'file-chunk'));
  assert.equal(Buffer.from(chunk.payload.data, 'base64').toString(), 'synthetic LAN source');
  await until(() => outside.messages.find(m => m.payload?.type === 'file-unavailable'));
  assert.ok(!outside.messages.some(m => m.payload?.type === 'file-chunk'));
  assert.equal(state().history.filter(entry => entry.threadId === threadId).length, 2);
  await action({ type: 'reshare', threadId }, 'error');
  for (const room of [lan, shared]) {
    assert.equal(service.permissions.grants(room.admissionScope).length, 1);
    await action({ type: 'share', threadId, intranetOnly: room.intranetOnly }, 'error');
    await action({ type: 'reshare', threadId, intranetOnly: room.intranetOnly }, 'error');
  }
  const post = (guest, text) => guest.ws.send(JSON.stringify({ type: 'proposal', text, requestId: randomUUID() }));
  const seen = (guest, text) => guest.messages.findLast(m => m.payload?.type === 'snapshot'
    && m.payload.items.some(item => item.text === text))?.payload.items.find(item => item.text === text);
  post(inside, 'from the LAN');
  assert.equal((await until(() => seen(outside, 'from the LAN'))).author.name, 'LAN guest');
  post(outside, 'from the public entrance');
  assert.equal((await until(() => seen(inside, 'from the public entrance'))).author.name, 'Public guest');
  send({ type: 'revoke', roomId: shared.roomId });
  await until(() => shared.closed);
  assert.equal(lan.thread.session.closed, false);
  assert.equal(lan.view().inviteUrl, link);
  assert.equal(service.permissions.grants(lan.admissionScope).length, 1);
  assert.equal(service.permissions.grants(shared.admissionScope).length, 0);
  post(inside, 'still sharing');
  await until(() => seen(inside, 'still sharing'));
  const checkpoint = JSON.parse(await fs.readFile(path.join(service.p.runtimeDir, 'lan-invite-recovery.json'), 'utf8'));
  assert.equal(checkpoint.rooms.find(r => r.roomId === lan.roomId).members.length, 1);
  const next = await share(threadId, false, 'reshare'), outsideAgain = await join(next);
  const publicLink = next.view().inviteUrl;
  send({ type: 'revoke', roomId: lan.roomId });
  await until(() => lan.closed);
  assert.equal(next.view().inviteUrl, publicLink);
  assert.equal(next.thread.listenerCount('snapshot'), 1);
  post(outsideAgain, 'still public');
  await until(() => seen(outsideAgain, 'still public'));
  assert.equal(calls.filter(method => method === 'turn/start').length, 4);
  send({ type: 'revoke', roomId: next.roomId });
  await until(() => next.closed && network.closes);
  assert.equal(network.closes, 1);
  assert.equal(service.status.rooms, 0);
});

test('simultaneous managers open the same session once and the two upload policies stay independent', { timeout: 30000 }, async t => {
  const { service, network, send, received } = await mixedFixture(t);
  network.switchable = true;
  const second = new WebSocket(service.owner.baseUrl.replace('http:', 'ws:') + '/owner', { origin: service.owner.baseUrl });
  const replies = [];
  t.after(() => second.terminate());
  second.on('message', bytes => replies.push(JSON.parse(bytes)));
  await once(second, 'open');
  second.send(JSON.stringify({ type: 'auth', token: new URLSearchParams(new URL(service.owner.url).hash.slice(1)).get('owner') }));
  await until(() => replies.some(m => m.type === 'state'));
  const threadId = 'simultaneous';
  send({ type: 'share', threadId, intranetOnly: false });
  second.send(JSON.stringify({ type: 'share', threadId, intranetOnly: true, lanAddress: network.address, inviteLifetime: '1h' }));
  const answer = async messages => {
    const r = await until(() => messages.find(m => m.type === 'share-result' || m.type === 'error'));
    assert.equal(r.type, 'share-result', r.message);
    return service.owner.rooms.get(r.roomId);
  };
  const pub = await answer(received), lan = await answer(replies);
  assert.equal(network.sessions, 1);
  assert.equal(pub.thread, lan.thread);
  assert.equal(pub.thread.listenerCount('snapshot'), 2);
  assert.ok(lan.uploadsEnabled && pub.uploadsEnabled);
  pub.setDesktopUploads(false);
  assert.equal(pub.uploadsEnabled, false);
  assert.equal(lan.uploadsEnabled, true);
  lan.setDesktopUploads(false);
  await until(() => network.uploads === false);
  assert.ok(!lan.uploadsEnabled && !pub.uploadsEnabled);
  pub.setDesktopUploads(true);
  await until(() => network.uploads === true);
  assert.ok(!lan.uploadsEnabled && pub.uploadsEnabled);
  pub.close({ reason: 'expired' });
  await until(() => network.uploads === false);
  assert.equal(lan.state, 'online');
  assert.equal(lan.uploadsEnabled, false);
  assert.equal(lan.thread.listenerCount('snapshot'), 1);
  lan.setDesktopUploads(true);
  await until(() => network.uploads === true);
});

test('recovery decisions cannot cross entrances even with identical visitor-generated request IDs', { timeout: 30000 }, async t => {
  const { service, state, action, share, peer } = await mixedFixture(t);
  const threadId = 'recover-both', requestId = randomUUID();
  const pub = await share(threadId, false), lan = await share(threadId, true);
  const request = async room => {
    room.close({ reason: 'interrupted' });
    const input = { type: 'request', requestId, receiptToken: secret(), visitorToken: secret(),
      name: 'Synthetic guest', sealKey: e2ee.recoveryKeyPair().pub };
    const client = await peer(room, room, '/recovery', undefined, input);
    await until(() => client.messages.some(m => m.type === 'recovery-request' && m.status === 'pending'));
    return () => room.recovery.watch(input, room.inviteOrigin);
  };
  const outside = await request(pub), inside = await request(lan);
  await until(() => state().recoveryRequests.length === 2);
  assert.deepEqual(state().recoveryRequests.map(r => r.intranetOnly).sort(), [false, true]);
  await action({ type: 'approve-recovery', requestId }, 'error');
  assert.equal(outside().status, 'pending');
  assert.equal(inside().status, 'pending');
  const result = await action({ type: 'approve-recovery', requestId, intranetOnly: true }, 'recovery-result');
  assert.equal(result.intranetOnly, true);
  assert.equal(outside().status, 'pending');
  assert.equal(inside().status, 'approved');
  assert.equal(new URL(inside().inviteUrl).origin, lan.inviteOrigin);
  await action({ type: 'approve-recovery', requestId, intranetOnly: false }, 'recovery-result');
  assert.equal(new URL(outside().inviteUrl).origin, pub.inviteOrigin);
  assert.equal(inside().status, 'approved');
  const live = [...service.owner.rooms.values()].filter(room => !room.closed);
  assert.equal(live.length, 2);
  assert.equal(live[0].thread, live[1].thread);
  assert.equal(state().network.intranetOnly, true, 'approving recovery does not set the next invitation type');
});

test('a failed public invitation leaves the live LAN guest, previous choice and recovery record alone', { timeout: 30000 }, async t => {
  const { service, state, action, share, admit } = await mixedFixture(t);
  const lan = await share('failed-second', true), link = lan.view().inviteUrl;
  const inside = await admit(lan);
  service.dependencies.startTunnel = async () => { throw new Error('Synthetic failure'); };
  await action({ type: 'share', threadId: lan.threadId, intranetOnly: false }, 'error');
  assert.equal(state().network.intranetOnly, true);
  assert.equal(state().connections.lan.state, 'local');
  assert.equal(state().connections.public.state, 'unavailable');
  assert.equal(state().rooms.find(r => r.roomId === lan.roomId).inviteUrl, link);
  assert.equal(inside.readyState, WebSocket.OPEN);
  assert.equal(lan.recovery.status({ roomId: lan.roomId, inviteToken: lan.inviteToken }, lan.inviteOrigin).status, 'active');
  assert.equal(service.permissions.grants(lan.admissionScope).length, 1);
});
