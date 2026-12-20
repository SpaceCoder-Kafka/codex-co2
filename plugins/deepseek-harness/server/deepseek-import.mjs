import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { protocolError, UUID } from './host-protocol.mjs';

const unavailable = () => Object.assign(protocolError('import_unavailable'), { outcome: 'notSubmitted' });
const ROUTE = '/api/codex-co2/reveal';
const response = (value, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });

// Harness 0.2.2-rc.5 admits only authenticated owner peers to exact fetch
// routes. A waiting native client is also the readiness check. No browser
// can submit an import, choose a session or obtain conversation content here.
export function harnessNavigation(ctx) {
  const waiting = new Set(), pending = new Map();
  let disposed = false;
  function poll(signal) {
    if (disposed || signal.aborted || waiting.size >= 4) return response(null, 503);
    return new Promise(resolve => {
      const done = value => {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        waiting.delete(done);
        resolve(response(value));
      };
      const cancel = () => done(null);
      const timer = setTimeout(cancel, 15000);
      waiting.add(done);
      signal.addEventListener('abort', cancel, { once: true });
    });
  }
  async function receive(request) {
    if (request.headers.get('content-type') !== 'application/json' || disposed) return response(null, 400);
    const input = await request.json().catch(() => null);
    if (input?.action === 'wait' && Object.keys(input).length === 1) return poll(request.signal);
    const entry = pending.get(input?.nonce);
    if (input?.action !== 'ack' || !entry || input.sessionId !== entry.sessionId || typeof input.opened !== 'boolean'
      || Object.keys(input).length !== 4) return response(null, 400);
    entry.done(input.opened);
    return response(null);
  }
  const connection = ctx.get('connection');
  if (!connection?.fetch?.register) return null;
  ctx.effect(() => connection.fetch.register({ path: ROUTE, methods: ['POST'], requestBody: 'buffered', fetch: receive }),
    'co2: owner session navigation');
  ctx.effect(() => () => {
    disposed = true;
    for (const done of waiting) done(null);
    for (const entry of pending.values()) entry.done(false);
  }, 'co2: close pending session navigation');
  return {
    ready: () => !disposed && waiting.size > 0,
    open(sessionId) {
      const client = waiting.values().next().value;
      if (!client || disposed) return false;
      return new Promise(resolve => {
        const nonce = randomUUID();
        const done = opened => { clearTimeout(timer); pending.delete(nonce); resolve(opened); };
        const timer = setTimeout(() => done(false), 9000);
        pending.set(nonce, { sessionId, done });
        client({ sessionId, nonce });
      });
    },
  };
}

function shortTitle(value, truncated) {
  const suffix = truncated ? '（可见片段）' : '';
  const limit = 80 - Buffer.byteLength(suffix);
  if (suffix && value.endsWith(suffix)) value = value.slice(0, -suffix.length);
  let title = '';
  for (const character of value.replace(/\s+/gu, ' ').trim()) {
    if (Buffer.byteLength(title + character) > limit) break;
    title += character;
  }
  return (title.trim() || 'Co²') + suffix;
}

// Native Session seed events, never Agent input. The empty system head lets
// the first real turn install its normal prompt at surface position zero.
export function harnessSeed({ title, messages, truncated }, createdAt) {
  const events = [];
  const add = (type, data, append = false) => events.push({ type, data, seq: events.length, time: createdAt,
    ...(append ? { surfaceOp: 'append' } : {}) });
  let turn = 0, step = 0, replied = false;
  const endTurn = () => {
    add('step/end', { turn, step });
    add('turn/end', { turn, reason: { kind: replied ? 'completed' : 'interrupted' } });
    if (turn === 1) add('session/title', { title: shortTitle(title, truncated), messageSeqs: [], source: { kind: 'user' } });
  };
  for (const { role, text } of messages) {
    const id = randomUUID(), content = [{ type: 'text', text }];
    if (role === 'user') {
      if (turn) endTurn();
      turn++; step = 1; replied = false;
      add('turn/start', { turn });
      add('step/start', { turn, step });
      if (turn === 1) add('system/message', { turn, step, message: { id: randomUUID(), role: 'system',
        content: [], source: { kind: 'system-prompt' } } }, true);
      add('user/message', { id, role, content, source: { kind: 'user' } }, true);
    } else {
      if (!turn) throw unavailable();
      if (replied) {
        add('step/end', { turn, step });
        step++;
        add('step/start', { turn, step });
      }
      add('assistant/message', { turn, step, message: { id, role, content,
        source: { kind: 'model', provider: 'co2-import', model: 'co2-import' } }, stream: [] }, true);
      replied = true;
    }
  }
  endTurn();
  return events;
}

async function persist(storage, header, events, messages) {
  const writer = await storage.create(header, { signal: AbortSignal.timeout(30000) });
  try {
    await writer.append(events);
    await writer.flush();
  } finally { await writer.close(); }
  const reader = await storage.open(header.id, 'read');
  try {
    if (reader.header?.id !== header.id || reader.header.cwd !== header.cwd || reader.header.version !== header.version)
      throw protocolError('import_unknown');
    const stored = await reader.read();
    const history = stored.events.filter(e => e.type === 'user/message' || e.type === 'assistant/message')
      .map(e => e.type === 'user/message' ? e.data : e.data.message);
    if (stored.events.length !== events.length || history.length !== messages.length || messages.some(({ role, text }, i) =>
      history[i].role !== role || history[i].content.length !== 1 ||
      history[i].content[0].type !== 'text' || history[i].content[0].text !== text)) throw protocolError('import_unknown');
  } finally { await reader.close(); }
}

export function harnessImportHandlers(ctx, navigation) {
  const sessions = new Map();
  return {
    importStatus() {
      return navigation.ready() && typeof ctx.sessions.prepare === 'function'
        && typeof ctx.get('workspaceRegistry')?.create === 'function'
        && typeof ctx.get('sessionPersistence')?.create === 'function'
        && typeof ctx.get('sessionPersistence')?.open === 'function';
    },
    async importSession(input, { runtimeDir }) {
      const { importId, messages } = input;
      for (const [id, entry] of sessions) if (entry.expires < Date.now()) sessions.delete(id);
      if (!UUID.test(importId) || sessions.has(importId) || sessions.size >= 256) throw unavailable();
      const sessionId = randomUUID(), entry = { sessionId, expires: Date.now() + 1800000 };
      sessions.set(importId, entry);
      let submitted = false;
      try {
        const base = path.join(runtimeDir, 'imported-projects'), cwd = path.join(base, importId);
        for (const directory of [base, cwd]) {
          const info = await fs.lstat(directory);
          if (!info.isDirectory() || info.isSymbolicLink() ||
            (process.platform !== 'win32' && (info.uid !== process.getuid() || info.mode & 0o077))) throw unavailable();
        }
        const directory = await fs.realpath(cwd);
        const createdAt = Date.now(), events = harnessSeed(input, createdAt);
        const { header } = ctx.sessions.prepare(sessionId, { seed: events, meta: { cwd: directory, createdAt, isSeeded: false } });
        if (header?.id !== sessionId || header.cwd !== directory || !navigation.ready()) throw unavailable();
        const storage = ctx.get('sessionPersistence');
        const workspace = await ctx.get('workspaceRegistry').create(header.cwd, 'Co² · ' + importId.slice(0, 8));
        submitted = true;
        await persist(storage, header, events, messages);
        entry.workspace = workspace;
        // Refresh the cold catalog when available. Persistence was already
        // verified, so a stale cache or a failed attach is a reveal retry.
        try { await ctx.get('sessionProjectionCache')?.coldSnapshot(header, 0, events); } catch {}
        try { await workspace.attachSession(sessionId); entry.attached = true; } catch {}
        return { importId, sessionId };
      } catch {
        throw submitted ? protocolError('import_unknown') : unavailable();
      }
    },
    async revealImported({ importId, sessionId }) {
      const entry = sessions.get(importId);
      if (!entry?.workspace || entry.sessionId !== sessionId || entry.expires < Date.now()) return false;
      if (!entry.attached) {
        await entry.workspace.attachSession(sessionId);
        entry.attached = true;
      }
      return navigation.open(sessionId);
    },
  };
}
