import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CO2_PEER_FROM, titleOf, promptTitle, promptText } from './claude-code-transcript.mjs';

// Claude Code registers each running local session in
// <config>/sessions/<pid>.json, including the session's cross-session
// messaging socket (https://code.claude.com/docs/en/cross-session-messaging).
// Discovery combines this live registry with Desktop's metadata records.
// Conversation bodies are opened only after the owner selects a session.

// Desktop keeps a separate, small session record under account/org folders.
// Discover those records, never the transcript, settings, account config or
// credentials. Tests inject their own roots and never visit a real profile.
export function claudeDesktopSessionDirs({ env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  const base = platform === 'darwin' ? path.join(home, 'Library/Application Support')
    : platform === 'win32' ? env.APPDATA ?? path.join(home, 'AppData/Roaming')
    : env.XDG_CONFIG_HOME ?? path.join(home, '.config');
  return ['Claude', 'Claude-3p'].map(profile => path.join(base, profile, 'claude-code-sessions'));
}

const DESKTOP_SESSION_FILE = /^local_[0-9a-f-]{36}\.json$/i;
const PAGE_SIZE = 30, MAX_METADATA_BYTES = 1024 * 1024;
const safeText = (value, max) => typeof value === 'string' && value.length <= max
  && !/[\u0000-\u001f\u007f]/u.test(value);

async function desktopRecords(roots, expectedName) {
  const files = [];
  async function visit(dir, depth) {
    const stat = await fs.lstat(dir).catch(() => null);
    if (!stat?.isDirectory() || stat.isSymbolicLink()) return;
    for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < 2) await visit(file, depth + 1);
      else if (entry.isFile() && (expectedName === undefined || entry.name === expectedName) && DESKTOP_SESSION_FILE.test(entry.name)) {
        const stat = await fs.lstat(file).catch(() => null);
        if (stat?.isFile() && stat.size <= MAX_METADATA_BYTES) files.push({ file, updatedAt: stat.mtimeMs });
      }
    }
  }
  for (const root of roots) await visit(root, 0);
  return files;
}

async function desktopMetadata({ file, updatedAt }, receipt = false) {
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_METADATA_BYTES || (receipt && stat.nlink !== 1)
      || typeof process.getuid === 'function' && stat.uid !== process.getuid()) return null;
    const raw = JSON.parse(await handle.readFile('utf8'));
    if (!record(raw) || raw.isArchived === true || raw.sshConfig || raw.wslConfig
      || !UUID.test(raw.cliSessionId ?? '') || raw.sessionId + '.json' !== path.basename(file)
      || !safeText(raw.cwd, 4096) || !path.isAbsolute(raw.cwd)) return null;
    if (receipt) return { id: raw.cliSessionId.toLowerCase(), cwd: raw.cwd, updatedAt: stat.mtimeMs };
    if (!safeText(raw.title, 512) || !raw.title.trim()) return null;
    // Project only picker metadata. In particular, never return pending input,
    // settings, remote-control details or paths to conversation body files.
    return { id: raw.cliSessionId.toLowerCase(), title: raw.title.trim(), cwd: raw.cwd, updatedAt, available: false };
  } catch { return null; }
  finally { await handle?.close(); }
}

// A successful CLI handoff alone does not tell us that Code mode accepted
// this session. Check only fresh, local Desktop metadata, never a transcript.
export async function desktopReceivedImport(dirs, { sessionId, cwd, since }) {
  if (!UUID.test(sessionId)) return false;
  for (const entry of await desktopRecords(dirs, 'local_' + sessionId + '.json')) {
    if (entry.updatedAt < since) continue;
    const metadata = await desktopMetadata(entry, true);
    if (metadata?.id === sessionId && metadata.updatedAt >= since && path.relative(metadata.cwd, cwd) === '') return true;
  }
  return false;
}

// File names and mtimes establish a lightweight recent-first snapshot. Read
// metadata only far enough to fill the requested page plus one lookahead row.
// Keep the snapshot while loading more; an explicit first page refreshes it.
export function createClaudeSessionCatalog({ dirs = [], readMetadata = desktopMetadata } = {}) {
  const snapshots = new Map();
  return {
    async list({ cursor = 0, search = '', live = [] } = {}) {
      if (!Number.isSafeInteger(cursor) || cursor < 0 || typeof search !== 'string' || search.length > 200) {
        throw failure('无效的会话列表查询', 'invalid_session_query');
      }
      const query = search.toLowerCase();
      let snapshot = snapshots.get(query);
      if (!snapshot || cursor === 0) {
        const entries = [...await desktopRecords(dirs), ...live.map(session => ({ session, updatedAt: session.updatedAt ?? 0 }))];
        entries.sort((a, b) => b.updatedAt - a.updatedAt || String(a.file ?? a.session.id).localeCompare(String(b.file ?? b.session.id)));
        snapshot = { entries, scanned: 0, matches: [], seen: new Set(), live: new Map(live.map(session => [session.id, session])), loading: Promise.resolve() };
        snapshots.delete(query); snapshots.set(query, snapshot);
        if (snapshots.size > 4) snapshots.delete(snapshots.keys().next().value);
      }
      const scan = async () => {
        while (snapshot.scanned < snapshot.entries.length && snapshot.matches.length <= cursor + PAGE_SIZE) {
          const candidate = snapshot.entries[snapshot.scanned++];
          const metadata = candidate.session ?? await readMetadata(candidate);
          if (!metadata || snapshot.seen.has(metadata.id)) continue;
          const active = snapshot.live.get(metadata.id);
          const session = { ...metadata, ...(active ? { available: true, running: active.running } : {}) };
          if (!query || session.title.toLowerCase().includes(query) || session.cwd.toLowerCase().includes(query)) {
            snapshot.seen.add(metadata.id); snapshot.matches.push(session);
          }
        }
        const next = cursor + PAGE_SIZE;
        const exhausted = snapshot.scanned === snapshot.entries.length;
        return { sessions: snapshot.matches.slice(cursor, next), nextCursor: snapshot.matches.length > next || !exhausted ? String(next) : null,
          ...(exhausted ? { total: snapshot.matches.length } : {}) };
      };
      const work = snapshot.loading.then(scan);
      snapshot.loading = work.then(() => {}, () => {});
      return work;
    },
  };
}

export const CLAUDE_THREAD_PREFIX = 'claude-code:';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const SUPPORTED_PEER_PROTOCOL = 1;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const failure = (message, code) => Object.assign(new Error(message), { code });

export const isClaudeThreadId = value => typeof value === 'string' && value.startsWith(CLAUDE_THREAD_PREFIX)
  && UUID.test(value.slice(CLAUDE_THREAD_PREFIX.length));
export const claudeThreadId = sessionId => CLAUDE_THREAD_PREFIX + sessionId.toLowerCase();
export const claudeSessionId = threadId => threadId.slice(CLAUDE_THREAD_PREFIX.length);

export function claudeConfigDirs({ env = process.env, home = os.homedir() } = {}) {
  const dirs = [env.CLAUDE_CONFIG_DIR || path.join(home, '.claude')];
  for (const extra of (env.CO2_CLAUDE_CONFIG_DIRS ?? '').split(path.delimiter)) if (extra.trim()) dirs.push(extra.trim());
  return [...new Set(dirs.filter(dir => path.isAbsolute(dir)).map(dir => path.resolve(dir)))];
}

// Documented layout: the working directory with every non-alphanumeric
// character replaced by "-". Long paths get a hash suffix, so fall back to
// a direct lookup of the session file in each project directory.
export async function findTranscript(configDir, sessionId, cwd) {
  const projects = path.join(configDir, 'projects');
  const name = `${sessionId}.jsonl`;
  if (typeof cwd === 'string') {
    const guess = path.join(projects, cwd.replace(/[^A-Za-z0-9]/g, '-'), name);
    try { if ((await fs.lstat(guess)).isFile()) return guess; } catch {}
  }
  let dirs = [];
  try { dirs = await fs.readdir(projects, { withFileTypes: true }); } catch { return null; }
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const candidate = path.join(projects, dir.name, name);
    try { if ((await fs.lstat(candidate)).isFile()) return candidate; } catch {}
  }
  return null;
}

// The CLI names an unnamed session "<folder>-<hex>" in the registry. That
// label identifies a terminal, not the conversation, so it is a last resort.
export function isAutoSessionName(name, cwd) {
  const folder = path.basename(cwd ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return typeof name === 'string' && new RegExp(`^${folder}-[0-9a-f]{1,8}$`, 'i').test(name);
}

export function sessionTitle(session, { customTitle, aiTitle, firstPrompt } = {}) {
  const registered = session.name && !isAutoSessionName(session.name, session.cwd) ? session.name : null;
  return customTitle ?? aiTitle ?? registered ?? firstPrompt ?? session.name ?? 'Claude Code 会话';
}

const TITLE_TAIL_BYTES = 512 * 1024, TITLE_HEAD_BYTES = 256 * 1024;
async function readSlice(handle, start, length) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, start);
  return buffer.subarray(0, bytesRead).toString('utf8');
}
const lines = text => text.split('\n').map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);

// Reads only the end of the file for titles and, if none, the start for the
// first prompt. Listing must stay cheap for long transcripts.
export async function transcriptTitle(file) {
  let handle;
  try {
    handle = await fs.open(file, 'r');
    const { size } = await handle.stat();
    let customTitle = null, aiTitle = null, firstPrompt = null;
    const tail = await readSlice(handle, Math.max(0, size - TITLE_TAIL_BYTES), Math.min(size, TITLE_TAIL_BYTES));
    for (const entry of lines(tail)) {
      const named = titleOf(entry);
      if (named?.kind === 'custom') customTitle = named.text;
      if (named?.kind === 'ai') aiTitle = named.text;
    }
    if (!customTitle && !aiTitle) {
      for (const entry of lines(await readSlice(handle, 0, Math.min(size, TITLE_HEAD_BYTES)))) {
        const prompt = entry.type === 'user' ? promptText(entry) : null;
        if (prompt?.text.trim() && prompt.origin?.kind !== 'peer') { firstPrompt = promptTitle(prompt.text); break; }
      }
    }
    return { customTitle, aiTitle, firstPrompt };
  } catch { return {}; }
  finally { await handle?.close(); }
}

const alive = pid => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
};

function parseEntry(raw, configDir, backgroundId) {
  if (!record(raw) || !Number.isSafeInteger(raw.pid) || raw.pid <= 0 || !UUID.test(raw.sessionId ?? '')) return null;
  // A native fork may run in agent view. Never enumerate unrelated jobs.
  if (raw.kind !== undefined && raw.kind !== 'interactive' && !(raw.kind === 'bg' && raw.sessionId === backgroundId)) return null;
  if (typeof raw.cwd !== 'string' || raw.cwd.length > 4096 || !path.isAbsolute(raw.cwd)) return null;
  const socket = raw.messagingSocketPath;
  const statusUpdatedAt = Number.isSafeInteger(raw.statusUpdatedAt) ? raw.statusUpdatedAt : undefined;
  const waitingForApproval = raw.status === 'waiting' && typeof raw.waitingFor === 'string'
    ? raw.waitingFor === 'permission prompt' : undefined;
  return { sessionId: raw.sessionId.toLowerCase(), pid: raw.pid, cwd: raw.cwd, configDir,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 512) : null,
    status: typeof raw.status === 'string' ? raw.status : 'unknown',
    statusUpdatedAt, waitingForApproval,
    entrypoint: typeof raw.entrypoint === 'string' ? raw.entrypoint.slice(0, 64) : null,
    version: typeof raw.version === 'string' ? raw.version.slice(0, 64) : null,
    peerProtocol: raw.peerProtocol,
    socket: typeof socket === 'string' && path.isAbsolute(socket) ? socket : null,
    updatedAt: statusUpdatedAt ?? (Number.isSafeInteger(raw.updatedAt) ? raw.updatedAt : Number.isSafeInteger(raw.startedAt) ? raw.startedAt : 0) };
}

export async function readClaudeSessions({ dirs = claudeConfigDirs(), isAlive = alive, backgroundId } = {}) {
  const sessions = new Map();
  for (const configDir of dirs) {
    let names = [];
    try { names = await fs.readdir(path.join(configDir, 'sessions')); } catch { continue; }
    for (const name of names) {
      if (!/^\d{1,10}\.json$/.test(name)) continue;
      let entry;
      try { entry = parseEntry(JSON.parse(await fs.readFile(path.join(configDir, 'sessions', name), 'utf8')), configDir, backgroundId); }
      catch { continue; }
      if (!entry || !isAlive(entry.pid)) continue;
      const previous = sessions.get(entry.sessionId);
      if (!previous || entry.updatedAt > previous.updatedAt) sessions.set(entry.sessionId, entry);
    }
  }
  return [...sessions.values()];
}

export async function readClaudeSession(sessionId, options) {
  return (await readClaudeSessions(options)).find(session => session.sessionId === sessionId.toLowerCase()) ?? null;
}

// Messages can be delivered only to a socket Claude Code itself announced,
// owned by this user, with the peer protocol version this build understands.
export async function checkSocket(session, { platform = process.platform } = {}) {
  if (session.peerProtocol !== SUPPORTED_PEER_PROTOCOL) throw failure('这个 Claude Code 版本的会话消息协议不受支持，请升级 Co²', 'CLAUDE_CODE_INCOMPATIBLE');
  if (!session.socket) throw failure('这个 Claude Code 会话没有开放会话消息，请升级 Claude Code', 'CLAUDE_CODE_INCOMPATIBLE');
  if (platform === 'win32') {
    // Windows uses a named pipe and always requires the session's token, which
    // only the session's own plugin process receives from Claude Code.
    // Native Claude Code can announce a pipe in the Windows LOCAL namespace.
    const localPipe = /^\\\\\.\\pipe\\(?:LOCAL\\)?[^\\/]+$/;
    if (!localPipe.test(session.socket) || !session.token) throw failure('Windows 上需要在会话内运行的 Co² 插件', 'CLAUDE_CODE_UNSUPPORTED');
    return;
  }
  let stat;
  try { stat = await fs.lstat(session.socket); } catch { throw failure('Claude Code 会话已关闭', 'CLAUDE_CODE_DISCONNECTED'); }
  if (!stat.isSocket() || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
    throw failure('Claude Code 会话的消息通道不可信', 'CLAUDE_CODE_INCOMPATIBLE');
  }
}

// One newline-delimited JSON message per connection. The auth line carries the
// session's token when known (required on Windows). The format after it is not
// documented; it matches what current Claude Code releases accept (peer
// protocol 1). A completed write is the receipt.
export async function sendClaudeMessage(session, text, { msgId = randomUUID(), timeoutMs = 5000, connect = net.createConnection } = {}) {
  await checkSocket(session);
  const auth = session.token ? JSON.stringify({ type: 'auth', token: session.token }) + '\n' : '';
  const line = auth + JSON.stringify({ msgV: 1, msg_id: msgId, type: 'user', message: { role: 'user', content: text },
    priority: 'next', from: CO2_PEER_FROM }) + '\n';
  await new Promise((resolve, reject) => {
    let settled = false, wrote = false;
    const done = error => {
      if (settled) return;
      settled = true; clearTimeout(timer); socket.destroy();
      if (error) reject(Object.assign(error, { outcome: wrote ? 'unknown' : 'notSubmitted' })); else resolve();
    };
    const socket = connect(session.socket);
    const timer = setTimeout(() => done(failure('向 Claude Code 投递消息超时', 'CLAUDE_CODE_TIMEOUT')), timeoutMs);
    socket.once('error', () => done(failure('无法连接 Claude Code 会话', 'CLAUDE_CODE_DISCONNECTED')));
    socket.once('connect', () => {
      socket.end(line, () => { wrote = true; done(); });
    });
  });
  return msgId;
}
