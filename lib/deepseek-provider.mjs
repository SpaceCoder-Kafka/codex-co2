import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { createHostProvider } from './host-provider-sdk.mjs';
import { ATTACHMENT_CHUNK_BYTES, UUID } from './host-protocol.mjs';
import { storedGuestUploadPath, MAX_UPLOAD_BYTES } from './guest-uploads.mjs';

export const DEEPSEEK_PROVIDER = Object.freeze({ id: 'deepseek-harness', name: 'DeepSeek Harness', version: '0.1.0' });
export const DEEPSEEK_CAPABILITIES = Object.freeze({
  'sessions.list': 'full', 'sessions.project': 'full', 'sessions.fork': 'partial', 'sessions.import': 'full', 'read.messages': 'full', 'read.phases': 'none',
  'read.commands': 'partial', 'read.tools': 'partial', 'read.diffs': 'partial', 'read.plans': 'full',
  'read.images': 'partial', 'read.files': 'partial', 'read.source': 'none', 'read.visual': 'none', 'read.notices': 'none', 'read.turn-timing': 'full', 'read.history-truncation': 'full',
  'deliver.text': 'full', 'deliver.attachments': 'partial', 'deliver.author-binding': 'full',
  'deliver.wake-idle': 'full', 'deliver.confirm': 'full', 'deliver.in-place-reply': 'partial',
  'control.approval-pending': 'full', 'control.peer-cannot-approve': 'full', 'lifecycle.closed-notice': 'full',
});
export const DEEPSEEK_NOTES = Object.freeze({
  'sessions.list': '仅当前 Desktop 已加载的顶层会话；历史会话先在原生应用打开',
  'sessions.fork': '由原生会话控制器分叉已加载、空闲的顶层会话',
  'sessions.import': '本机插件保存并核对原生会话，需已连接的 Desktop 客户端定位会话',
  'read.commands': '已记录的命令输出；不读取输出溢出文件', 'read.tools': '已记录的文字结果，不展开子 Agent 内容或专用卡片',
  'read.diffs': '仅文件工具记录的实际修改元数据', 'read.images': '仅所分享会话中已记录的图片附件',
  'read.files': '仅所分享会话中已记录的文件附件', 'deliver.attachments': '本地附件；图片受当前模型能力限制',
  'deliver.in-place-reply': '投递到原会话，不能约束任意第三方工具的转发',
});
const fail = (code, outcome = 'notSubmitted') => Object.assign(new Error(code), { code, outcome });
const textOf = content => (Array.isArray(content) ? content : []).filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n');
const visible = session => session?.header?.cwd && session.header.origin !== 'subagent' && !(session.header.delegationDepth > 0);
const MAX_TEXT = 256 * 1024, MAX_EVENTS = 20000, MAX_VIEW = 6 * 1024 * 1024;
const commandNames = new Set(['bash', 'pwsh', 'shell', 'exec_command']);
const privateTools = /(?:subagent|agent_team|session_query|session_read|send_message)/i;
const safeName = name => path.basename(String(name || 'attachment')).slice(0, 240);

// Convert only the selected Session's public message and tool events. Never
// project reasoning, system/developer context, retries, or child-session logs.
export function deepseekView(events, { title, status = 'idle', approvalPending = false, historyTruncated = false, maxView = MAX_VIEW, refs = new Map() } = {}) {
  const turns = [], calls = new Map();
  let turn, started, omitted = false;
  const short = value => { const s = String(value ?? '').replaceAll('\0', ''); if (s.length > MAX_TEXT) omitted = true; return s.slice(0, MAX_TEXT); };
  const current = event => {
    if (!turn) { turn = { id: `history-${event.seq}`, status: 'completed', items: [] }; turns.push(turn); }
    return turn;
  };
  const attachments = content => (content ?? []).flatMap(part => {
    if (!['image', 'file'].includes(part?.type) || !part.attachment?.attachmentId) return [];
    const descriptor = part.attachment;
    const ref = createHash('sha256').update(JSON.stringify([part.type, descriptor])).digest('hex');
    refs.set(ref, { kind: part.type, descriptor });
    return [{ ref, kind: part.type, name: safeName(descriptor.name || (part.type === 'image' ? 'image.png' : 'attachment')) }];
  });
  for (const event of events) {
    const data = event.data ?? {};
    if (event.type === 'turn/start') {
      turn = { id: `turn-${event.seq}`, status: 'running', items: [] }; started = event.time; turns.push(turn); calls.clear();
    } else if (event.type === 'turn/end') {
      if (!turn) continue;
      turn.status = data.reason?.kind === 'completed' ? 'completed' : ['aborted', 'interrupted', 'forked'].includes(data.reason?.kind) ? 'interrupted' : 'failed';
      if (Number.isSafeInteger(started) && Number.isSafeInteger(event.time) && event.time >= started) turn.durationMs = event.time - started;
      turn = undefined; started = undefined;
    } else if (event.type === 'user/message' || event.type === 'assistant/message') {
      const user = event.type === 'user/message', message = user ? data : data.message;
      if (!message || user && message.source?.kind !== 'user') continue;
      const text = short(textOf(message.content)), files = attachments(message.content);
      if (!text && !files.length) continue;
      current(event).items.push({ id: `message-${event.seq}`, type: 'message', role: user ? 'user' : 'assistant', text,
        ...(user && typeof message.source?.rpcId === 'string' && message.source.rpcId.startsWith('co2-') && UUID.test(message.source.rpcId.slice(4)) ? { inputId: message.source.rpcId.slice(4) } : {}),
        ...(files.length ? { attachments: files } : {}) });
    } else if (event.type === 'tool/call') {
      if (privateTools.test(data.name ?? '')) { omitted = true; continue; }
      let args; try { args = JSON.parse(data.arguments); } catch { args = {}; }
      const command = commandNames.has(data.name) && typeof args.command === 'string';
      const item = { id: `tool-${event.seq}`, type: 'activity', activity: command ? 'command' : 'tool', status: 'running', title: short(data.name),
        ...(command ? { command: { command: short(args.command), output: '' } } : { tool: { name: short(data.name), output: '' } }) };
      calls.set(data.callId, item); current(event).items.push(item);
    } else if (event.type === 'tool/result') {
      const item = calls.get(data.message?.toolCallId); if (!item) continue;
      item.status = data.message.isError ? 'failed' : 'completed';
      (item.command ?? item.tool).output = short(textOf(data.message.content));
      const diffs = data.meta?.diffs;
      if (!data.message.isError && Array.isArray(diffs)) {
        const changes = diffs.filter(d => typeof d.path === 'string' && (d.oldText === null || typeof d.oldText === 'string') && typeof d.newText === 'string')
          .map(d => ({ path: d.path, kind: data.meta.operation === 'create' ? 'add' : 'update', diff: short((d.oldText ?? '').split('\n').map(l => '-' + l).join('\n') + '\n' + d.newText.split('\n').map(l => '+' + l).join('\n')) }));
        if (changes.length) current(event).items.push({ id: `diff-${event.seq}`, type: 'activity', activity: 'diff', status: 'completed', title: 'File changes', diff: { changes } });
      }
    } else if (event.type === 'todo/write' && Array.isArray(data.todos)) {
      const steps = data.todos.filter(t => typeof t.content === 'string' && ['pending', 'in_progress', 'completed'].includes(t.status)).slice(0, 256).map(t => ({ step: short(t.content).slice(0, 8192), status: t.status === 'in_progress' ? 'running' : t.status }));
      current(event).items.push({ id: `plan-${event.seq}`, type: 'activity', activity: 'plan', status: 'completed', title: 'Plan', plan: { steps } });
    }
  }
  if (turn && status !== 'running') turn.status = 'interrupted';
  const view = { title, status, approvalPending, historyTruncated, turns, ...(omitted ? { detailsOmitted: true } : {}) };
  while (Buffer.byteLength(JSON.stringify(view)) > maxView && turns.length > 1) { turns.shift(); view.historyTruncated = true; }
  while (Buffer.byteLength(JSON.stringify(view)) > maxView && turns[0]?.items.length) { turns[0].items.shift(); view.historyTruncated = true; }
  // A dropped item must not leave an attachment capability behind.
  const used = new Set(turns.flatMap(t => t.items.flatMap(i => (i.attachments ?? []).map(a => a.ref))));
  for (const ref of refs.keys()) if (!used.has(ref)) refs.delete(ref);
  return view;
}

async function uploadBytes(attachment) {
  if (!storedGuestUploadPath(attachment.path) || await fs.realpath(attachment.path) !== attachment.path) throw fail('invalid_upload_path');
  const handle = await fs.open(attachment.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== attachment.size || stat.size > MAX_UPLOAD_BYTES || process.platform !== 'win32' && (stat.uid !== process.getuid() || stat.mode & 0o077)) throw fail('invalid_upload');
    const bytes = await handle.readFile();
    if (createHash('sha256').update(bytes).digest('hex') !== attachment.sha256) throw fail('upload_changed');
    return bytes;
  } finally { await handle.close(); }
}

// runtime is supplied by the native Cordis plugin, never by Desktop IPC or a
// second Harness backend. The factory is also exercised by synthetic tests.
export function createDeepseekProvider({ runtime, runtimeDirs, instanceId = `desktop-${process.pid}`, onError = () => {}, providerFactory = createHostProvider }) {
  const opened = new Map(), inflight = new Map();
  const requireAgent = id => { const agent = runtime.getAgent(id); if (!agent || !visible(agent.session)) throw fail('session_unavailable'); return agent; };
  const entryOf = id => { const entry = opened.get(id); if (!entry) throw fail('session_not_open'); if (requireAgent(id) !== entry.agent) throw fail('session_replaced'); return entry; };
  const titleOf = session => String(runtime.title(session) || `DeepSeek Harness · ${session.id.slice(0, 8)}`).replaceAll('\0', '').slice(0, 512);
  const handlers = {
    ...runtime.imports,
    projectFor(id) {
      const agent = runtime.getAgent(id);
      return visible(agent?.session) && agent.session.id === id ? agent.session.header.cwd : null;
    },
    forkStatus(id) {
      const agent = runtime.getAgent(id);
      if (!visible(agent?.session)) return { status: 'unavailable', reason: 'closed' };
      if (agent.status !== 'idle' || runtime.approvalPending(id)) return { status: 'unavailable', reason: 'busy' };
      if (!runtime.canFork?.() || !runtime.fork) return { status: 'unavailable', reason: 'version' };
      if (!agent.session.seq) return { status: 'unavailable', reason: 'empty' };
      return { status: 'native' };
    },
    async forkSession(id, { canContinue }) {
      const source = requireAgent(id);
      if (handlers.forkStatus(id).status !== 'native' || !canContinue()) throw fail('fork_unavailable');
      // The controller takes an inclusive event index. Freeze this cut so a
      // later user turn cannot get folded into the planned child.
      const count = source.session.seq;
      const result = await runtime.fork(id, count - 1);
      const child = result?.sessionId && runtime.getAgent(result.sessionId);
      if (!visible(child?.session) || child === source || child.id !== result.sessionId
        || child.session.id !== child.id || child.session.header.isSeeded !== true
        || child.session.inheritedEventCount !== count || child.session.header.cwd !== source.session.header.cwd
        || typeof child.followup !== 'function') throw fail('fork_unconfirmed', 'unknown');
      return child.id;
    },
    listSessions({ search = '' } = {}) {
      return { sessions: runtime.listAgents().filter(a => visible(a.session)).map(a => ({ id: a.id, title: titleOf(a.session), cwd: a.session.header.cwd,
        updatedAt: a.session.header.createdAt, running: a.status === 'running' })).filter(s => !search || s.title.toLowerCase().includes(search.toLowerCase())), nextCursor: null };
    },
    openSession(id) {
      const agent = requireAgent(id);
      if (!opened.has(id)) opened.set(id, { agent, refs: new Map(), attachments: false });
      return { title: titleOf(agent.session), attachmentPolicy: 'switch' };
    },
    exportSession(id) { return handlers.readSession(id, 48 * 1024 * 1024); },
    readSession(id, maxView = MAX_VIEW) {
      const entry = entryOf(id), session = entry.agent.session, from = Math.max(0, session.seq - MAX_EVENTS);
      entry.refs.clear();
      return deepseekView(session.snapshotEvents(from), { title: titleOf(session), status: entry.agent.status,
        approvalPending: runtime.approvalPending(id), historyTruncated: from > 0, maxView, refs: entry.refs });
    },
    async deliver(params, { confirm }) {
      const key = `${params.sessionId}:${params.deliveryId}`;
      if (inflight.has(key)) return inflight.get(key);
      const work = (async () => {
        const entry = entryOf(params.sessionId), sourceId = `co2-${params.deliveryId}`;
        if (typeof params.text !== 'string' || !params.text.trim() && !params.attachments?.length || params.text.includes('\0') || params.text.length > MAX_TEXT || !UUID.test(params.deliveryId)) throw fail('invalid_message');
        const content = [{ type: 'text', text: params.text }];
        if (params.attachments?.length) {
          if (!entry.attachments || params.attachments.length > 8) throw fail('attachments_disabled');
          if (!await confirm()) throw fail('delivery_revoked');
          for (const a of params.attachments) {
            const bytes = await uploadBytes(a);
            content.push(await runtime.saveAttachment(a, bytes, entry.agent));
          }
        }
        // Revalidate both the grant and the exact live agent after all awaits.
        if (!await confirm()) throw fail('delivery_revoked');
        if (entryOf(params.sessionId) !== entry || params.attachments?.length && !entry.attachments) throw fail('delivery_revoked');
        const session = entry.agent.session;
        const exists = session.snapshotEvents().some(e => e.seq >= session.inheritedEventCount &&
          (e.type === 'user/message' && e.data.source?.rpcId === sourceId || e.type === 'agent/inbox/spliced' && e.data.inserted?.some(m => m.source?.rpcId === sourceId)));
        if (!exists) {
          try { entry.agent.followup({ id: randomUUID(), role: 'user', content, source: { kind: 'user', rpcId: sourceId } }); }
          catch { throw fail('delivery_outcome_unknown', 'unknown'); }
        }
        provider.sessionChanged(params.sessionId);
        return { outcome: 'queued', inputId: params.deliveryId };
      })();
      inflight.set(key, work);
      try { return await work; } finally { inflight.delete(key); }
    },
    setAttachments(id, allowed) { entryOf(id).attachments = allowed === true; },
    async readAttachment({ sessionId, ref, offset, length }) {
      const entry = entryOf(sessionId), target = entry.refs.get(ref);
      if (!target || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > ATTACHMENT_CHUNK_BYTES) throw fail('invalid_attachment');
      const bytes = await runtime.readAttachment(target);
      if (entryOf(sessionId) !== entry || entry.refs.get(ref) !== target) throw fail('attachment_revoked');
      if (bytes.length > MAX_UPLOAD_BYTES || offset > bytes.length) throw fail('attachment_too_large');
      return { name: safeName(target.descriptor.name), mime: target.descriptor.mediaType ?? 'application/octet-stream', size: bytes.length,
        data: bytes.subarray(offset, offset + length).toString('base64') };
    },
    closeSession(id) { opened.delete(id); },
    closeAll() { opened.clear(); },
  };
  const capabilities = runtime.imports ? DEEPSEEK_CAPABILITIES : { ...DEEPSEEK_CAPABILITIES, 'sessions.import': 'none' };
  const provider = providerFactory({ provider: DEEPSEEK_PROVIDER, instance: { id: instanceId }, capabilities, handlers, runtimeDirs, onError });
  const dispose = runtime.subscribe((kind, id) => {
    if (kind === 'closed') { opened.delete(id); provider.sessionClosed(id, 'DeepSeek Harness 会话已关闭'); }
    else if (opened.has(id)) provider.sessionChanged(id);
    if (kind === 'created' || kind === 'closed') provider.notify('sessions/changed');
  });
  provider.on('disconnected', () => opened.clear());
  const stop = provider.stop.bind(provider);
  provider.stop = () => { opened.clear(); dispose(); stop(); };
  return provider;
}
