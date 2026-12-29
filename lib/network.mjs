import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { WebSocket } from 'ws';
import { quickTunnelGuestLookup, quickTunnelLookup } from './quick-tunnel-dns.mjs';

// Newly issued tunnel names can remain NXDOMAIN in the OS negative cache.
// Retry through Node's resolver using the SAME configured DNS servers. TLS still
// verifies the original hostname; no global DNS or certificate settings change.
export function lookupFresh(hostname, options, callback) {
  dns.lookup(hostname, options, (error, address, family) => {
    if (!error || !['ENOTFOUND', 'EAI_AGAIN'].includes(error.code)) return callback(error, address, family);
    const wanted = typeof options === 'number' ? options : options?.family;
    // Preserve the caller's address family. For dual-stack connections give
    // Node both sets of candidates without waiting on a stalled second family.
    const families = wanted === 6 || wanted === 4 ? [wanted] : [4, 6];
    const resolver = new dns.Resolver({ timeout: 1000, tries: 2 });
    const candidates = [];
    let pending = families.length, timer, done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (pending) resolver.cancel();
      if (!candidates.length) return callback(error);
      if (options?.all) callback(null, candidates);
      else callback(null, candidates[0].address, candidates[0].family);
    };
    for (const family of families) resolver[family === 6 ? 'resolve6' : 'resolve4'](hostname, (failure, addresses) => {
      if (done) return;
      if (!failure) for (const address of addresses) candidates.push({ address, family });
      if (!--pending) finish();
      else if (candidates.length) timer = setTimeout(finish, 50);
    });
  });
}

// Test the same Origin and WSS path as a guest, without sending a room ID,
// registration secret, invitation or any encrypted session material.
function checkGuestRoute(origin, expectedId, signal, lookup) {
  return new Promise(resolve => {
    const url = new URL('/guest', origin);
    url.protocol = 'wss:';
    const socket = new WebSocket(url, { origin, lookup, perMessageDeflate: false,
      maxPayload: 1024, handshakeTimeout: 5000, closeTimeout: 1000 });
    const abort = () => finish({ ok: false, reason: 'ABORT_ERR' });
    const timer = setTimeout(() => finish({ ok: false, reason: 'websocket' }), 5000);
    let done = false;
    function finish(result) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (result.ok) socket.close(1000);
      else socket.terminate();
      resolve(result);
    }
    socket.once('open', () => socket.send('{"type":"probe"}'));
    socket.once('message', (bytes, binary) => {
      let reply;
      try { if (!binary) reply = JSON.parse(bytes); } catch {}
      finish(reply?.type === 'probe' && reply.id === expectedId ? { ok: true } : { ok: false, reason: 'websocket' });
    });
    socket.on('error', () => finish({ ok: false, reason: 'websocket' }));
    socket.once('close', () => finish({ ok: false, reason: 'websocket' }));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

export async function checkHealth(origin, { signal, direct = false, expectedAddress, guestProbeId, quickTunnel, onDnsFallback } = {}) {
  if (guestProbeId && (direct || new URL(origin).protocol !== 'https:')) return { ok: false, reason: 'websocket' };
  const probe = quickTunnel && guestProbeId && !expectedAddress ? new AbortController() : null;
  const lookup = probe ? quickTunnelLookup(origin, lookupFresh,
    signal ? AbortSignal.any([signal, probe.signal]) : probe.signal, onDnsFallback) : lookupFresh;
  try {
    let peer;
    const result = await checkHttp(origin, { signal, direct, expectedAddress, lookup,
      onPeer: probe ? address => { peer = address; } : undefined });
    if (!result.ok || !guestProbeId) return result;
    if (signal?.aborted) return { ok: false, reason: 'ABORT_ERR' };
    return await checkGuestRoute(origin, guestProbeId, signal, probe ? quickTunnelGuestLookup(origin, peer, lookup) : lookup);
  } finally { probe?.abort(); }
}

function checkHttp(origin, { signal, direct, expectedAddress, lookup, onPeer }) {
  return new Promise(resolve => {
    const url = new URL('/health', origin);
    const transport = url.protocol === 'https:' ? https : http;
    let done = false;
    const finish = result => { if (done) return; done = true; clearTimeout(timer); resolve(result); };
    // Direct LAN requests use the OS resolver, including interface-scoped Bonjour.
    const options = { maxHeaderSize: 65536, signal, ...(direct ? { agent: false } : { lookup }) };
    const request = transport.get(url, options, response => {
      if (expectedAddress && response.socket.remoteAddress !== expectedAddress) {
        finish({ ok: false, reason: 'Unexpected listener address' });
        response.destroy();
        return;
      }
      const reason = `HTTP ${response.statusCode}`;
      // A gateway may send a large or stalled error page. The status alone
      // already rules out readiness, so don't turn it into a socket timeout.
      const invalidResponse = () => { finish({ ok: false, reason }); response.destroy(); };
      if (response.statusCode !== 200) return invalidResponse();
      onPeer?.(response.socket.remoteAddress);
      let body = '';
      response.on('data', data => { body += data; if (body.length > 4096) invalidResponse(); });
      response.on('end', () => finish({ ok: body.trim() === '{"ok":true}', reason }));
      response.on('error', error => finish({ ok: false, reason: error.code ?? 'response-error' }));
    });
    const timer = setTimeout(() => request.destroy(new Error('Health timeout')), 5000);
    request.on('error', error => finish({ ok: false, reason: error.code ?? error.message }));
  });
}
