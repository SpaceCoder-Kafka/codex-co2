import assert from 'node:assert/strict';
import http from 'node:http';
import { startRelay } from '../../lib/relay.mjs';

export function checkLoopbackLan(target, signal) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: target.port, path: '/health', headers: { Host: target.host }, agent: false, signal }, response => {
      let body = '';
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ ok: response.statusCode === 200 && body === '{"ok":true}' }));
      response.on('error', reject);
    }).on('error', reject);
  });
}

export function startLoopbackLanRelay(options) {
  let servers = 0;
  // Real HTTP/WS transports on loopback; only the test fixture supplies
  // synthetic local/peer addresses. This is not cross-device acceptance.
  return startRelay({ ...options, createHttpServer(handler) {
    const server = http.createServer(handler);
    if (servers++ === 1) {
      const listen = server.listen;
      server.listen = function(port, host, callback) { assert.equal(host, options.lanAddress); return listen.call(this, port, '127.0.0.1', callback); };
      for (const event of ['request', 'upgrade']) server.prependListener(event, req => Object.defineProperties(req.socket, {
        localAddress: { configurable: true, value: options.lanAddress }, remoteAddress: { configurable: true, value: '192.168.44.12' },
      }));
    }
    return server;
  } });
}
