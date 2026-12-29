// Exercise real HTTPS and sealed WebSockets while binding only to loopback.
// Only the test transport supplies synthetic LAN socket addresses.
import { once } from 'node:events';
import https from 'node:https';
import tls from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { shareRequestHandler, SHARE_PATH } from '../../lib/share-api-https.mjs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { secret, startOwner } from '../../lib/host.mjs';
import { openShareApi } from '../../lib/share-api.mjs';
import { withHostProviders } from '../../lib/host-sources.mjs';
import { startLoopbackLanRelay } from './lan-loopback.mjs';
import { sealedGuest } from './e2ee-peers.mjs';

export const address = '192.168.44.11';
export const browserOrigin = 'https://tools.example.com';

export async function untilApi(check, description = 'synthetic API operation') {
  for (let i = 0; i < 800; i++) {
    const value = check();
    if (value) return value;
    await delay(10);
  }
  throw new Error('Timed out waiting for ' + description);
}

export function testTransport() {
  const transport = { bindings: [], peer: '192.168.44.12', local: address };
  transport.listen = async options => {
    if (transport.occupied) throw new Error('occupied');
    const server = https.createServer(options.tls, shareRequestHandler(options));
    server.prependListener('request', req => Object.defineProperties(req.socket, {
      localAddress: { configurable: true, value: transport.local }, remoteAddress: { configurable: true, value: transport.peer },
    }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const binding = { options, port: server.address().port, closed: false,
      close: () => new Promise(resolve => {
        binding.closed = true;
        server.closeAllConnections();
        server.close(resolve);
      }) };
    transport.bindings.push(binding);
    return binding;
  };
  transport.post = (key, input, { headers = {}, method = 'POST', route = SHARE_PATH, binding = transport.bindings.at(-1) } = {}) =>
    new Promise((resolve, reject) => {
      const req = https.request({ hostname: '127.0.0.1', port: binding.port, method, path: route, agent: false,
        ca: binding.options.tls.cert, checkServerIdentity: (_, cert) => tls.checkServerIdentity(address, cert),
        headers: { Host: address + ':' + binding.options.port, 'Content-Type': 'application/json',
          ...(key && { Authorization: 'Bearer ' + key }), ...headers },
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString();
          try { resolve({ status: res.statusCode, headers: res.headers, data: text ? JSON.parse(text) : null }); }
          catch (error) { reject(error); }
        });
      });
      req.on('error', reject);
      req.end(input === undefined ? undefined : typeof input === 'string' ? input : JSON.stringify(input));
    });
  return transport;
}

export async function guestWithInvite(t, inviteUrl, { proof = secret(), skipTicket, agent } = {}) {
  const target = new URL(inviteUrl), params = new URLSearchParams(target.hash.slice(1));
  const ws = new WebSocket('ws://127.0.0.1:' + target.port + '/guest', {
    origin: target.origin, headers: { Host: target.host, 'User-Agent': 'Mozilla/5.0 Synthetic' }, perMessageDeflate: false });
  const sealed = sealedGuest(ws, { key: params.get('k'), visit: skipTicket ? null : params.get('visit'), proof, agent });
  const messages = [], send = value => ws.send(JSON.stringify(value));
  ws.on('error', () => {});
  ws.on('message', bytes => messages.push(JSON.parse(bytes)));
  t.after(() => ws.terminate());
  await once(ws, 'open');
  send({ type: 'join', roomId: params.get('room'), inviteToken: params.get('invite'), name: 'Synthetic guest', sessionId: secret() });
  const decision = await untilApi(() => messages.find(m => ['admitted', 'denied', 'revoked', 'join-rejected', 'e2ee-failed'].includes(m.type)), 'API admission');
  return { ws, messages, sealed, proof, send, decision: decision.type, snapshot: () => messages.findLast(m => m.payload?.type === 'snapshot')?.payload };
}

export async function apiManager(t, owner) {
  const ws = new WebSocket(owner.baseUrl.replace('http:', 'ws:') + '/owner', { origin: owner.baseUrl });
  const messages = [], send = frame => ws.send(JSON.stringify(frame));
  ws.on('message', bytes => messages.push(JSON.parse(bytes)));
  t.after(() => ws.terminate());
  await once(ws, 'open');
  send({ type: 'auth', token: new URLSearchParams(new URL(owner.url).hash.slice(1)).get('owner') });
  const state = () => messages.findLast(m => m.type === 'state');
  await untilApi(state);
  function call(frame, expected = 'share-result') {
    const offset = messages.length;
    send(frame);
    return untilApi(() => messages.slice(offset).find(m => m.type === expected || m.type === 'error'));
  }
  return { ws, send, state, messages, call,
    api: (action, data) => call({ type: 'share-api', action, data }, 'share-api-result') };
}

// Exercise the built-in provider on its authenticated hub, including the
// independent request listener, one-use identity and real sealed guest socket.
export async function withProviderApi(t, { hub, runtimeDir, cwd, sessionId, agent }, run) {
  const transport = testTransport(), registrationSecret = secret();
  const relay = await startLoopbackLanRelay({ registrationSecret, lanAddress: address });
  let owner, api;
  try {
    api = await openShareApi({ runtimeDir, listen: transport.listen, selectAddress: () => address,
      issue: req => owner.issueApiInvite(req), changed: () => owner.syncApiAccess() });
    owner = await startOwner({ ownerDir: fileURLToPath(new URL('../../owner/', import.meta.url)),
      runtimeDir, registrationSecret, shareApi: api, ...withHostProviders({}, hub), attached: true,
      connection: { state: 'local' }, lanConnection: { state: 'local' }, resolveVisitorHostname: async () => undefined,
      getNetwork: () => ({ perShare: true, intranetOnly: false, lanAddress: address, interfaces: [{ address }] }),
      ensureRelay: async lan => { assert.equal(lan, true); return relay.url; },
      getInviteOrigin: lan => lan ? relay.inviteOrigin : null });
    const { secret: key } = await api.manage('add', { enabled: true, roots: [cwd] });
    const join = async input => {
      const response = await transport.post(key, input);
      assert.equal(response.status, 200, response.data.error?.code);
      const guest = await guestWithInvite(t, response.data.inviteUrl);
      assert.equal(guest.decision, 'admitted');
      const snapshot = await untilApi(guest.snapshot);
      assert.equal(snapshot.host.id, agent);
      assert.equal(owner.rooms.size, 1);
      return guest;
    };
    const guest = await join({ sessionId });
    await run({ guest, room: [...owner.rooms.values()][0], rejoin: () => join({ sessionId, agent }) });
  } finally {
    await api?.close();
    await owner?.close();
    await relay.close();
  }
}
