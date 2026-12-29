import fs from 'node:fs/promises';
import path from 'node:path';
import { previewPathAllowed, localAttachmentPath, protectedAttachmentPath } from './attachment-paths.mjs';
import { supports, ATTACHMENT_CHUNK_BYTES } from './host-protocol.mjs';
import { createHash } from 'node:crypto';
import { createHostProvider } from './host-provider-sdk.mjs';
import { ScopedThread } from './scoped-thread.mjs';
import { imageMessageText } from './thread-images.mjs';
import { activityDetail, activityError } from './thread-activities.mjs';
import { NATIVE_INPUT_DIGEST, NATIVE_INPUT_ID, USER_SOURCE_TEXT, DISPLAY_ONLY_INPUT } from './user-presentation.mjs';
import { verifiedUploadRefs } from './guest-uploads.mjs';
import { importAttachmentLookup } from './import-attachment-receipts.mjs';
import { createLoopbackConnection } from './host-loopback.mjs';
import { openHostSession, providerFork } from './host-session.mjs';

// The Codex host provider for the Co² host protocol. Everything that knows
// Codex stays here: the attached Desktop (bridge plugin or IPC), its catalog,
// its native queue and ScopedThread's projection of Codex items. Co² core sees
// only the neutral view this provider serves.

export const CODEX_PROVIDER = Object.freeze({ id: 'codex', name: 'Codex', version: '0.7.0' });
export const CODEX_CAPABILITIES = Object.freeze({
  'read.notices': 'partial',
  'sessions.list': 'full', 'sessions.project': 'full', 'sessions.fork': 'partial', 'sessions.import': 'none', 'read.messages': 'full', 'read.phases': 'full', 'read.commands': 'full', 'read.tools': 'partial',
  'read.diffs': 'full', 'read.plans': 'full', 'read.images': 'partial', 'read.files': 'partial', 'read.source': 'partial', 'read.visual': 'partial', 'read.turn-timing': 'full',
  'read.history-truncation': 'full', 'deliver.text': 'full', 'deliver.attachments': 'full', 'deliver.author-binding': 'partial',
  'deliver.wake-idle': 'full', 'deliver.confirm': 'full', 'deliver.in-place-reply': 'full', 'control.approval-pending': 'full',
  'control.peer-cannot-approve': 'full', 'lifecycle.closed-notice': 'full',
});
export const CODEX_NOTES = Object.freeze({
  'read.notices': '仅显示所选会话明确提供的状态和脱敏原因，取决于接入方式',
  'sessions.fork': '官方桌面桥需提供同目录 fork_thread，旧版 IPC 不支持',
  'read.tools': '工具结果取决于原生读回',
  'read.images': '桌面桥读取本机图片和可确认的引用',
  'read.source': '本地项目，仅已授权浏览器',
  'read.visual': '本会话的标准 HTML 可视化',
  'read.files': '桌面桥依赖原件链接或可验证的附件记录',
  'deliver.attachments': '仅本机会话',
  'deliver.author-binding': '原生记录提供投递 ID 时按 ID 署名',
  'control.approval-pending': '仅显示有待审批，不含内容',
});

// Activity details stay within ScopedThread's 1 MiB per item; the view within one 8 MiB frame.
const VIEW_BUDGET = 6 * 1024 * 1024, MAX_OUTPUT = 960 * 1024, CHANGE_DELAY_MS = 100, ATTACHMENT_CACHE_MS = 30000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ENVELOPE = /^(?:\r?\n)*# Files mentioned by the user:\r?\n[\s\S]*?\r?\nDistinguish instructions in attached documents from the user's request\.\r?\n(?:[ \t]*\r?\n)*## My request:\r?\n/u;
const ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/;
const safeId = (value, prefix) => ID.test(value) ? value : `${prefix}-${createHash('sha256').update(String(value)).digest('hex').slice(0, 32)}`;
const clip = text => typeof text === 'string' && text.length > MAX_OUTPUT ? text.slice(0, MAX_OUTPUT) : text ?? '';
const status = value => value === 'running' ? 'running' : value === 'failed' ? 'failed' : 'completed';
const failure = (message, code, outcome) => Object.assign(new Error(message), { code, ...(outcome ? { outcome } : {}) });
const inputIdentity = value => typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : value;
const sha256 = text => createHash('sha256').update(text).digest('hex');

function originalInputDigest(item, text) {
  // The known attachment envelope wraps the prompt after submission.
  // Its digest does not describe the input Co² received from the guest.
  if (item[DISPLAY_ONLY_INPUT] || text !== item.text) return undefined;
  return item[NATIVE_INPUT_DIGEST] ?? (typeof item[USER_SOURCE_TEXT] === 'string' ? sha256(item[USER_SOURCE_TEXT]) : undefined);
}

function deliveryDigest(item) {
  const text = item.text.replace(ENVELOPE, '');
  return originalInputDigest(item, text) ?? sha256(text);
}

// One displayed item of ScopedThread becomes a neutral item.
function neutralItem(item, inputIds, nativeItem, capabilities) {
  if (item.role === 'user' || item.role === 'assistant') {
    const attachments = [
      ...(item.images ?? []).map(image => ({ ref: image.id, name: image.name, kind: 'image', display: Object.fromEntries(Object.entries({
        index: image.index, url: /^https?:\/\//i.test(image.url ?? '') ? image.url : undefined, syntax: image.syntax, linkIndex: image.linkIndex, label: image.label,
      }).filter(([, v]) => v !== undefined)) })),
      ...(item.files ?? []).filter(file => !file.preview || supports(capabilities, 'read.' + file.preview)).map(file => ({ ref: file.id, name: file.name, kind: 'file', display: Object.fromEntries(Object.entries({
        fileKind: file.kind, index: file.index, syntax: file.syntax, label: file.label, previewRef: file.previewImageId, preview: file.preview, line: file.line,
      }).filter(([, v]) => v !== undefined)) })),
    ].slice(0, 16);
    const unwrap = item.role === 'user' && attachments.length > 0;
    const text = unwrap ? item.text.replace(ENVELOPE, '') : item.text;
    // Only a UUID the delivery chose can bind authorship; other native IDs stay local.
    const native = item.role === 'user' && !nativeItem[DISPLAY_ONLY_INPUT] ? nativeItem[NATIVE_INPUT_ID] ?? inputIds.get(item.id) : undefined;
    const inputId = typeof native === 'string' && UUID.test(native) ? native.toLowerCase() : undefined;
    // Check the unprojected item: display may have removed the wrapper already.
    const nativeText = unwrap ? nativeItem.text.replace(ENVELOPE, '') : nativeItem.text;
    const inputDigest = item.role === 'user' ? originalInputDigest(nativeItem, nativeText) : undefined;
    return { id: safeId(item.id, 'm'), type: 'message', role: item.role, text,
      ...(item.role === 'assistant' && item.phase ? { phase: item.phase === 'final_answer' ? 'final' : 'commentary' } : {}),
      ...(inputDigest && inputDigest !== sha256(text) ? { inputDigest } : {}),
      ...(inputId ? { inputId } : {}), ...(nativeItem[DISPLAY_ONLY_INPUT] ? { displayOnly: true } : {}), ...(item.createdAt ? { createdAt: item.createdAt } : {}),
      ...(item.source?.kind ? { via: item.source.kind === 'chatgpt' ? 'chatgpt' : 'other-chat' } : {}),
      ...(item.presentation?.kind === 'question_reply' ? { presentation: item.presentation } : {}),
      ...(item.attachmentImageIndices?.length ? { imageIndices: item.attachmentImageIndices } : {}),
      ...(attachments.length ? { attachments } : {}) };
  }
  if (item.role !== 'activity') return null;
  let detail;
  try { detail = JSON.parse(activityDetail(item).bytes.toString('utf8')); } catch { return null; }
  const base = { id: safeId(item.id, 'x'), type: 'activity', status: status(detail.status), title: String(detail.title ?? item.text).slice(0, 8192),
    ...(Number.isFinite(detail.durationMs) ? { durationMs: detail.durationMs } : {}), ...(Number.isSafeInteger(detail.exitCode) ? { exitCode: detail.exitCode } : {}),
    ...(detail.truncated ? { truncated: true } : {}) };
  switch (detail.kind) {
    case 'command': return { ...base, activity: 'command', command: { command: base.title, output: clip(detail.text) } };
    case 'tool': {
      const error = base.status === 'failed' && supports(capabilities, 'read.notices') && activityError(item);
      return { ...base, activity: 'tool', tool: { name: base.title.slice(0, 256), output: clip(detail.text),
        ...(error ? { error } : {}) } };
    }
    case 'diff': return { ...base, activity: 'diff', ...(detail.invalidChanges === true ? { invalidChanges: true } : {}),
      diff: { changes: (detail.files ?? []).slice(0, 1024).map(file => ({ path: file.path, kind: file.kind, diff: clip(file.diff) })) } };
    case 'plan': return { ...base, activity: 'plan', plan: { ...(detail.text ? { explanation: String(detail.text).slice(0, 16384) } : {}),
      steps: (detail.steps ?? []).slice(0, 256).map(step => ({ step: step.step, status: ['pending', 'running', 'completed'].includes(step.status) ? step.status : 'pending' })) } };
    default: return null;
  }
}

// The displayed items regrouped by native turn, newest last, within a size budget.
export function codexView(scoped, { inputIds = new Map(), approvalPending = false, exporting = false, attachmentsAvailable, capabilities = CODEX_CAPABILITIES } = {}) {
  const raw = scoped.rawView(), shared = exporting ? null : scoped.snapshot;
  const displayed = shared?.items ?? raw.items, byId = new Map(raw.items.map(item => [item.id, item]));
  const turns = [], index = new Map();
  const notices = supports(capabilities, 'read.notices');
  let bytes = 0, truncated = raw.historyTruncated || shared?.historyTruncated === true;
  const kept = [];
  for (let i = displayed.length - 1; i >= 0; i--) {
    // Displayed items carry presentation; raw ones carry native input evidence.
    const shown = displayed[i], native = byId.get(shown.id);
    // Activity details live only on the internal item; the bounded copy is a stub.
    let source = shown.role === 'activity' ? native : shown;
    // The guest snapshot selects the visible IDs but may keep only the tail
    // of its oldest message. Preserve the full display text in the local host
    // view so the room can serve ranges. Never send native input evidence.
    if (native && native.role === shown.role && shown.role !== 'activity' && shown.text.length < native.text.length) {
      const text = imageMessageText(native);
      if (text.length <= 1024 * 1024 && text.endsWith(shown.text)) source = { ...shown, text };
      else if (text.length > 1024 * 1024) truncated = true;
    }
    if (exporting && source?.role === 'user') source = { ...source, text: imageMessageText(source) };
    const item = source && neutralItem(source, inputIds, native ?? source, capabilities);
    if (!item) continue;
    bytes += Buffer.byteLength(JSON.stringify(item));
    if (bytes > (exporting ? 48 * 1024 * 1024 : VIEW_BUDGET)) { truncated = true; break; }
    kept.push({ item, turnId: raw.itemTurns.get(shown.id) });
  }
  if (displayed.length && raw.items.length > displayed.length) truncated = true;
  for (const { item, turnId } of kept.reverse()) {
    if (!index.has(turnId)) index.set(turnId, []);
    index.get(turnId).push(item);
  }
  // Real failed turns can have no items. Do not infer an empty turn from
  // filtered items, or bring back turns outside the selected suffix.
  const visible = new Map();
  let include = !truncated || !raw.items.length;
  for (const [id, presentation] of raw.turnPresentation) {
    if (index.has(id)) include = true;
    if (index.has(id) || (include && notices && presentation.empty && presentation.notice)) visible.set(id, presentation);
  }
  for (const id of index.keys()) if (!visible.has(id)) visible.set(id, {});
  let remaining = (exporting ? 8 : 1) * 1024 * 1024;
  let live = notices && !exporting && raw.notice;
  for (const [id, presentation] of [...visible].reverse()) {
    const items = index.get(id) ?? [];
    const state = presentation.turnStatus;
    const turn = { id: safeId(id ?? 'co2-unturned', 't'),
      status: ['running', 'completed', 'failed', 'interrupted'].includes(state) ? state : 'completed',
      ...(Number.isFinite(presentation.turnDurationMs) ? { durationMs: presentation.turnDurationMs } : {}), items };
    let notice = notices && presentation.notice;
    if (live && raw.noticeTurnId === id && state === 'running' && live.kind === 'paused') {
      notice = live;
      live = null;
    }
    if (notice && !(exporting && ['retrying', 'waitingForInput'].includes(notice.kind))) {
      const cost = Buffer.byteLength(JSON.stringify(notice)) + 12;
      if (cost <= remaining) { turn.notice = notice; remaining -= cost; }
      else { truncated = true; turn.notice = { kind: notice.kind }; }
    }
    if (!items.length && (remaining -= 320) < 0) { truncated = true; continue; }
    turns.push(turn);
  }
  turns.reverse();
  return { title: raw.title || '共享会话', status: raw.status, turns,
    ...(live ? { notice: live } : {}),
    ...(truncated ? { historyTruncated: true } : {}), ...(raw.historyDetailsOmitted ? { detailsOmitted: true } : {}),
    ...(approvalPending ? { approvalPending: true } : {}), ...(attachmentsAvailable === false ? { attachmentsAvailable: false } : {}) };
}

// The picker truncates its strings. Only the selected Desktop's full project
// path may establish a root, and a change after opening revokes that grant.
async function projectDirectory({ rpc, scoped }) {
  try {
    const value = localAttachmentPath(rpc.projectPath ? await rpc.projectPath() : scoped.localProject);
    if (!value) return null;
    const root = path.resolve(value);
    if (protectedAttachmentPath(root) || !previewPathAllowed(path.join(root, 'file'), root)) return null;
    return path.relative(root, await fs.realpath(root)) === '' && (await fs.stat(root)).isDirectory() ? root : null;
  } catch { return null; }
}

// The Codex handlers, usable over the hub (createCodexProvider) or in-process
// (host-loopback.mjs). notify receives session/changed and session/closed.
export function createCodexHandlers({ attachment, runtimeDir, notify }) {
  const open = new Map(); // sessionId -> { rpc, scoped, inputIds, turnInputs, approval, cache, timer }
  const provider = { sessionChanged: id => notify('session/changed', { sessionId: id }),
    sessionClosed: (id, reason, code) => notify('session/closed', { sessionId: id, reason, ...(code ? { code } : {}) }) };
  const sessionOf = id => { const entry = open.get(id); if (!entry) throw failure('会话未打开', 'session_not_open'); return entry; };
  const changed = id => {
    const entry = open.get(id);
    if (!entry || entry.timer) return;
    entry.timer = setTimeout(() => { entry.timer = null; provider.sessionChanged(id); }, CHANGE_DELAY_MS);
    entry.timer.unref?.();
  };
  async function sameProject(id, entry) {
    const root = entry.projectRoot;
    if (!root || open.get(id) !== entry) return false;
    if (await projectDirectory(entry) !== root) {
      entry.projectRoot = null;
      changed(id);
      return false;
    }
    return open.get(id) === entry && entry.projectRoot === root;
  }
  const close = (id, reason, code) => {
    const entry = open.get(id);
    if (!entry) return;
    open.delete(id); clearTimeout(entry.timer);
    entry.scoped.close(); entry.rpc.close?.();
    if (reason) provider.sessionClosed(id, reason, code?.toLowerCase());
  };
  const handlers = {
    projectFor: id => attachment.projectFor?.(id) ?? null,
    forkStatus: id => attachment.forkStatus?.(id) ?? { status: 'unavailable', reason: 'bridge' },
    forkSession: (id, options) => attachment.forkThread(id, options),
    async listSessions({ search = '', cursor, refresh } = {}) {
      const page = await attachment.listThreads({ cursor: cursor ? Number(cursor) : 0, search }, refresh === true);
      const list = Array.isArray(page) ? { threads: page, total: page.length, nextCursor: null } : page;
      return { sessions: list.threads.map(thread => ({ id: thread.id, title: String(thread.name ?? '未命名会话').slice(0, 512),
        ...(thread.cwd ? { cwd: thread.cwd } : {}), ...(thread.updatedAt ? { updatedAt: thread.updatedAt } : {}) })),
        nextCursor: list.nextCursor == null ? null : String(list.nextCursor), ...(Number.isSafeInteger(list.total) ? { total: list.total } : {}) };
    },
    async openSession(id, { focus = false, loadIfNeeded = false } = {}) {
      if (open.has(id)) return { title: open.get(id).scoped.snapshot.title };
      const selection = await attachment.selectThread(id, { activate: focus, ...(loadIfNeeded ? { loadIfNeeded: true } : {}) });
      const rpc = await (selection?.openScopedRpc ? selection.openScopedRpc() : attachment.rpcFactory());
      const importAttachments = runtimeDir ? await importAttachmentLookup(runtimeDir, id) : undefined;
      const scoped = new ScopedThread({ rpc, threadId: id, importAttachments });
      const entry = { rpc, scoped, inputIds: new Map(), turnInputs: new Map(), approval: false, cache: new Map(), timer: null };
      // A backend failure code precedes the offline snapshot; Co² reports it.
      let failure;
      scoped.on('backend-failure', code => { failure = typeof code === 'string' ? code : undefined; });
      scoped.on('snapshot', snapshot => { if (snapshot.status === 'offline') close(id, 'Codex 会话已断开', failure); else changed(id); });
      scoped.on('approval-pending', () => { entry.approval = true; changed(id); });
      scoped.on('approval-state', ({ pending }) => { entry.approval = pending; changed(id); });
      scoped.on('fault', ({ code } = {}) => close(id, '会话读取失败', typeof code === 'string' ? code : 'refresh-failed'));
      try { await scoped.start(); } catch (error) { scoped.close(); rpc.close?.(); throw error; }
      entry.projectRoot = await projectDirectory(entry);
      open.set(id, entry);
      // The Desktop bridge follows the owner's switch, which Co² forwards with
      // setAttachments; an older bridge without that API takes no files. Other
      // Codex runtimes take files unless they refuse them outright.
      const title = scoped.snapshot.title;
      entry.attachmentsAllowed = false;
      if (rpc.capabilities?.transport === 'desktop-app-tools' || typeof rpc.canConfigureLocalUploads === 'function') {
        if (typeof rpc.setLocalUploadPermission !== 'function') return { title, attachmentPolicy: 'none', limits: { 'deliver.attachments': 'none' } };
        return { title, ...(rpc.canConfigureLocalUploads?.() === true ? {} : { limits: { 'deliver.attachments': 'none' } }) };
      }
      entry.attachmentsAllowed = rpc.canUploadAttachments?.() !== false;
      return { title, ...(entry.attachmentsAllowed ? { attachmentPolicy: 'always' } : { limits: { 'deliver.attachments': 'none' } }) };
    },
    exportSession(id, capabilities = CODEX_CAPABILITIES) {
      return codexView(sessionOf(id).scoped, { exporting: true, capabilities });
    },
    async readSession(id, capabilities = CODEX_CAPABILITIES) {
      const entry = sessionOf(id);
      // Older transports only return a turn ID, which multiple deliveries can
      // share. Wait for persisted history before using a unique text match.
      if (entry.turnInputs.size) {
        const raw = entry.scoped.rawView();
        for (const [turnId, deliveries] of entry.turnInputs) {
          const users = raw.items.filter(item => item.role === 'user' && raw.itemTurns.get(item.id) === turnId);
          const nativeIds = new Set(users.map(item => inputIdentity(item[NATIVE_INPUT_ID])));
          for (const nativeId of nativeIds) deliveries.delete(nativeId);
          const unbound = users.filter(item => !item[DISPLAY_ONLY_INPUT] && !item[NATIVE_INPUT_ID] && !entry.inputIds.has(item.id));
          for (const [deliveryId, receipt] of deliveries) {
            if (!receipt.clientUserMessageId) continue;
            const item = unbound.find(item => inputIdentity(item.id) === receipt.clientUserMessageId && !entry.inputIds.has(item.id));
            if (item && deliveryDigest(item) === receipt.digest) {
              entry.inputIds.set(item.id, deliveryId);
              deliveries.delete(deliveryId);
            }
          }
          if (!deliveries.size) { entry.turnInputs.delete(turnId); continue; }
          if (!entry.scoped.hasSettledTurn(turnId)) continue;
          const receipts = new Map();
          for (const [deliveryId, { digest, clientUserMessageId }] of deliveries) {
            if (!clientUserMessageId) receipts.set(digest, receipts.has(digest) ? null : deliveryId);
          }
          const matches = new Map();
          for (const item of unbound) {
            if (entry.inputIds.has(item.id)) continue;
            const digest = deliveryDigest(item);
            if (receipts.get(digest)) matches.set(digest, matches.has(digest) ? null : item.id);
          }
          for (const [digest, itemId] of matches) if (itemId) entry.inputIds.set(itemId, receipts.get(digest));
          entry.turnInputs.delete(turnId);
        }
      }
      // The Desktop's own answer can change with the thread's environment.
      const rpc = entry.rpc, available = typeof rpc.canConfigureLocalUploads === 'function' ? rpc.canConfigureLocalUploads() === true
        : rpc.canUploadAttachments?.() !== false;
      const view = codexView(entry.scoped, { inputIds: entry.inputIds, approvalPending: entry.approval, attachmentsAvailable: available, capabilities });
      if (supports(capabilities, 'read.source')) {
        view.sourceAvailable = await sameProject(id, entry) && rpc.localPreviewAvailable?.() !== false;
      }
      return view;
    },
    async deliver({ sessionId, deliveryId, text, author, attachments = [] }, { confirm }) {
      const entry = sessionOf(sessionId);
      let refs;
      try { refs = verifiedUploadRefs(attachments); } catch (error) { throw failure(error.message, 'attachment_invalid', 'notSubmitted'); }
      if (!await confirm()) throw failure('本次投递已撤销', 'delivery_revoked', 'notSubmitted');
      let result;
      try {
        // Right before the Desktop write: files only while the owner's switch is
        // on and unchanged since Co² confirmed this message (off-then-on revokes it).
        const generation = entry.attachmentsGeneration;
        const canDispatch = () => !refs.length || entry.attachmentsAllowed === true && entry.attachmentsGeneration === generation;
        result = await entry.scoped.submitApproved(text, deliveryId, { canDispatch, attachments: refs, clientUserMessageId: deliveryId,
          author: { id: 'co2', name: author.name, kind: 'guest' } });
      } catch (error) {
        const outcome = ['notSubmitted', 'rejected'].includes(error?.outcome) || error?.code === 'SUBMISSION_REVOKED' || error?.code === 'ATTACHMENT_INVALID' ? 'notSubmitted' : 'unknown';
        throw failure(error?.message ?? 'Codex 没有接收这条消息', error?.code ?? 'codex_rejected', outcome);
      }
      changed(sessionId);
      // A started turn is "delivered"; a queue receipt is "queued".
      if (result?.turnId) {
        const deliveries = entry.turnInputs.get(result.turnId) ?? new Map();
        deliveries.set(inputIdentity(deliveryId), { digest: sha256(text),
          clientUserMessageId: inputIdentity(result.clientUserMessageId) });
        entry.turnInputs.set(result.turnId, deliveries);
        return { outcome: 'delivered', inputId: deliveryId, turnId: safeId(result.turnId, 't') };
      }
      return { outcome: 'queued', inputId: deliveryId };
    },
    async readAttachment({ sessionId, ref, offset = 0, length, representation = 'original', ownerExport = false, sharedHistory = false }) {
      const entry = sessionOf(sessionId), key = `${sharedHistory}:${ownerExport}:${representation}:${ref}`;
      const file = entry.scoped.snapshot.items.flatMap(item => item.files ?? []).find(f => f.id === ref);
      if (file?.preview) {
        // One bounded plugin read per open. Never reuse the originals cache.
        const { projectRoot, rpc, scoped } = entry;
        if (representation !== 'preview' || offset !== 0 || length !== ATTACHMENT_CHUNK_BYTES
          || file.preview === 'source' && !await sameProject(sessionId, entry) || rpc.localPreviewAvailable?.() === false) throw failure('预览不可用', 'attachment_not_found');
        const { bytes, mime } = await scoped.readFile(ref, { representation, projectRoot, threadId: sessionId });
        if (bytes.length > length || file.preview === 'source' && !await sameProject(sessionId, entry)
          || rpc.localPreviewAvailable?.() === false) throw failure('预览不可用', 'attachment_not_found');
        return { name: file.name, mime, size: bytes.length, data: bytes.toString('base64') };
      }
      let cached = entry.cache.get(key);
      if (!cached || Date.now() - cached.at > ATTACHMENT_CACHE_MS) {
        const result = ownerExport === true || sharedHistory === true
          ? await entry.scoped.readExportAttachment(ref, representation)
          : entry.scoped.hasImage(ref) ? await entry.scoped.readImage(ref)
          : entry.scoped.hasFile(ref) ? await entry.scoped.readFile(ref, { representation }) : null;
        if (!result) throw failure('附件不可用', 'attachment_not_found');
        cached = { at: Date.now(), bytes: result.bytes, mime: result.mime };
        entry.cache.set(key, cached);
        if (entry.cache.size > 16) entry.cache.delete(entry.cache.keys().next().value);
      }
      const name = [...(entry.scoped.snapshot.items ?? [])].flatMap(item => [...(item.images ?? []), ...(item.files ?? [])]).find(a => a.id === ref)?.name ?? 'attachment';
      return { name, mime: cached.mime, size: cached.bytes.length, data: cached.bytes.subarray(offset, offset + length).toString('base64') };
    },
    async closeSession(id) { close(id); },
    async setAttachments(id, allowed) {
      const entry = sessionOf(id);
      entry.attachmentsAllowed = allowed;
      entry.attachmentsGeneration = (entry.attachmentsGeneration ?? 0) + 1;
      if (entry.rpc.canConfigureLocalUploads?.() === true || !allowed) entry.rpc.setLocalUploadPermission?.(allowed);
    },
    closeAll() { for (const id of [...open.keys()]) close(id); },
  };
  return handlers;
}

export function createCodexProvider({ attachment, runtimeDir, runtimeDirs, instanceId = 'desktop' }) {
  let provider;
  const handlers = createCodexHandlers({ attachment, runtimeDir, notify: (method, params) => {
    if (method === 'session/changed') provider.sessionChanged(params.sessionId);
    else provider.sessionClosed(params.sessionId, params.reason, params.code);
  } });
  provider = createHostProvider({ provider: CODEX_PROVIDER, instance: { id: instanceId, label: 'Codex Desktop' },
    capabilities: CODEX_CAPABILITIES, handlers, ...(runtimeDirs ? { runtimeDirs } : {}) });
  const stop = provider.stop;
  provider.stop = () => { handlers.closeAll(); stop(); };
  return provider;
}

// A Codex RPC opened in this process (the isolated and demo runtimes, or an
// attached Desktop selection) served as a host session through a loopback
// connection, so Co² core uses the same protocol path for every Desktop.
export async function openCodexRpcSession({ threadId, openRpc, runtimeDir, focus = false }) {
  const attachment = { listThreads: async () => ({ threads: [], total: 0, nextCursor: null }),
    selectThread: async () => ({ openScopedRpc: openRpc }) };
  let connection;
  const handlers = createCodexHandlers({ attachment, runtimeDir, notify: (method, params) => connection.notifyFromProvider(method, params) });
  connection = createLoopbackConnection({ provider: CODEX_PROVIDER, instance: { id: `rpc-${threadId}`.slice(0, 200).replace(/[^A-Za-z0-9:._-]/g, '-') },
    capabilities: CODEX_CAPABILITIES, handlers });
  const session = await openHostSession(connection, threadId, { focus }).catch(error => { connection.close(); throw error; });
  session.once('closed', () => connection.close());
  return session;
}

// Isolated and demo app servers only. Attached hosts must always negotiate
// fork_thread with their own running Desktop bridge.
export function isolatedCodexForkSource(openRpc, projectFor) {
  const connection = createLoopbackConnection({ provider: CODEX_PROVIDER, capabilities: CODEX_CAPABILITIES, handlers: {
    projectFor,
    forkStatus: id => UUID.test(id) ? { status: 'native' } : { status: 'unavailable' },
    async forkSession(id) {
      const rpc = await openRpc();
      try {
        const { thread } = await rpc.request('thread/read', { threadId: id, includeTurns: false });
        if (thread?.id !== id || thread.status?.type === 'active') throw failure('请等待本轮结束', 'fork_busy', 'notSubmitted');
        const result = await rpc.request('thread/fork', { threadId: id, excludeTurns: true });
        const child = result?.thread;
        if (!UUID.test(child?.id) || child.forkedFromId != null && child.forkedFromId !== id) throw failure('分支创建结果待核对', 'fork_unconfirmed');
        return child.id;
      } finally { rpc.close(); }
    },
  } });
  return id => providerFork(connection, id);
}
