import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { assertPrivateFile, assertProtectedPath, ensurePrivateDirectory, writePrivateFile } from './platform.mjs';

const MAX_EVENTS = 500, MAX_JOURNAL_BYTES = 1024 * 1024;
const MAX_OCCURRENCES = 1_000_000_000;
const FORMAT_SIGNATURE_FIELDS = ['code', 'operation', 'method', 'phase', 'state', 'status', 'transport',
  'systemCode', 'fallback', 'recovery', 'itemType', 'target'];
const FORMAT_AGGREGATE_FIELDS = new Set(['at', 'event', 'scenario', 'occurrences', 'lastAt', ...FORMAT_SIGNATURE_FIELDS]);
const EVENTS = new Set(['desktop-ipc-failure', 'desktop-read-failure', 'desktop-message-format',
  'operation-failure', 'service-lifecycle', 'connection-state', 'network-failure', 'plugin-failure', 'plugin-check',
  'submission', 'snapshot', 'relay-send', 'renewal-timeout', 'renewal-confirmed',
  'diagnostics-export', 'diagnostics-reveal', 'diagnostics-storage', 'desktop-read-attempt', 'desktop-read-recovery',
  'share-lifecycle', 'room-connection', 'public-tunnel']);
const OPERATIONS = new Set(['threads', 'share', 'reshare', 'reconnect-desktop', 'check-connection', 'rebuild-relay',
  'fork-status', 'share-fork', 'discard-fork-check', 'set-fork-default',
  'set-network-mode', 'set-share-limit', 'set-message-approval', 'set-auto-admit-visitors', 'set-auto-admit-agents', 'set-message-policy', 'set-desktop-uploads',
  'approve-recovery', 'reject-recovery', 'admit', 'deny', 'approve', 'reject', 'remove-guest', 'revoke',
  'revoke-all', 'collect-diagnostics', 'export-diagnostics', 'open-desktop', 'connect-current', 'check-network',
  'login', 'account', 'shutdown', 'set-background']);
const METHODS = new Set(['initialize', 'thread-owner-discovery', 'thread-follower-start-turn',
  'thread-follower-steer-turn', 'thread/read', 'thread/resume', 'turn/start', 'tools/call']);
const PHASES = new Set(['starting', 'ready', 'closed', 'failed', 'stopped', 'connecting',
  'connect', 'routing', 'response', 'deadline', 'read', 'selection', 'export', 'reveal', 'installation', 'upgrade', 'turn-page', 'item-page']);
const STATES = new Set(['not-started', 'checking', 'connected', 'disconnected', 'online', 'offline',
  'unavailable', 'recovering', 'retrying', 'connecting', 'connect-required', 'retry-required', 'install-required', 'update-required',
  'disabled', 'installing', 'local', 'stopped', 'closed', 'idle', 'active', 'notLoaded', 'systemError']);
const STATUSES = new Set([...STATES, 'running', 'completed', 'pending', 'approved', 'rejected',
  'queued', 'submitted', 'sent', 'acknowledged', 'unknown', 'failed', 'cancelled']);
const TRANSPORTS = new Set(['desktop-app-tools', 'desktop-ipc', 'host-protocol', 'loopback', 'isolated', 'codex', 'claude-code']);
const EVENT_ENUMS = {
  'plugin-failure': {
    operation: new Set(['marketplace-prepare', 'marketplace-list', 'marketplace-add', 'plugin-list', 'plugin-cache',
      'plugin-remove', 'plugin-add', 'open-plugin-detail', 'open-bridge']),
    phase: new Set(['auto-install', 'checking', 'installation', 'upgrade', 'recovering', 'retrying', 'connecting', 'disabled', 'connect-required', 'retry-required']),
  },
  'plugin-check': { status: new Set(['ready', 'installed', 'updated', 'missing', 'unavailable', 'incompatible',
    'initialize', 'manual', 'conflict', 'disabled', 'external']) },
  'share-lifecycle': { operation: new Set(['share', 'reshare']), phase: new Set(['starting', 'ready', 'failed']) },
  'room-connection': { state: new Set(['connecting', 'online', 'offline']), phase: new Set(['connect', 'deadline']) },
  'public-tunnel': { phase: new Set(['starting', 'checking', 'ready', 'stopped', 'closed', 'failed']) },
};
const PLUGINS = new Set(['co2-desktop-bridge', 'co2-agent', 'claude-code', 'deepseek-harness']);
const PLUGIN_REASONS = new Set(['manifest-missing', 'marketplace-load-failed', 'timeout', 'output-limit',
  'system-error', 'invalid-response', 'unsupported-command', 'permission-denied', 'configuration-error', 'failed']);
const TUNNEL_SIGNALS = new Set(['SIGINT', 'SIGTERM', 'SIGKILL', 'SIGHUP', 'SIGABRT', 'SIGSEGV', 'SIGPIPE']);
const TUNNEL_REASONS = new Set(['dns', 'tls', 'http', 'timeout', 'connection', 'websocket']);
const CODES = new Set([
  'UNKNOWN_ERROR', 'DESKTOP_IPC_UNAVAILABLE', 'DESKTOP_IPC_TIMEOUT', 'DESKTOP_NO_OWNER', 'DESKTOP_PROTOCOL',
  'DESKTOP_STALE_USER_MESSAGE', 'DESKTOP_APP_INCOMPATIBLE', 'DESKTOP_APP_TURN_TOO_LARGE',
  'DESKTOP_APP_DISCONNECTED', 'DESKTOP_APP_SCOPE', 'DESKTOP_APP_METHOD', 'DESKTOP_APP_OPTIONS',
  'DESKTOP_APP_UPLOAD_UNAVAILABLE', 'DESKTOP_APP_RESPONSE_TOO_LARGE', 'DESKTOP_APP_ASSISTANT_BODY_UNSUPPORTED',
  'DESKTOP_APP_MESSAGE_SUMMARY', 'DESKTOP_READ_TIMEOUT', 'DESKTOP_REQUEST_TIMEOUT', 'DESKTOP_IPC_CLOSED',
  'DESKTOP_READ_FAILED', 'DESKTOP_THREAD_MISMATCH', 'DESKTOP_BRIDGE_TIMEOUT', 'DESKTOP_BRIDGE_DISCONNECTED',
  'DESKTOP_BRIDGE_CONNECT_TIMEOUT', 'DESKTOP_BRIDGE_CLOSED', 'DESKTOP_BRIDGE_RECONNECTING',
  'DESKTOP_BRIDGE_OPERATION_FAILED', 'DESKTOP_BRIDGE_SOURCE_CONFLICT', 'DESKTOP_BRIDGE_UPDATE_FAILED',
  'DESKTOP_BRIDGE_INSTALL_PENDING', 'DESKTOP_BRIDGE_DISABLED', 'MARKETPLACE_CONFLICT',
  'DESKTOP_MARKETPLACE_MANIFEST_MISSING', 'DESKTOP_MARKETPLACE_LIST_FAILED', 'DESKTOP_MARKETPLACE_ADD_FAILED',
  'AGENT_PLUGIN_INSTALL_FAILED',
  'DESKTOP_APP_READ_ARGUMENTS_REJECTED', 'DESKTOP_APP_READ_CURSOR_INVALID',
  'DESKTOP_APP_READ_THREAD_UNAVAILABLE', 'DESKTOP_APP_READ_HISTORY_INCOMPLETE',
  'UNEXPECTED_BRIDGE_MESSAGE', 'AUTHOR_METADATA_LIMIT', 'LIVE_BUFFER_LIMIT', 'REFRESH_FAILED',
  'DESKTOP_QUEUE_CLOSED', 'DESKTOP_QUEUE_DAEMON_UNSUPPORTED', 'DESKTOP_QUEUE_DUPLICATE_ID',
  'DESKTOP_QUEUE_FILE_CONTEXT', 'DESKTOP_QUEUE_REJECTED', 'DESKTOP_QUEUE_UNAVAILABLE', 'DESKTOP_QUEUE_UNKNOWN',
  'SUBMISSION_REVOKED', 'SUBMISSION_UNCERTAIN', 'ATTACHMENT_INVALID', 'HOST_UPLOAD_UNAVAILABLE',
  'HOST_DISCONNECTED', 'HOST_PROTOCOL', 'HOST_SCOPE', 'HOST_TIMEOUT', 'HOST_UNAVAILABLE',
  'PROVIDER_DISCONNECTED', 'PROVIDER_TIMEOUT', 'PROVIDER_ERROR', 'SESSION_CLOSED', 'SESSION_OPEN_CANCELLED',
  'INVALID_DELIVERY_ID', 'DELIVERY_REVOKED', 'ATTACHMENTS_UNSUPPORTED', 'INVALID_ATTACHMENT', 'ATTACHMENT_CHANGED',
  'RELAY_NO_E2EE', 'RELAY_REGISTRATION_REJECTED', 'SHARE_LIMIT_REACHED', 'PUBLIC_TUNNEL_EXITED',
  'PUBLIC_TUNNEL_UNAVAILABLE', 'PUBLIC_TUNNEL_TIMEOUT', 'PUBLIC_HEALTH_TIMEOUT', 'PUBLIC_HEALTH_FAILED', 'PUBLIC_DNS_UNRESOLVED',
  'DIAGNOSTICS_EXPORT_FAILED', 'DIAGNOSTICS_REVEAL_FAILED', 'DIAGNOSTICS_STORAGE_FAILED',
  'EACCES', 'EPERM', 'ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'EADDRINUSE', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN',
  'ELOOP', 'ENOSPC', 'EIO', 'EROFS', 'ABORT_ERR',
]);
const SYSTEM_CODES = new Set(['EACCES', 'EPERM', 'ENOENT', 'ECONNREFUSED', 'ECONNRESET',
  'EADDRINUSE', 'ETIMEDOUT', 'ELOOP', 'ENOSPC', 'EIO', 'EROFS', 'UNKNOWN']);
const SCENARIOS = Object.freeze({
  'message-format': '消息正文格式转换或占位显示', 'desktop-connection': 'Desktop 连接、插件握手或超时',
  'desktop-read': '已选会话的读取、分页或大小限制', submission: '消息排队、提交或附件校验',
  relay: '共享入口、加密能力或续期', authorization: '共享范围、授权或并发上限',
  storage: '本机诊断存储或导出', lifecycle: '服务启动或停止', observation: '结构化运行状态',
  unknown: '未分类的操作错误；原始错误文本已排除',
});
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = value => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000;
const duration = value => Number.isFinite(value) && value >= 0 && value <= 86_400_000;
const timestamp = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
  && Number.isFinite(Date.parse(value));
const error = () => Object.assign(new Error('诊断日志收集失败，请检查本地目录权限后重试。'), { code: 'DIAGNOSTICS_EXPORT_FAILED' });

function codeOf(value) {
  if (typeof value !== 'string' || value.length > 80) return 'UNKNOWN_ERROR';
  const canonical = value.toUpperCase().replaceAll('-', '_');
  return CODES.has(canonical) ? canonical : 'UNKNOWN_ERROR';
}

function scenarioOf(event) {
  const code = event.code;
  if (event.event === 'desktop-message-format' || ['DESKTOP_APP_ASSISTANT_BODY_UNSUPPORTED', 'DESKTOP_APP_MESSAGE_SUMMARY'].includes(code)) return 'message-format';
  if (['share-lifecycle', 'room-connection', 'public-tunnel'].includes(event.event)) return 'relay';
  if (event.event.startsWith('diagnostics-') || code?.startsWith('DIAGNOSTICS_') || ['ENOSPC', 'EIO', 'EROFS'].includes(code)) return 'storage';
  if (event.event === 'submission' || code?.startsWith('DESKTOP_QUEUE_')
    || code?.startsWith('SUBMISSION_') || ['ATTACHMENT_INVALID', 'HOST_UPLOAD_UNAVAILABLE', 'DESKTOP_APP_UPLOAD_UNAVAILABLE',
      'INVALID_DELIVERY_ID', 'DELIVERY_REVOKED', 'ATTACHMENTS_UNSUPPORTED', 'INVALID_ATTACHMENT', 'ATTACHMENT_CHANGED'].includes(code)) return 'submission';
  if (['DESKTOP_APP_SCOPE', 'DESKTOP_APP_METHOD', 'DESKTOP_APP_OPTIONS', 'HOST_SCOPE', 'SHARE_LIMIT_REACHED'].includes(code)) return 'authorization';
  if (event.event === 'desktop-read-failure' || ['DESKTOP_APP_INCOMPATIBLE', 'DESKTOP_APP_TURN_TOO_LARGE',
    'DESKTOP_APP_RESPONSE_TOO_LARGE', 'DESKTOP_READ_FAILED', 'DESKTOP_THREAD_MISMATCH', 'AUTHOR_METADATA_LIMIT',
    'LIVE_BUFFER_LIMIT', 'REFRESH_FAILED'].includes(code) || event.event === 'desktop-read-attempt'
    || event.event === 'desktop-read-recovery' || code?.startsWith('DESKTOP_APP_READ_')) return 'desktop-read';
  if (event.event === 'desktop-ipc-failure' || event.event === 'plugin-failure' || event.event === 'plugin-check'
    || code?.startsWith('DESKTOP_') || code?.startsWith('HOST_') || code?.startsWith('PROVIDER_') || code?.startsWith('SESSION_')) return 'desktop-connection';
  if (event.event === 'network-failure' || event.event.startsWith('renewal-') || code?.startsWith('RELAY_') || code?.startsWith('PUBLIC_')
    || ['ENOTFOUND', 'EAI_AGAIN'].includes(code)) return 'relay';
  if (event.event === 'service-lifecycle') return 'lifecycle';
  if (code === 'UNKNOWN_ERROR' || event.event === 'operation-failure') return 'unknown';
  return 'observation';
}

function cleanEvent(value, at = new Date().toISOString()) {
  if (!record(value)) return null;
  const event = value.event ?? value.kind;
  if (!EVENTS.has(event)) return null;
  const out = { at: timestamp(value.at) ? value.at : at, event };
  if (value.code !== undefined || event.endsWith('-failure')) out.code = codeOf(value.code);
  for (const [key, allowed] of [['operation', OPERATIONS], ['method', METHODS], ['phase', PHASES],
    ['state', STATES], ['status', STATUSES], ['transport', TRANSPORTS], ['systemCode', SYSTEM_CODES]]) {
    if ((EVENT_ENUMS[event]?.[key] ?? allowed).has(value[key])) out[key] = value[key];
  }
  if (['placeholder', 'text', 'preview', 'omitted'].includes(value.fallback)) out.fallback = value.fallback;
  if (['retry-snapshot', 'recent-history', 'native-summary'].includes(value.recovery)) out.recovery = value.recovery;
  for (const [key, max] of [['turnLimit', 10], ['itemLimit', 100]]) {
    if (Number.isInteger(value[key]) && value[key] >= 1 && value[key] <= max) out[key] = value[key];
  }
  if (typeof value.includeOutputs === 'boolean') out.includeOutputs = value.includeOutputs;
  if (['agentMessage', 'userMessage', 'functionCallOutput', 'commandExecution', 'fileChange',
    'mcpToolCall', 'dynamicToolCall', 'plan'].includes(value.itemType)) out.itemType = value.itemType;
  for (const key of ['elapsedMs', 'durationMs']) if (duration(value[key])) out[key] = value[key];
  for (const key of ['revision', 'itemCount', 'admittedGuests', 'rooms', 'pending', 'failures']) if (count(value[key])) out[key] = value[key];
  if (Array.isArray(value.items) && value.items.length <= 100_000) out.itemCount = value.items.length;
  for (const key of ['sent', 'connected', 'intranetOnly', 'public']) if (typeof value[key] === 'boolean') out[key] = value[key];
  if (['single', 'all'].includes(value.target)) out.target = value.target;
  if (event === 'room-connection' && Number.isInteger(value.closeCode) && value.closeCode >= 1000 && value.closeCode <= 4999) out.closeCode = value.closeCode;
  if ((event === 'plugin-check' || event === 'plugin-failure') && PLUGINS.has(value.plugin)) out.plugin = value.plugin;
  if (event === 'plugin-failure') {
    if (PLUGIN_REASONS.has(value.reason)) out.reason = value.reason;
    if (['current-co2', 'other-co2', 'other', 'mixed'].includes(value.marketplaceScope)) out.marketplaceScope = value.marketplaceScope;
    for (const key of ['issueCount', 'missingManifests']) {
      if (count(value[key]) && value[key] <= 4096) out[key] = value[key];
    }
  }
  if (event === 'public-tunnel' || event === 'plugin-failure') {
    if (Number.isInteger(value.exitCode) && value.exitCode >= 0 && value.exitCode <= 255) out.exitCode = value.exitCode;
  }
  if (event === 'public-tunnel' && TUNNEL_SIGNALS.has(value.signal)) out.signal = value.signal;
  if (event === 'public-tunnel' && value.fallback === 'cloudflare-dns') out.fallback = value.fallback;
  if (event === 'public-tunnel' && TUNNEL_REASONS.has(value.reason)) {
    out.reason = value.reason;
    if (value.reason === 'http' && Number.isInteger(value.httpStatus) && value.httpStatus >= 100 && value.httpStatus <= 599) out.httpStatus = value.httpStatus;
  }
  out.scenario = scenarioOf(out);
  if (event === 'desktop-message-format') {
    out.occurrences = count(value.occurrences) && value.occurrences > 0 ? value.occurrences : 1;
    out.lastAt = timestamp(value.lastAt) && value.lastAt >= out.at ? value.lastAt : out.at;
  }
  return out;
}

function ordinaryObservation(event) {
  if (event.code || event.status === 'failed' || event.phase === 'failed' || event.failures > 0) return false;
  return event.event === 'snapshot'
    || (event.event === 'plugin-check' && ['ready', 'installed', 'updated', 'missing'].includes(event.status))
    || (event.event === 'relay-send' && !(event.sent === false && event.admittedGuests > 0));
}

function retentionPriority(event) {
  if (ordinaryObservation(event)) return 0;
  return event.event === 'desktop-message-format' ? 1 : 2;
}

function formatSignature(event) {
  if (event.event !== 'desktop-message-format') return null;
  // Aggregate only identical enum structures, never identifiers or varying numeric observations.
  if (Object.keys(event).some(key => !FORMAT_AGGREGATE_FIELDS.has(key))) return null;
  return JSON.stringify(FORMAT_SIGNATURE_FIELDS.map(key => event[key] ?? null));
}

function cleanAppInfo(value) {
  const out = { name: 'Codex Co²', version: null, build: null, channel: 'source' };
  if (!record(value)) return out;
  if (typeof value.version === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-(?:internal|preview|alpha|beta|rc)(?:[.-]\d{1,8})?)?$/.test(value.version)) out.version = value.version;
  if (count(value.build)) out.build = value.build;
  else if (typeof value.build === 'string' && /^\d{1,12}$/.test(value.build)) out.build = value.build;
  if (['source', 'public', 'internal', 'preview', 'stable', 'development'].includes(value.channel)) out.channel = value.channel;
  return out;
}

function cleanContext(value) {
  if (!record(value)) return {};
  const out = {};
  if (PHASES.has(value.phase)) out.phase = value.phase;
  for (const key of ['rooms', 'roomsOnline', 'roomsOffline', 'pending']) if (count(value[key])) out[key] = value[key];
  for (const key of ['public', 'intranetOnly']) if (typeof value[key] === 'boolean') out[key] = value[key];
  if (typeof value.network?.intranetOnly === 'boolean') out.intranetOnly = value.network.intranetOnly;
  const connectionState = typeof value.connection === 'string' ? value.connection : value.connection?.state ?? value.connectionState;
  if (STATES.has(connectionState)) out.connectionState = connectionState;
  const desktopState = value.desktop?.state ?? value.desktopState;
  if (STATES.has(desktopState)) out.desktopState = desktopState;
  const connected = value.desktop?.connected ?? value.desktopConnected;
  if (typeof connected === 'boolean') out.desktopConnected = connected;
  const forkSupport = value.desktop?.forkSupport ?? value.desktopForkSupport;
  if (connected === true && ['legacy', 'native', 'unavailable'].includes(forkSupport)) out.desktopForkSupport = forkSupport;
  const transport = value.desktop?.transport ?? value.transport;
  if (TRANSPORTS.has(transport)) out.transport = transport;
  return out;
}

// This store never opens runtime snapshots, credentials, indexes or transcripts.
// Its on-disk journal and exports are constructed solely from the enums above.
export async function openDiagnostics({ runtimeDir, appInfo } = {}) {
  let events = [], writes = Promise.resolve(), pendingWrite = false, storageFailed = false, closed = false;
  const formats = new Map();
  let directory, journal;
  let metadata;
  try { metadata = cleanAppInfo(appInfo); } catch { metadata = cleanAppInfo(); }
  const versions = {};
  for (const key of ['codexDesktopVersion', 'codexCliVersion']) {
    try {
      const value = appInfo?.[key];
      if (typeof value === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:alpha|beta|rc)\.\d{1,6})?$/.test(value)) versions[key] = value;
    } catch { /* Missing or invalid package metadata is optional. */ }
  }
  const retain = entry => {
    const signature = formatSignature(entry);
    const previous = signature === null ? null : formats.get(signature);
    if (previous) {
      previous.occurrences = Math.min(MAX_OCCURRENCES, previous.occurrences + entry.occurrences);
      if (entry.at < previous.at) previous.at = entry.at;
      if (entry.lastAt > previous.lastAt) previous.lastAt = entry.lastAt;
      return true;
    }
    events.push(entry);
    if (signature !== null) formats.set(signature, entry);
    if (events.length <= MAX_EVENTS) return true;
    let oldest = 0;
    for (let i = 1; i < events.length; i++) {
      if (retentionPriority(events[i]) < retentionPriority(events[oldest])) oldest = i;
    }
    const [removed] = events.splice(oldest, 1);
    const removedSignature = formatSignature(removed);
    if (removedSignature !== null) formats.delete(removedSignature);
    return removed !== entry;
  };
  const prepare = async () => {
    if (!path.isAbsolute(runtimeDir ?? '')) throw error();
    await ensurePrivateDirectory(runtimeDir);
    await assertProtectedPath(runtimeDir, { directory: true, privateAccess: true });
    const root = await fs.realpath(runtimeDir);
    directory = path.join(root, 'diagnostics'); journal = path.join(directory, 'events.json');
    await ensurePrivateDirectory(directory);
    await assertProtectedPath(directory, { directory: true, privateAccess: true });
    if (await fs.realpath(directory) !== directory) throw error();
  };
  const save = async () => {
    await prepare();
    const existing = await fs.lstat(journal).catch(cause => { if (cause.code !== 'ENOENT') throw cause; return null; });
    if (existing) await assertPrivateFile(journal, existing, { maxBytes: MAX_JOURNAL_BYTES });
    const temporary = path.join(directory, `events-${randomUUID()}.tmp`);
    try {
      await writePrivateFile(temporary, JSON.stringify({ formatVersion: 1, events }) + '\n');
      await fs.rename(temporary, journal);
      storageFailed = false;
    } finally { await fs.unlink(temporary).catch(() => {}); }
  };
  const schedule = () => {
    if (pendingWrite) return;
    pendingWrite = true;
    writes = writes.then(async () => { pendingWrite = false; await save(); }).catch(() => { storageFailed = true; });
  };
  try {
    await prepare();
    const handle = await fs.open(journal, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      await assertPrivateFile(journal, await handle.stat(), { maxBytes: MAX_JOURNAL_BYTES });
      const stored = JSON.parse(await handle.readFile('utf8'));
      if (stored?.formatVersion !== 1 || !Array.isArray(stored.events) || stored.events.length > MAX_EVENTS) throw error();
      for (const item of stored.events) {
        if (!timestamp(item?.at)) continue;
        const entry = cleanEvent(item);
        if (entry) retain(entry);
      }
    } finally { await handle.close(); }
  } catch (cause) {
    events = []; formats.clear();
    if (cause.code !== 'ENOENT') {
      storageFailed = true;
      events = [cleanEvent({ event: 'diagnostics-storage', code: 'DIAGNOSTICS_STORAGE_FAILED' })];
    }
  }
  return {
    record(value) {
      if (closed) return;
      try {
        const entry = cleanEvent(value);
        if (!entry) return;
        if (retain(entry)) schedule();
      } catch { /* Diagnostics must never break the operation being observed. */ }
    },
    flush: () => writes,
    async collect(context = {}) {
      try {
        await writes; await prepare();
        const exports = path.join(directory, 'exports');
        await ensurePrivateDirectory(exports);
        await assertProtectedPath(exports, { directory: true, privateAccess: true });
        if (await fs.realpath(exports) !== exports) throw error();
        const recent = events.map(item => cleanEvent(item)).filter(Boolean);
        const byCode = Object.create(null), byScenario = Object.create(null);
        for (const event of recent) {
          if (event.code) byCode[event.code] = (byCode[event.code] ?? 0) + 1;
          byScenario[event.scenario] = (byScenario[event.scenario] ?? 0) + 1;
        }
        const generatedAt = new Date().toISOString();
        const report = {
          formatVersion: 1, generatedAt, app: metadata,
          environment: { node: process.version, platform: process.platform, arch: process.arch, ...versions,
            osRelease: /^[\w.-]{1,80}$/.test(os.release()) ? os.release() : null },
          status: cleanContext(context), storage: { persistence: storageFailed ? 'failed' : 'available', maxEvents: MAX_EVENTS },
          counts: { events: recent.length, byCode, byScenario },
          scenarios: Object.keys(byScenario).map(id => ({ id, description: SCENARIOS[id] })), events: recent,
          privacy: { automaticUpload: false,
            included: ['Application and runtime versions', 'Allowlisted error codes and operation names', 'Bounded timestamps, states and numeric counts'],
            excluded: ['Conversation bodies and previews', 'Credentials, cookies and tokens', 'Invitations and encryption keys',
              'Thread, room, guest and message identifiers', 'Names, hostnames, email addresses and local paths',
              'URLs and network addresses', 'Raw error messages, stacks and process output', 'Runtime state files, SQLite indexes and session logs'] },
        };
        const fileName = `Codex-Co2-diagnostics-${generatedAt.replaceAll(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')}-${randomUUID().slice(0, 8)}.json`;
        const file = path.join(exports, fileName);
        await writePrivateFile(file, JSON.stringify(report, null, 2) + '\n');
        await assertPrivateFile(file, undefined, { maxBytes: MAX_JOURNAL_BYTES });
        return { path: file, fileName, eventCount: recent.length };
      } catch { throw error(); }
    },
    async close() { closed = true; await writes; },
  };
}
