import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { SharingService } from '../lib/sharing-service.mjs';
import { secret } from '../lib/host.mjs';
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
async function fixture(t) {
  const root = await fs.mkdtemp('/tmp/co2-public-');
  let service;
  t.after(async () => {
    try { await service?.close(); }
    finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  const config = path.join(root, 'test.cnf'), key = path.join(root, 'test.key'), cert = path.join(root, 'test.crt');
  await fs.writeFile(config, '[req]\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\n[ext]\nsubjectAltName=IP:127.0.0.1\n');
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
    attachDesktop: async () => ({
      listThreads: async () => [], selectThread: async () => {}, close() {},
      rpcFactory: async () => {
        const rpc = new EventEmitter();
        rpc.close = () => {};
        rpc.request = async (method, params) => {
          calls.push(method);
          assert.ok(['thread/read', 'thread/resume'].includes(method));
          return { thread: { id: params.threadId, name: 'Synthetic public room', status: { type: 'idle' }, turns: [] } };
        };
        return rpc;
      },
    }),
  });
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
  return { service, origin, network, calls, interrupt, routes, send, received };
}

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
