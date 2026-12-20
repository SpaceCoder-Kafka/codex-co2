import http from 'node:http';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { e2ee } from './e2ee.mjs';
import { assertPrivateFile, assertProtectedPath } from './platform.mjs';
import { IMPORT_CAPABILITY, PROTOCOL, MAX_FRAME_BYTES, UUID, supports, protocolError,
  validateSessionImport, validateImportedSession } from './host-protocol.mjs';

// The native receiver and the manager may be different processes. This port
// has a separate credential from /host/connect. It accepts no guest links,
// arbitrary RPC names, paths, approval actions or references to old sessions.
export const RECEIVER_DESCRIPTOR = 'receiver-hub.json';
export const RECEIVER_PATH = '/receiver/import';
const timeout = method => method === 'sessions/import' ? 45000 : method === 'sessions/revealImported' ? 12000 : 2500;
const unavailable = () => Object.assign(protocolError('import_unavailable'), { outcome: 'notSubmitted' });
const eligible = peer => peer.ready && !peer.closed && supports(peer.capabilities, IMPORT_CAPABILITY)
  && !['codex', 'claude-code'].includes(peer.provider.id);
const exact = (v, keys) => v && typeof v === 'object' && !Array.isArray(v) &&
  Object.keys(v).length === keys.length && keys.every(key => Object.hasOwn(v, key));

export function createReceiverBridge(providers, { generation, key }) {
  // Keep only the binding required for reveal. Never retain a title or history.
  const imports = new Map();
  async function dispatch(request) {
    const peers = providers().filter(eligible);
    if (exact(request, ['method']) && request.method === 'targets') {
      return peers.map(({ id, provider }) => ({ connectionId: id, id: provider.id, name: provider.name }));
    }
    if (!exact(request, ['connectionId', 'method', 'params'])) throw unavailable();
    const { connectionId, method, params } = request;
    const peer = peers.find(p => p.id === connectionId);
    if (!peer) throw unavailable();
    const call = () => peer.request(method, params, { timeoutMs: timeout(method) });
    if (method === 'sessions/importStatus' && exact(params, [])) return { available: (await call())?.available === true };
    for (const [id, entry] of imports) if (entry.expires <= Date.now()) imports.delete(id);
    if (method === 'sessions/revealImported') {
      validateImportedSession(params);
      const entry = imports.get(params.importId);
      if (entry?.connectionId !== connectionId || entry.sessionId !== params.sessionId) throw unavailable();
      return { opened: (await call())?.opened === true };
    }
    if (method !== 'sessions/import') throw unavailable();
    const { importId } = validateSessionImport(params);
    if (imports.has(importId) || imports.size >= 256) throw unavailable();
    const entry = { connectionId, expires: Date.now() + 30 * 60 * 1000 };
    imports.set(importId, entry);
    const result = validateImportedSession(await call());
    if (result.importId !== importId) throw protocolError('invalid_import_result');
    entry.sessionId = result.sessionId;
    return result;
  }

  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/octet-stream');
    let id;
    const answer = value => res.end(e2ee.importSeal(key, ['receiver-response', generation, id], e2ee.encodeJSON(value)));
    try {
      const length = Number(req.headers['content-length']);
      if (!Number.isSafeInteger(length) || length <= 0 || length > MAX_FRAME_BYTES) return res.writeHead(400).end();
      req.setTimeout(5000, () => req.destroy());
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      req.setTimeout(0);
      if (!req.complete || res.destroyed) return;
      const envelope = e2ee.decodeJSON(e2ee.importOpen(key, ['receiver-request', generation], Buffer.concat(chunks)));
      if (!exact(envelope, ['id', 'request']) || !UUID.test(envelope.id)) return res.writeHead(400).end();
      id = envelope.id;
      answer({ result: await dispatch(envelope.request) });
    } catch (error) {
      // Raw provider exceptions may include paths or selected messages.
      if (!id) return res.writeHead(400).end();
      answer({ error: error.outcome === 'notSubmitted' ? 'notSubmitted' : 'unknown' });
    }
  };
}

async function descriptor(runtimeDir) {
  await assertProtectedPath(runtimeDir, { directory: true, privateAccess: true });
  const file = path.join(runtimeDir, RECEIVER_DESCRIPTOR);
  const info = await assertPrivateFile(file, undefined, { maxBytes: 4096 });
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (stat.ino !== info.ino || stat.dev !== info.dev || stat.nlink !== 1 || stat.size !== info.size) throw unavailable();
    const d = JSON.parse(await handle.readFile('utf8'));
    if (d.protocol !== PROTOCOL || !Number.isInteger(d.port) || d.port < 1 || d.port > 65535
      || !UUID.test(d.generation) || !/^[0-9a-f]{64}$/.test(d.token) || !e2ee.validKey(d.key)) throw unavailable();
    return d;
  } finally { await handle.close(); }
}

async function request({ port, token, generation, key }, payload) {
  // A stale port could have been reallocated. The independent key never
  // leaves the private descriptor, even on the loopback interface.
  const id = randomUUID();
  const body = e2ee.importSeal(key, ['receiver-request', generation], e2ee.encodeJSON({ id, request: payload }));
  const response = await new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: RECEIVER_PATH, method: 'POST',
      signal: AbortSignal.timeout(timeout(payload.method) + 1000), agent: false,
      headers: { Host: '127.0.0.1:' + port, Authorization: 'Bearer ' + token, 'X-Co2-Generation': generation,
        'Content-Type': 'application/octet-stream', 'Content-Length': body.byteLength } }, resolve);
    req.on('error', reject);
    req.end(body);
  });
  try {
    if (response.statusCode !== 200) throw protocolError('import_bridge_error');
    const chunks = [];
    let n = 0;
    for await (const chunk of response) {
      if ((n += chunk.length) > 65536) throw protocolError('invalid_import_result');
      chunks.push(chunk);
    }
    const result = e2ee.decodeJSON(e2ee.importOpen(key, ['receiver-response', generation, id], Buffer.concat(chunks)));
    if (result.error === 'notSubmitted') throw unavailable();
    if (!Object.hasOwn(result, 'result')) throw protocolError('import_unknown');
    return result.result;
  } finally { response.destroy(); }
}

export async function connectedImportTargets(runtimeDir) {
  const d = await descriptor(runtimeDir);
  const peers = await request(d, { method: 'targets' });
  return peers.filter(peer => UUID.test(peer.connectionId) && /^[a-z][a-z0-9-]{1,31}$/.test(peer.id)
    && !['codex', 'claude-code'].includes(peer.id) && typeof peer.name === 'string' && peer.name.length <= 60
    && !/[\p{Cc}\p{Cf}]/u.test(peer.name)).map(({ id, name, connectionId }) => ({
    id, name: id === 'deepseek-harness' ? 'DeepSeek Harness' : name + ' (' + id + ')',
    async request(method, params = {}) {
      const current = await descriptor(runtimeDir).catch(() => null);
      if (!current || current.generation !== d.generation || current.port !== d.port || current.key !== d.key) throw unavailable();
      return request(d, { connectionId, method, params });
    },
  }));
}
