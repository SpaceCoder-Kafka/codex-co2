import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { ensurePrivateDirectory, writePrivateFile } from './platform.mjs';
import { PROTOCOL, DESCRIPTOR_FILE, MAX_FRAME_BYTES, IDLE_TIMEOUT_MS, EXTENSIONS, validateHello, protocolError } from './host-protocol.mjs';
import { RECEIVER_DESCRIPTOR, RECEIVER_PATH, createReceiverBridge } from './host-import-bridge.mjs';
import { e2ee } from './e2ee.mjs';

// Co² side of the host protocol. Host plugins inside each Desktop connect here;
// Co² never connects to a Desktop itself. See docs/host-protocol.md.

const MAX_CONNECTIONS = 64;
const MAX_PENDING = 64;
const HANDSHAKE_MS = 5000;

class ProviderConnection extends EventEmitter {
  constructor(hub, req, res) {
    super();
    Object.assign(this, { hub, req, res, id: randomUUID(), input: Buffer.alloc(0), lastSeen: Date.now(),
      ready: false, closed: false, pending: new Map(), sequence: 0 });
  }
  get key() { return `${this.provider.id}\u0000${this.instance.id}`; }
  write(frame) {
    const bytes = Buffer.from(JSON.stringify(frame) + '\n');
    if (this.closed || bytes.length > MAX_FRAME_BYTES || this.res.writableLength + bytes.length > MAX_FRAME_BYTES * 2) {
      this.close('backpressure'); return false;
    }
    this.res.write(bytes); return true;
  }
  // Calls a provider method. Rejects with the provider's error code and, for
  // deliveries, the outcome it reported (notSubmitted or unknown).
  request(method, params = {}, { timeoutMs = this.hub.requestTimeoutMs } = {}) {
    if (this.closed || !this.ready) return Promise.reject(protocolError('provider_disconnected'));
    if (this.pending.size >= MAX_PENDING) return Promise.reject(protocolError('too_many_requests'));
    const id = `h-${++this.sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(protocolError('provider_timeout'), { outcome: 'unknown' }));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      if (!this.write({ jsonrpc: '2.0', id, method, params })) {
        clearTimeout(timer); this.pending.delete(id);
        reject(Object.assign(protocolError('provider_disconnected'), { outcome: 'notSubmitted' }));
      }
    });
  }
  notify(method, params = {}) { return this.write({ jsonrpc: '2.0', method, params }); }
  receive(frame) {
    this.lastSeen = Date.now();
    if (!this.ready) {
      let hello;
      try { hello = validateHello(frame, this.hub.generation); }
      // Flush the reason before closing, so the provider can report it.
      catch (error) { this.write({ type: 'reject', code: error.code ?? 'invalid_hello' }); this.close(error.code ?? 'invalid_hello', { graceful: true }); return; }
      Object.assign(this, hello);
      this.ready = true;
      clearTimeout(this.handshakeTimer);
      this.hub.admit(this);
      return;
    }
    if (frame?.jsonrpc !== '2.0') { this.close('invalid_frame'); return; }
    if (frame.id !== undefined && frame.method === undefined) {
      const call = this.pending.get(frame.id);
      if (!call) return; // A reply after its timeout.
      this.pending.delete(frame.id); clearTimeout(call.timer);
      if (frame.error) {
        const data = frame.error.data ?? {};
        call.reject(Object.assign(new Error(typeof frame.error.message === 'string' ? frame.error.message.slice(0, 500) : 'provider_error'),
          { code: typeof data.code === 'string' ? data.code.slice(0, 80) : 'provider_error',
            ...(['notSubmitted', 'unknown', 'rejected'].includes(data.outcome) ? { outcome: data.outcome } : {}) }));
      } else call.resolve(frame.result);
      return;
    }
    if (typeof frame.method !== 'string') { this.close('invalid_frame'); return; }
    if (frame.method === 'ping') return;
    if (frame.id === undefined) { this.emit('notification', frame.method, frame.params ?? {}); return; }
    // A request from the provider, such as delivery/confirm.
    const handler = this.hub.requestHandlers.get(frame.method);
    Promise.resolve().then(() => {
      if (!handler) throw protocolError('method_not_found');
      return handler(this, frame.params ?? {});
    }).then(result => this.write({ jsonrpc: '2.0', id: frame.id, result: result ?? {} }),
      error => this.write({ jsonrpc: '2.0', id: frame.id, error: { code: -32000, message: error.message ?? 'error', data: { code: error.code ?? 'error' } } }));
  }
  close(reason = 'closed', { graceful = false } = {}) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.handshakeTimer);
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(Object.assign(protocolError('provider_disconnected'), { outcome: ['session/deliver', 'sessions/import', 'sessions/fork'].includes(call.method) ? 'unknown' : undefined }));
    }
    this.pending.clear();
    if (graceful && !this.res.destroyed) this.res.end(() => this.req.destroy());
    else { this.req.destroy(); this.res.destroy(); }
    this.emit('closed', reason);
  }
}

export function createHostHub({ runtimeDir, requestTimeoutMs = 15000, idleTimeoutMs = IDLE_TIMEOUT_MS } = {}) {
  if (!path.isAbsolute(runtimeDir ?? '')) throw protocolError('invalid_runtime_directory');
  const hub = new EventEmitter();
  const connections = new Map(); // key -> connection
  const sockets = new Set();
  let port, closed = false;
  const descriptorPath = path.join(runtimeDir, DESCRIPTOR_FILE);
  const receiverPath = path.join(runtimeDir, RECEIVER_DESCRIPTOR), receiverToken = randomBytes(32).toString('hex');
  Object.assign(hub, { generation: randomUUID(), token: randomBytes(32).toString('hex'), requestTimeoutMs, requestHandlers: new Map() });
  const receiverKey = e2ee.newKey();
  const receive = createReceiverBridge(() => hub.providers(), { generation: hub.generation, key: receiverKey });
  const published = new Map();
  async function unpublish() {
    // A later manager may have replaced one or both descriptors already.
    for (const [file, bytes] of published) try {
      const stat = await fs.lstat(file);
      if (stat.isFile() && stat.nlink === 1 && stat.size === bytes.length && await fs.readFile(file, 'utf8') === bytes) {
        await fs.unlink(file);
      }
    } catch { /* Already gone or no longer ours. */ }
    published.clear();
  }

  const authorized = (req, token) => {
    const expected = Buffer.from(`Bearer ${token}`), supplied = Buffer.from(String(req.headers.authorization ?? ''));
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  };
  const server = http.createServer((req, res) => {
    const local = ['127.0.0.1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
    if (closed || !local || req.headers.host !== `127.0.0.1:${port}` || req.headers.origin != null || req.method !== 'POST'
      || req.headers['x-co2-generation'] !== hub.generation) { res.writeHead(403).end(); return; }
    if (req.url === RECEIVER_PATH && authorized(req, receiverToken) && req.headers['content-type'] === 'application/octet-stream')
      return void receive(req, res).catch(() => res.destroy());
    if (req.url !== '/host/connect' || !authorized(req, hub.token)
      || req.headers['content-type'] !== 'application/x-ndjson') { res.writeHead(403).end(); return; }
    if (sockets.size >= MAX_CONNECTIONS) { res.writeHead(503).end(); return; }
    const connection = new ProviderConnection(hub, req, res);
    sockets.add(connection);
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
    connection.handshakeTimer = setTimeout(() => connection.close('handshake_timeout'), HANDSHAKE_MS);
    connection.handshakeTimer.unref?.();
    const gone = () => connection.close('disconnected');
    req.on('error', gone); res.on('error', gone); res.on('close', gone); req.on('end', gone);
    connection.once('closed', reason => {
      sockets.delete(connection);
      if (connection.ready && connections.get(connection.key) === connection) {
        connections.delete(connection.key);
        hub.emit('provider-disconnected', connection, reason);
      }
    });
    req.on('data', chunk => {
      if (connection.closed) return;
      connection.input = Buffer.concat([connection.input, chunk]);
      while (!connection.closed) {
        const end = connection.input.indexOf(10);
        if (end < 0) { if (connection.input.length > MAX_FRAME_BYTES) connection.close('frame_too_large'); return; }
        if (end > MAX_FRAME_BYTES) { connection.close('frame_too_large'); return; }
        const line = connection.input.subarray(0, end); connection.input = connection.input.subarray(end + 1);
        let frame;
        try { frame = JSON.parse(line.toString('utf8')); } catch { connection.close('invalid_frame'); return; }
        connection.receive(frame);
      }
    });
  });
  server.requestTimeout = 0;
  server.headersTimeout = 10000;
  server.on('clientError', (_error, socket) => socket.destroy());

  hub.admit = connection => {
    const previous = connections.get(connection.key);
    connections.set(connection.key, connection);
    if (previous && previous !== connection) previous.close('replaced');
    connection.write({ type: 'welcome', protocol: PROTOCOL, connectionId: connection.id });
    hub.emit('provider-connected', connection);
  };
  const idle = setInterval(() => {
    for (const connection of sockets) if (Date.now() - connection.lastSeen > idleTimeoutMs) connection.close('idle_timeout');
  }, Math.min(10000, idleTimeoutMs));
  idle.unref();

  hub.ready = (async () => {
    await ensurePrivateDirectory(runtimeDir);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    port = server.address().port;
    for (const [file, token] of [[receiverPath, receiverToken], [descriptorPath, hub.token]]) {
      const temporary = path.join(runtimeDir, `.host-hub-${randomUUID()}.tmp`);
      const bytes = JSON.stringify({ protocol: PROTOCOL, port, token, generation: hub.generation,
        ...(file === descriptorPath ? { extensions: EXTENSIONS } : { key: receiverKey }) });
      await writePrivateFile(temporary, bytes);
      try {
        if (closed) throw protocolError('hub_closed');
        await fs.rename(temporary, file);
        published.set(file, bytes);
      } catch (error) { await fs.unlink(temporary).catch(() => {}); throw error; }
    }
  })().catch(async error => {
    server.close(); clearInterval(idle);
    await unpublish();
    throw error;
  });

  Object.defineProperty(hub, 'port', { get: () => port });
  Object.assign(hub, {
    descriptorPath,
    providers: () => [...connections.values()],
    handle(method, fn) { hub.requestHandlers.set(method, fn); },
    async close() {
      if (closed) return;
      closed = true; clearInterval(idle);
      await hub.ready.catch(() => {});
      for (const connection of [...sockets]) connection.close('hub_closed');
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); });
      await unpublish();
    },
  });
  return hub;
}
