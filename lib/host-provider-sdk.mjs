import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { PROTOCOL, DESCRIPTOR_FILE, MAX_FRAME_BYTES, HEARTBEAT_MS, CAPABILITIES, protocolError,
  EXTENSIONS, IMPORT_CAPABILITY, importMethods, FORK_CAPABILITY, forkMethods, PROJECT_CAPABILITY, projectMethods, supports } from './host-protocol.mjs';

// Plugin side of the host protocol. A host plugin inside a Desktop creates one
// provider, supplies handlers, and the SDK keeps it connected to the local Co².
// Built-in modules only: plugins ship a copy of this file and host-protocol.mjs.

export function defaultRuntimeDirs({ env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  if (env.CO2_RUNTIME_DIR) return [path.resolve(env.CO2_RUNTIME_DIR)];
  if (platform === 'darwin') return [path.join(home, 'Library/Application Support/Codex Co²/.coop')];
  if (platform === 'win32') return [path.join(env.LOCALAPPDATA ?? path.join(home, 'AppData/Local'), 'Codex Co2', '.coop')];
  return [path.join(env.XDG_STATE_HOME ?? path.join(home, '.local/state'), 'codex-co2', '.coop')];
}

// Reads the hub descriptor only from a private directory and a private file
// owned by this user. On Windows the per-user profile ACL is relied upon.
export async function readHubDescriptor(runtimeDir) {
  const posix = process.platform !== 'win32';
  const dir = await fs.lstat(runtimeDir);
  if (!dir.isDirectory() || dir.isSymbolicLink() || posix && ((dir.mode & 0o077) || dir.uid !== process.getuid())) throw protocolError('unsafe_runtime_directory');
  const handle = await fs.open(path.join(runtimeDir, DESCRIPTOR_FILE), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 4096 || posix && ((info.mode & 0o077) || info.uid !== process.getuid())) throw protocolError('unsafe_descriptor');
    const value = JSON.parse(await handle.readFile('utf8'));
    if (value?.protocol !== PROTOCOL || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535
      || !/^[0-9a-f]{64}$/.test(value.token ?? '') || typeof value.generation !== 'string') throw protocolError('invalid_descriptor');
    return value;
  } finally { await handle.close(); }
}

const rpcError = error => ({ code: -32000, message: String(error?.message ?? 'error').slice(0, 500),
  data: { code: typeof error?.code === 'string' ? error.code : 'provider_error',
    ...(['notSubmitted', 'unknown', 'rejected'].includes(error?.outcome) ? { outcome: error.outcome } : {}) } });

// Keep the projected view stable across frames. Never let a cursor for one
// session resume a read from another or leave abandoned buffers indefinitely.
export function exportPages(handlers, opened, negotiated = () => undefined) {
  const active = new Map();
  function discard(id) {
    clearTimeout(active.get(id)?.timer);
    active.delete(id);
  }
  return {
    discard,
    async read({ sessionId, cursor }) {
      if (!handlers.exportSession || !opened.has(sessionId)) throw protocolError('session_not_open');
      if (cursor === undefined) {
        const view = await handlers.exportSession(sessionId, negotiated());
        if (!opened.has(sessionId)) throw protocolError('session_closed');
        discard(sessionId);
        const bytes = Buffer.from(JSON.stringify(view));
        if (bytes.length > 64 * 1024 * 1024) throw protocolError('export_too_large');
        const timer = setTimeout(() => discard(sessionId), 60000);
        timer.unref?.();
        active.set(sessionId, { bytes, offset: 0, timer });
      }
      const data = active.get(sessionId);
      if (!data || data.cursor !== cursor) throw protocolError('export_expired');
      const chunk = data.bytes.subarray(data.offset, data.offset + 1024 * 1024);
      data.offset += chunk.length;
      data.cursor = data.offset < data.bytes.length ? randomUUID() : null;
      if (!data.cursor) discard(sessionId);
      return { data: chunk.toString('base64'), cursor: data.cursor };
    },
  };
}

export function createHostProvider({ provider, instance, capabilities, handlers, runtimeDirs = defaultRuntimeDirs(),
  retryMs = 1000, maxRetryMs = 30000, onError = () => {} }) {
  for (const capability of CAPABILITIES) if (!capability.extension && !capabilities?.[capability.id]) throw protocolError('missing_capability', capability.id);
  const events = new EventEmitter();
  const opened = new Set();
  let current = null, stopped = false, delay = retryMs, retryTimer = null, sequence = 0;
  const pending = new Map();
  const forkReceipts = new Map();

  const needOpen = sessionId => { if (!opened.has(sessionId)) throw protocolError('session_not_open'); };
  const pages = exportPages(handlers, opened, () => current.announced);
  const methods = {
    'sessions/list': params => handlers.listSessions(params),
    'session/open': async ({ sessionId, focus, loadIfNeeded }) => {
      const result = await handlers.openSession(sessionId, { focus: focus === true, loadIfNeeded: loadIfNeeded === true });
      opened.add(sessionId); return handlers.exportSession ? { ...result, exportPages: true } : result;
    },
    'session/exportPage': pages.read,
    'session/read': ({ sessionId }) => { needOpen(sessionId); return handlers.readSession(sessionId, current.announced); },
    'session/deliver': params => {
      needOpen(params.sessionId);
      return handlers.deliver(params, { confirm: () => request('delivery/confirm', { deliveryId: params.deliveryId }).then(r => r?.allowed === true, () => false) });
    },
    'session/readAttachment': params => { needOpen(params.sessionId); return handlers.readAttachment(params); },
    'session/close': async ({ sessionId }) => { pages.discard(sessionId); opened.delete(sessionId); await handlers.closeSession?.(sessionId); return {}; },
    'session/setAttachments': async ({ sessionId, allowed }) => { needOpen(sessionId); await handlers.setAttachments?.(sessionId, allowed === true); return {}; },
  };

  function send(frame) {
    if (!current?.open) return false;
    const line = JSON.stringify(frame) + '\n';
    if (Buffer.byteLength(line) > MAX_FRAME_BYTES) return false;
    current.req.write(line); return true;
  }
  function request(method, params) {
    const id = `p-${++sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(protocolError('hub_timeout')); }, 10000);
      pending.set(id, { resolve, reject, timer });
      if (!send({ jsonrpc: '2.0', id, method, params })) { clearTimeout(timer); pending.delete(id); reject(protocolError('hub_disconnected')); }
    });
  }
  function handle(frame, connection) {
    if (connection !== current || !connection.open) return;
    if (frame?.type === 'welcome' && frame.protocol === PROTOCOL) { current.ready = true; delay = retryMs; events.emit('connected', frame.connectionId); return; }
    if (frame?.type === 'reject') { onError(protocolError(frame.code ?? 'rejected')); current.close(); return; }
    if (frame?.jsonrpc !== '2.0') return;
    if (frame.id !== undefined && frame.method === undefined) {
      const call = pending.get(frame.id); if (!call) return;
      pending.delete(frame.id); clearTimeout(call.timer);
      frame.error ? call.reject(protocolError(frame.error.data?.code ?? 'hub_error')) : call.resolve(frame.result);
      return;
    }
    const method = Object.hasOwn(methods, frame.method) ? methods[frame.method]
      : Object.hasOwn(connection.extensions, frame.method) ? connection.extensions[frame.method] : null;
    if (frame.id === undefined) return;
    Promise.resolve().then(() => { if (!method) throw protocolError('method_not_found'); return method(frame.params ?? {}); })
      .then(result => current === connection && send({ jsonrpc: '2.0', id: frame.id, result: result ?? {} }),
        error => current === connection && send({ jsonrpc: '2.0', id: frame.id, error: rpcError(error) }));
  }

  async function connect() {
    if (stopped || current) return;
    let descriptor, runtimeDir;
    for (const dir of runtimeDirs) { try { descriptor = await readHubDescriptor(dir); runtimeDir = dir; break; } catch {} }
    if (!descriptor) { schedule(); return; }
    const announced = { ...capabilities };
    for (const id of EXTENSIONS) if (!Array.isArray(descriptor.extensions) || !descriptor.extensions.includes(id)) delete announced[id];
    const req = http.request({ hostname: '127.0.0.1', port: descriptor.port, method: 'POST', path: '/host/connect', headers: {
      Host: `127.0.0.1:${descriptor.port}`, Authorization: `Bearer ${descriptor.token}`, 'X-Co2-Generation': descriptor.generation,
      'Content-Type': 'application/x-ndjson' } });
    const connection = { req, announced, open: true, ready: false, close() {
      if (!this.open) return; this.open = false; clearInterval(this.heartbeat); req.destroy();
      if (current === connection) current = null;
      for (const id of opened) pages.discard(id);
      opened.clear();
      for (const call of pending.values()) { clearTimeout(call.timer); call.reject(protocolError('hub_disconnected')); }
      pending.clear();
      events.emit('disconnected'); schedule();
    } };
    const negotiated = id => current === connection && connection.ready && supports(announced, id);
    connection.extensions = {
      ...projectMethods(handlers, () => negotiated(PROJECT_CAPABILITY)),
      ...forkMethods(handlers, () => negotiated(FORK_CAPABILITY), forkReceipts),
      ...importMethods({
        importStatus: handlers.importStatus,
        importSession: handlers.importSession && (input => handlers.importSession(input, { runtimeDir })),
        revealImported: handlers.revealImported,
      }, () => negotiated(IMPORT_CAPABILITY)),
    };
    current = connection;
    req.on('error', () => connection.close());
    req.on('response', res => {
      if (res.statusCode !== 200) { res.resume(); connection.close(); return; }
      let input = Buffer.alloc(0);
      res.on('data', chunk => {
        input = Buffer.concat([input, chunk]);
        for (let end = input.indexOf(10); end >= 0; end = input.indexOf(10)) {
          const line = input.subarray(0, end); input = input.subarray(end + 1);
          try { handle(JSON.parse(line.toString('utf8')), connection); } catch { connection.close(); return; }
        }
        if (input.length > MAX_FRAME_BYTES) connection.close();
      });
      res.on('end', () => connection.close()); res.on('error', () => connection.close());
    });
    req.flushHeaders();
    send({ type: 'hello', protocol: PROTOCOL, generation: descriptor.generation, provider, instance, capabilities: announced });
    connection.heartbeat = setInterval(() => send({ jsonrpc: '2.0', method: 'ping' }), HEARTBEAT_MS);
    connection.heartbeat.unref?.();
  }
  function schedule() {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(() => { retryTimer = null; connect().catch(onError); }, delay);
    retryTimer.unref?.();
    delay = Math.min(maxRetryMs, delay * 2);
  }

  return Object.assign(events, {
    start() { stopped = false; connect().catch(onError); return events; },
    stop() { stopped = true; clearTimeout(retryTimer); retryTimer = null; current?.close(); },
    get connected() { return Boolean(current?.ready); },
    isOpen: sessionId => opened.has(sessionId),
    notify(method, params = {}) { return send({ jsonrpc: '2.0', method, params }); },
    sessionChanged(sessionId) { if (opened.has(sessionId)) send({ jsonrpc: '2.0', method: 'session/changed', params: { sessionId } }); },
    sessionClosed(sessionId, reason = 'closed', code) { pages.discard(sessionId); if (opened.delete(sessionId)) send({ jsonrpc: '2.0', method: 'session/closed', params: { sessionId, reason, ...(code ? { code } : {}) } }); },
  });
}
