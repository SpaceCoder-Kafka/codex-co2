import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { projectActivity } from './thread-activities.mjs';
import { nativeTurnNotice } from './codex-notices.mjs';
import { imageInputParts } from './thread-images.mjs';
import { normalizeDesktopQueueInput } from './desktop-queue.mjs';
import { delegatedUserIntent, NATIVE_INPUT_DIGEST, NATIVE_INPUT_ID } from './user-presentation.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 512
  && !/[\u0000-\u001f\u007f]/u.test(value);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const only = (value, keys) => record(value) && Object.keys(value).every(key => keys.includes(key));
const failure = (message, code = 'DESKTOP_APP_INCOMPATIBLE') => Object.assign(new Error(message), { code });
const localCodexTarget = Symbol('local Desktop Codex thread');
const MAX_PAGES = 256, MAX_HISTORY_BYTES = 16 * 1024 * 1024;
const RETRYABLE_READ_ERRORS = new Set([
  'desktop_read_timeout', 'desktop_request_timeout', 'desktop_ipc_closed', 'desktop_ipc_unavailable',
]);
const HISTORY_READ_ERRORS = new Set(['DESKTOP_APP_READ_CURSOR_INVALID', 'DESKTOP_APP_READ_HISTORY_INCOMPLETE']);

export const desktopAppCapabilities = Object.freeze({
  transport: 'desktop-app-tools', updates: 'polling', uploads: true,
  submission: 'native-queue', clientMessageId: true, authorBinding: false,
  historicalAttachments: 'partial', toolOutputMaxChars: 20000,
  singleTurnResponseMaxBytes: 1024 * 1024,
});

function connected(bridge) {
  return bridge.connected === true || bridge.connected === undefined && bridge.ready === true;
}

function waitConnected(bridge) {
  if (typeof bridge.waitConnected === 'function') return bridge.waitConnected({ timeoutMs: process.platform === 'win32' ? 60000 : 30000 });
  if (connected(bridge)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const clean = () => { clearTimeout(timer); bridge.off('connected', ready); bridge.off('ready', ready); bridge.off('closed', gone); };
    const ready = () => { if (connected(bridge)) { clean(); resolve(); } };
    const gone = () => { clean(); reject(failure('Codex 桥接已关闭', 'DESKTOP_APP_DISCONNECTED')); };
    const timer = setTimeout(() => { clean(); reject(failure('Codex 桥接连接超时，请重新连接', 'DESKTOP_APP_DISCONNECTED')); }, 20000);
    bridge.on('connected', ready); bridge.on('ready', ready); bridge.once('closed', gone);
    ready();
  });
}

const isOutput = value => record(value) && typeof value.text === 'string' && typeof value.truncated === 'boolean';
// Desktop can successfully return an item summary instead of its normal body
// when the page exceeds its byte budget. Keep the verified page without
// treating its preview as a complete message or an attachment/import receipt.
const isItemSummary = value => only(value, ['id', 'type', 'truncated', 'preview'])
  && identifier(value.id) && value.truncated === true
  && (value.preview === undefined || typeof value.preview === 'string')
  && ['userMessage', 'agentMessage', 'functionCallOutput', 'commandExecution', 'fileChange',
    'mcpToolCall', 'dynamicToolCall', 'plan'].includes(value.type);
const isAssistantText = value => only(value, ['text', 'truncated', 'originalChars'])
  && typeof value.text === 'string' && typeof value.truncated === 'boolean'
  && (value.originalChars === undefined || Number.isSafeInteger(value.originalChars) && value.originalChars >= value.text.length);

function output(value) {
  if (value === undefined || value === null) return { text: '', truncated: false };
  if (!isOutput(value)) {
    throw failure('Codex 返回了不兼容的工具输出');
  }
  return { text: value.text, truncated: value.truncated };
}

function projectItem(raw, threadId, uploadHistory, onMessageFormat) {
  if (!record(raw) || !identifier(raw.id)) return null;
  if (raw.type === 'userMessage') {
    if (isItemSummary(raw)) {
      onMessageFormat({ event: 'desktop-message-format', code: 'DESKTOP_APP_MESSAGE_SUMMARY',
        itemType: 'userMessage', fallback: 'placeholder' }, true);
      // A native preview is not the submitted input. Display a fixed marker
      // without restoring attachments, author identity or receipt evidence.
      return { id: raw.id, type: raw.type, content: [{ type: 'text', text: '格式不支持' }], displayOnly: true };
    }
    if (!Array.isArray(raw.content)) throw failure('Codex 返回了不兼容的消息正文');
    const text = [];
    let displayOnly = false;
    for (const part of raw.content) {
      if (part?.type !== 'text') continue;
      if (!Object.hasOwn(part, 'codexDelegation')) {
        if (typeof part.text === 'string') text.push({ type: 'text', text: part.text });
        continue;
      }
      // Desktop has already parsed this delivery. Show its input without
      // using the surrounding transport text or origin metadata.
      displayOnly = true;
      const delegation = part.codexDelegation;
      if (!record(delegation) || typeof delegation.input !== 'string'
        || Buffer.byteLength(delegation.input) > desktopAppCapabilities.singleTurnResponseMaxBytes || !delegation.input.trim()) continue;
      text.push({ type: 'text', text: delegation.input });
    }
    const singleOrdinaryText = !displayOnly && text.length === 1;
    // Read the original plain input from the native user item. This can rule
    // out a different queued input, but it cannot link two identical inputs.
    const plainInput = raw.content.length === 1 && singleOrdinaryText;
    // The Desktop tools API supplies local images, while ordinary file
    // references come from Co²'s own scoped upload and import receipts.
    const files = singleOrdinaryText ? uploadHistory?.filesFor(threadId, text[0].text) ?? [] : [];
    const images = imageInputParts(raw.content.filter(part => part?.type === 'localImage'));
    // The queue can inline an uploaded image. read_thread omits those bytes,
    // while Co² still has the image the visitor actually submitted.
    const nativePaths = new Set(images.map(image => image.path));
    const restoredImages = imageInputParts(files.filter(file => !nativePaths.has(file.path))
      .map(file => ({ type: 'localImage', path: file.path })));
    const content = [...text, ...images, ...restoredImages, ...files];
    if (displayOnly && content.length === 0) return null;
    return { id: raw.id, type: raw.type, content, ...(displayOnly ? { displayOnly: true } : {}),
      ...(plainInput ? { [NATIVE_INPUT_DIGEST]: createHash('sha256').update(text[0].text).digest('hex') } : {}),
      ...(!displayOnly && typeof raw.clientId === 'string' && UUID.test(raw.clientId) ? { [NATIVE_INPUT_ID]: raw.clientId } : {}) };
  }
  if (raw.type === 'agentMessage') {
    let text = raw.text;
    const displayOnly = isAssistantText(text) && text.truncated;
    if (typeof text !== 'string') {
      const supportedText = isAssistantText(text);
      const incomplete = !supportedText || text.truncated;
      text = supportedText ? text.text + (incomplete ? '\n\n（正文不完整）' : '') : '格式不支持';
      onMessageFormat({ event: 'desktop-message-format',
        code: isItemSummary(raw) ? 'DESKTOP_APP_MESSAGE_SUMMARY' : 'DESKTOP_APP_ASSISTANT_BODY_UNSUPPORTED',
        itemType: 'agentMessage', fallback: supportedText ? 'text' : 'placeholder' }, incomplete);
    }
    return { id: raw.id, type: raw.type, text, ...(displayOnly ? { displayOnly: true } : {}),
      ...(['commentary', 'final_answer'].includes(raw.phase) ? { phase: raw.phase } : {}) };
  }
  if (isItemSummary(raw)) {
    // Tool summaries do not establish a tool name, result or completion state.
    onMessageFormat({ event: 'desktop-message-format', code: 'DESKTOP_APP_MESSAGE_SUMMARY',
      itemType: raw.type, fallback: 'omitted' }, true);
    return null;
  }
  if (raw.type === 'functionCallOutput') {
    const result = output(raw.output);
    const native = { id: raw.id, type: raw.type, name: raw.name, namespace: raw.namespace,
      output: result.text, activityTruncated: result.truncated };
    const intent = !result.truncated && delegatedUserIntent(native);
    if (intent) return { id: raw.id, type: 'userMessage', content: [{ type: 'text', text: intent.text }], source: intent.source, displayOnly: true };
    // Incomplete delegation envelopes may contain other conversation IDs.
    if (result.text.includes('<codex_delegation')) return null;
    return projectActivity(native);
  }
  if (raw.type === 'commandExecution') {
    const result = output(raw.output);
    return projectActivity({ ...raw, aggregatedOutput: result.text,
      activityTruncated: result.truncated || raw.commandTruncated === true });
  }
  if (raw.type === 'fileChange') {
    const nativeChanges = Array.isArray(raw.changes) ? raw.changes : null;
    let invalidChanges = nativeChanges === null, truncated = false;
    const changes = [];
    for (const change of nativeChanges ?? []) {
      if (!record(change) || typeof change.path !== 'string' || !change.path
        || !['add', 'delete', 'update'].includes(typeof change.kind === 'string' ? change.kind : change.kind?.type)
        || (change.diff != null && !isOutput(change.diff))) {
        invalidChanges = true;
        continue;
      }
      const result = output(change.diff);
      truncated ||= result.truncated || change.diff == null;
      changes.push({ path: change.path, kind: change.kind, diff: result.text });
    }
    return projectActivity({ id: raw.id, type: raw.type, status: raw.status, changes, invalidChanges, activityTruncated: truncated });
  }
  if (['mcpToolCall', 'dynamicToolCall', 'plan'].includes(raw.type)) {
    // No argument previews, child-agent contents or reasoning are forwarded.
    return projectActivity({ id: raw.id, type: raw.type, server: raw.server, tool: raw.tool,
      status: raw.status, success: raw.success, durationMs: raw.durationMs, text: raw.text, error: raw.error,
      ...(raw.type === 'dynamicToolCall' && raw.success === false ? { contentItems: raw.contentItems } : {}),
      ...(raw.type === 'mcpToolCall' && raw.result?.isError === true ? { result: raw.result } : {}),
      activityTruncated: raw.argumentsPreview?.truncated === true });
  }
  return null;
}

function pageThread(page, threadId) {
  if (page?.schemaVersion !== 1 || page.thread?.id !== threadId || page.thread?.hostId !== 'local'
    || page.page?.order !== 'newest_first' || typeof page.page?.hasMore !== 'boolean'
    || !(page.page.nextCursor === null || identifier(page.page.nextCursor)) || !Array.isArray(page.turns)
    || page.page.hasMore !== (page.page.nextCursor !== null)) throw failure('Codex 返回了不兼容的会话分页');
  const status = page.thread.status;
  if (!record(status) || !['active', 'idle', 'notLoaded', 'systemError'].includes(status.type)
    || status.type === 'active' && (!Array.isArray(status.activeFlags) || !status.activeFlags.every(identifier))) {
    throw failure('Codex 返回了不兼容的会话状态');
  }
  // Current read_thread pages identify local Codex threads without reporting
  // mode or environments. Honor explicit incompatibilities when provided.
  const { kind, mode, environments } = page.thread;
  const localCandidate = kind === 'codex' && (mode === undefined || mode === 'local')
    && (environments === undefined || Array.isArray(environments) && environments.every(env => env?.environmentId === 'local'));
  const title = typeof page.thread.title === 'string' && page.thread.title.trim() ? page.thread.title : threadId;
  return { [localCodexTarget]: localCandidate, id: threadId, name: title,
    status: status.type === 'active' ? { type: 'active', activeFlags: [...status.activeFlags] } : { type: status.type } };
}

async function readThread(bridge, threadId, isCurrent, uploadHistory, onDiagnostic, allowRecentHistory = false) {
  let cursor, thread, pageCount = 0, bytes = 0, atLimit = false, historyTruncated = false, historyDetailsOmitted = false;
  let stopHistoryPaging = false;
  const cursors = new Set(), turns = new Map(), itemTurns = new Map();
  const checkConnection = () => {
    if (!isCurrent()) throw failure('Codex 桥接已断开', 'DESKTOP_APP_DISCONNECTED');
  };
  const validateItemCursor = value => {
    if (value != null && (typeof value !== 'string' || value.length === 0 || value.length > 8192)) {
      throw failure('Codex 返回了不兼容的消息分页游标');
    }
  };
  const fetchPage = async (base, attempts) => {
    pageCount++;
    for (const options of attempts) {
      checkConnection();
      try {
        const page = await bridge.readPage(threadId, { includeTurns: true, ...base, ...options });
        checkConnection();
        let rawItems;
        if (base.itemCursor !== undefined) {
          if (page?.threadId !== threadId || page?.turnId !== base.turnId || !Array.isArray(page.items)
            || !Object.hasOwn(page, 'nextItemCursor')) throw failure('Codex 返回了不兼容的消息分页');
          validateItemCursor(page.nextItemCursor);
          rawItems = page.items;
        } else {
          pageThread(page, threadId);
          rawItems = page.turns.flatMap(turn => Array.isArray(turn?.items) ? turn.items : []);
        }
        const detailsOmitted = !options.includeOutputs;
        const summaries = rawItems.filter(isItemSummary);
        if (summaries.length) {
          // A verified summary page is already usable. Optional completion
          // reads must not discard its messages if Desktop cannot serve more.
          stopHistoryPaging = true;
          historyTruncated ||= base.itemCursor !== undefined ? page.nextItemCursor != null
            : page.page.hasMore || page.turns.some(turn => turn?.nextItemCursor != null);
          historyDetailsOmitted ||= summaries.some(item => !['userMessage', 'agentMessage'].includes(item.type));
        }
        historyDetailsOmitted ||= detailsOmitted;
        return { page, detailsOmitted };
      } catch (error) {
        onDiagnostic({ event: 'desktop-read-attempt', code: error?.code,
          phase: base.itemCursor === undefined ? 'turn-page' : 'item-page',
          ...(options.turnLimit === undefined ? {} : { turnLimit: options.turnLimit }),
          ...(options.itemLimit === undefined ? {} : { itemLimit: options.itemLimit }),
          includeOutputs: options.includeOutputs === true });
        if (error?.code !== 'DESKTOP_APP_RESPONSE_TOO_LARGE') throw error;
      }
    }
    throw failure('这条会话的消息或回合在缩小分页并省略执行细节后仍超过读取上限，当前 Codex 接口无法完整读取', 'DESKTOP_APP_TURN_TOO_LARGE');
  };
  const projectItems = (rawItems, detailsOmitted) => {
    const items = rawItems.map(item => projectItem(item, threadId, uploadHistory, (event, incomplete) => {
      if (['userMessage', 'agentMessage'].includes(event.itemType)) historyTruncated ||= incomplete;
      onDiagnostic(event);
    })).filter(Boolean);
    if (detailsOmitted) for (const item of items) {
      if (!['userMessage', 'agentMessage'].includes(item.type)) item.activityTruncated = true;
    }
    return items;
  };
  const retainRecentHistory = error => {
    if (!allowRecentHistory || !HISTORY_READ_ERRORS.has(error?.code)) return false;
    atLimit = true; historyTruncated = true;
    onDiagnostic({ event: 'desktop-read-recovery', code: error.code, recovery: 'recent-history' });
    return true;
  };
  while (pageCount < MAX_PAGES) {
    let fetched;
    try {
      fetched = await fetchPage(cursor ? { cursor } : {}, [
        { turnLimit: 10, includeOutputs: true, maxOutputCharsPerItem: 20000 },
        { turnLimit: 1, itemLimit: 1, includeOutputs: true, maxOutputCharsPerItem: 20000 },
        { turnLimit: 1, itemLimit: 1, includeOutputs: false, maxOutputCharsPerItem: 0 },
      ]);
    } catch (error) {
      if (turns.size && retainRecentHistory(error)) break;
      throw error;
    }
    const { page, detailsOmitted } = fetched;
    const meta = pageThread(page, threadId);
    thread ??= meta;
    if (!meta[localCodexTarget]) thread[localCodexTarget] = false;
    for (const raw of page.turns) {
      if (!identifier(raw?.id) || typeof raw.status !== 'string' || !Array.isArray(raw.items)) throw failure('Codex 返回了不兼容的回合');
      validateItemCursor(raw.nextItemCursor);
      // Pagination may overlap while a turn is updated. The newest page wins.
      if (turns.has(raw.id)) continue;
      const notice = nativeTurnNotice({ status: raw.status, error: raw.error });
      const turn = { id: raw.id, status: raw.status, items: projectItems(raw.items, detailsOmitted),
        ...(notice ? { notice } : {}),
        ...(Number.isFinite(raw.durationMs) && raw.durationMs >= 0 ? { durationMs: raw.durationMs } : {}) };
      if (notice && !turn.items.length && (raw.items.length || raw.nextItemCursor != null
        || raw.itemsView != null && raw.itemsView !== 'full')) turn.itemsOmitted = true;
      const recentItems = [...turn.items];
      bytes += Buffer.byteLength(JSON.stringify(turn));
      if (bytes > MAX_HISTORY_BYTES) { atLimit = true; break; }
      // Recent Desktop versions page within large turns as well as between
      // turns. Read only cursors returned for this selected thread and turn.
      const itemCursors = new Set();
      let itemCursor = raw.nextItemCursor;
      while (itemCursor != null && !stopHistoryPaging) {
        if (itemCursors.has(itemCursor)) throw failure('Codex 返回了重复的消息分页游标');
        if (bridge.supportsItemPaging === false) { historyTruncated = true; break; }
        if (pageCount >= MAX_PAGES) { atLimit = true; break; }
        itemCursors.add(itemCursor);
        const fallback = { itemLimit: 1, includeOutputs: false, maxOutputCharsPerItem: 0 };
        const attempts = detailsOmitted
          ? [{ ...fallback, itemLimit: 32 }, fallback]
          : [{ itemLimit: 32, includeOutputs: true, maxOutputCharsPerItem: 20000 },
            { itemLimit: 1, includeOutputs: true, maxOutputCharsPerItem: 20000 }, fallback];
        let older;
        try { older = await fetchPage({ itemCursor, turnId: raw.id }, attempts); }
        catch (error) {
          if (!retainRecentHistory(error)) throw error;
          // Drop older fragments when this attempt's native history moved.
          // Only the verified newest item page is retained for this turn.
          turn.items = recentItems;
          break;
        }
        const items = projectItems(older.page.items, older.detailsOmitted);
        for (const item of items) bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
        if (items.length && !turn.items.length) bytes--;
        if (bytes > MAX_HISTORY_BYTES) { atLimit = true; break; }
        turn.items.unshift(...items);
        itemCursor = older.page.nextItemCursor;
      }
      for (const item of turn.items) {
        if (itemTurns.has(item.id)) throw failure('Codex 返回了重复的消息标识');
        itemTurns.set(item.id, raw.id);
      }
      turns.set(raw.id, turn);
      if (atLimit) break;
    }
    if (atLimit || stopHistoryPaging || !page.page.hasMore) break;
    cursor = page.page.nextCursor;
    if (cursors.has(cursor)) throw failure('Codex 返回了重复的分页游标');
    cursors.add(cursor);
    if (pageCount >= MAX_PAGES) historyTruncated = true;
  }
  return { ...thread, turns: [...turns.values()].reverse(),
    ...(atLimit || historyTruncated || historyDetailsOmitted ? { historyTruncated: true } : {}),
    ...(historyDetailsOmitted ? { historyDetailsOmitted: true } : {}),
    // Live readers keep the legacy aggregate signal. History reads can tell
    // that the missing output is limited to execution records.
    ...(historyDetailsOmitted && !historyTruncated && !atLimit ? { dialogueComplete: true } : {}) };
}

class DesktopAppRpc extends EventEmitter {
  supportsClientMessageId = true;
  supportsUploadedAttachments = true;
  capabilities = desktopAppCapabilities;
  constructor(attachment, initialRead) {
    super(); this.attachment = attachment; this.initialRead = initialRead; this.closed = false; this.threadId = null;
  }
  localPreviewAvailable() {
    return !this.closed && this.localCandidate === true && this.attachment.isSelected(this.threadId);
  }
  projectPath() { return this.localPreviewAvailable() ? this.attachment.projectFor(this.threadId) : null; }
  canConfigureLocalUploads() {
    return !this.closed && this.localCandidate === true && Boolean(this.attachment.uploadHistory)
      && this.attachment.isSelected(this.threadId);
  }
  setLocalUploadPermission(enabled) {
    if (typeof enabled !== 'boolean' || enabled && !this.canConfigureLocalUploads()) throw failure('此会话不支持访客附件', 'DESKTOP_APP_UPLOAD_UNAVAILABLE');
    if (enabled !== Boolean(this.uploadPermission)) this.uploadPermission = enabled ? {} : null;
  }
  canUploadAttachments() { return Boolean(this.uploadPermission) && this.canConfigureLocalUploads(); }
  validateUploadedAttachments() {
    if (!this.canUploadAttachments()) throw Object.assign(failure('当前共享未开放访客附件', 'DESKTOP_APP_UPLOAD_UNAVAILABLE'), { outcome: 'notSubmitted' });
  }
  validateSubmission() {
    if (this.closed || !this.threadId || !this.attachment.isSelected(this.threadId)) throw failure('共享会话已断开', 'DESKTOP_APP_DISCONNECTED');
  }
  bind(threadId) {
    if (!UUID.test(threadId ?? '') || this.threadId && this.threadId !== threadId) throw failure('连接只能访问已选择的这一条会话', 'DESKTOP_APP_SCOPE');
    if (this.closed || !this.attachment.isSelected(threadId)) throw failure('请先由分享者选择这条会话', 'DESKTOP_APP_SCOPE');
    if (!this.threadId) {
      this.threadId = threadId;
      this.timer = setInterval(() => {
        if (!this.closed) this.emit('notification', { method: 'thread/status/changed', params: { threadId } });
      }, this.attachment.pollIntervalMs);
      this.timer.unref?.();
    }
  }
  async request(method, params, options = {}) {
    if (!['thread/read', 'thread/resume', 'turn/start'].includes(method)) throw failure('不允许调用此 Codex 方法', 'DESKTOP_APP_METHOD');
    const keys = method === 'turn/start' ? ['threadId', 'input', 'clientUserMessageId', 'attachments'] : ['threadId', 'includeTurns'];
    if (!only(params, keys) || params.includeTurns !== undefined && typeof params.includeTurns !== 'boolean'
      || !only(options, method === 'turn/start' ? ['canDispatch'] : [])) throw failure('不允许指定这些 Codex 参数', 'DESKTOP_APP_OPTIONS');
    this.bind(params.threadId);
    if (method !== 'turn/start') {
      try {
        const initialRead = this.initialRead;
        this.initialRead = null;
        const thread = initialRead?.(this.threadId) ?? await this.attachment.read(this.threadId);
        this.localCandidate = thread[localCodexTarget];
        if (!this.localCandidate) this.uploadPermission = null;
        // The Desktop app tools expose a status flag, without any approvable
        // request or tool arguments. Keep the ordinary owner notification.
        const pending = thread.status.type === 'active' && thread.status.activeFlags.includes('waitingOnApproval');
        if (this.approvalPending !== pending) {
          this.approvalPending = pending;
          this.emit('notification', { method: 'thread/approval/changed', params: { threadId: this.threadId, pending } });
        }
        return { thread };
      }
      catch (error) { this.close(error); throw error; }
    }
    this.validateSubmission();
    if (typeof options.canDispatch !== 'function') throw failure('提交缺少本地授权检查', 'SUBMISSION_REVOKED');
    if (params.attachments !== undefined && (!Array.isArray(params.attachments) || !params.attachments.length)) {
      throw failure('无效的附件列表', 'DESKTOP_APP_OPTIONS');
    }
    const attachments = params.attachments ? [...params.attachments] : [];
    let input;
    try { input = normalizeDesktopQueueInput(params.input, attachments); }
    catch (error) {
      if (error.code === 'DESKTOP_QUEUE_FILE_CONTEXT') throw error;
      throw Object.assign(failure('不支持的消息或附件输入', 'DESKTOP_APP_OPTIONS'), { outcome: 'notSubmitted' });
    }
    if (!attachments.length && (input.length > 16 || input.map(part => part.text).join('\n').length > 8000)) {
      throw failure('文字消息长度必须在 1 到 8000 字符之间', 'DESKTOP_APP_OPTIONS');
    }
    if (attachments.length) this.validateUploadedAttachments();
    const permission = this.uploadPermission;
    const clientUserMessageId = params.clientUserMessageId ?? randomUUID();
    if (!UUID.test(clientUserMessageId)) throw failure('无效的消息标识', 'DESKTOP_APP_OPTIONS');
    let recordSaved = false, discardRecord, result;
    const canDispatch = () => {
      if (this.closed || !this.attachment.isSelected(this.threadId)
        || attachments.length && (!this.canUploadAttachments() || this.uploadPermission !== permission)
        || options.canDispatch() !== true) return false;
      if (attachments.length && !recordSaved) {
        discardRecord = this.attachment.uploadHistory.remember(this.threadId, input[0].text, attachments);
        recordSaved = true;
      }
      return true;
    };
    try {
      result = await this.attachment.queue.submit({ threadId: this.threadId, input, clientUserMessageId,
        ...(attachments.length ? { attachments } : {}), canDispatch });
    } catch (error) {
      if (error.outcome === 'notSubmitted' || error.outcome === 'rejected') {
        // The host also releases the unsubmitted files on a definite rejection.
        // Cleanup trouble must not change the known delivery outcome.
        try { discardRecord?.(); } catch {}
      }
      throw error;
    }
    if (!identifier(result?.id) || result.clientUserMessageId !== clientUserMessageId || typeof result.wakePending !== 'boolean') {
      throw Object.assign(failure('排队结果无法确认，此消息不会自动重发', 'SUBMISSION_UNCERTAIN'), { outcome: 'unknown' });
    }
    return { queued: { id: result.id, clientUserMessageId }, wakePending: result.wakePending };
  }
  close(reason) {
    if (this.closed) return;
    this.closed = true; this.initialRead = null; clearInterval(this.timer); this.emit('closed', reason);
  }
}

export async function attachDesktopApp({ bridge, catalog, queue, uploadHistory, ensureInstalled, launchBridge,
  openThread, pollIntervalMs = 1000, deferConnection = false } = {}) {
  if (!bridge?.on || typeof bridge.readPage !== 'function' || typeof bridge.selectThread !== 'function'
    || typeof catalog?.contains !== 'function' || typeof catalog?.list !== 'function' || typeof queue?.submit !== 'function'
    || !Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 10) throw new TypeError('Invalid Desktop app attachment dependencies');
  await bridge.ready;
  if (!deferConnection) {
    await ensureInstalled?.();
    if (!connected(bridge) && launchBridge) await launchBridge();
    await waitConnected(bridge);
  }
  const attachment = new EventEmitter(), selected = new Map(), clients = new Set(), reads = new Map();
  let closed = false, generation = 0, closePromise = null;
  const disconnect = reason => {
    generation++; selected.clear(); reads.clear();
    for (const rpc of [...clients]) rpc.close(reason ?? failure('Codex 桥接已断开', 'DESKTOP_APP_DISCONNECTED'));
    attachment.emit('disconnected');
  };
  const notifyConnected = () => { if (!closed && connected(bridge)) attachment.emit('connected'); };
  bridge.on('connected', notifyConnected); bridge.on('disconnected', disconnect); bridge.on('closed', disconnect);
  const read = threadId => {
    if (closed || !connected(bridge)) return Promise.reject(failure('Codex 桥接已断开', 'DESKTOP_APP_DISCONNECTED'));
    if (reads.has(threadId)) return reads.get(threadId);
    const current = generation;
    const isCurrent = () => !closed && generation === current && connected(bridge);
    const onDiagnostic = event => {
      // Diagnostic observers must never stop a share or a later refresh.
      try { attachment.emit('diagnostic', event); } catch {}
    };
    const readSnapshot = allowRecentHistory => readThread(bridge, threadId, isCurrent, uploadHistory, onDiagnostic, allowRecentHistory);
    const pending = readSnapshot().catch(async error => {
      const refreshing = selected.has(threadId);
      const historyRecovery = HISTORY_READ_ERRORS.has(error?.code);
      if (!historyRecovery && !RETRYABLE_READ_ERRORS.has(error?.code)
        && !(refreshing && ['desktop_read_failed', 'DESKTOP_APP_INCOMPATIBLE'].includes(error?.code))) throw error;
      // Restart the whole snapshot once. If a known native history transition
      // repeats, retain only verified recent pages with an explicit limit.
      if (historyRecovery) onDiagnostic({ event: 'desktop-read-recovery', code: error.code, recovery: 'retry-snapshot' });
      await delay(250);
      if (!isCurrent()) throw failure('Codex 桥接已断开', 'DESKTOP_APP_DISCONNECTED');
      return readSnapshot(historyRecovery);
    })
      .finally(() => { if (reads.get(threadId) === pending) reads.delete(threadId); });
    reads.set(threadId, pending); return pending;
  };
  const context = { queue, uploadHistory, pollIntervalMs, projectFor: id => catalog.projectFor?.(id),
    async read(threadId) {
      const current = generation;
      const thread = await read(threadId), selection = selected.get(threadId);
      if (closed || generation !== current || !connected(bridge) || !selected.has(threadId)) {
        throw failure('Codex 桥接已断开', 'DESKTOP_APP_DISCONNECTED');
      }
      return thread.name === threadId && selection?.title ? { ...thread, name: selection.title } : thread;
    },
    isSelected: threadId => !closed && connected(bridge) && selected.has(threadId) };
  const openRpc = initialRead => {
    if (closed || !connected(bridge)) throw failure('Codex 桥接已断开', 'DESKTOP_APP_DISCONNECTED');
    const rpc = new DesktopAppRpc(context, initialRead);
    clients.add(rpc); rpc.once('closed', () => clients.delete(rpc)); return rpc;
  };
  Object.assign(attachment, {
    endpoint: 'desktop-app-tools', capabilities: desktopAppCapabilities,
    projectFor: id => catalog.projectFor?.(id, { topLevelOnly: true }) ?? null,
    async forkStatus(id) {
      if (closed || !connected(bridge) || !bridge.supportsFork) return { status: 'unavailable', reason: 'bridge' };
      if (typeof id !== 'string' || !UUID.test(id) || !await catalog.contains(id)) return { status: 'unavailable', reason: 'closed' };
      return { status: 'native' };
    },
    async forkThread(id, { canContinue }) {
      const current = generation;
      const check = () => {
        if (closed || generation !== current || !connected(bridge) || !bridge.supportsFork || !canContinue()) {
          throw failure('Codex 桥接已断开', 'fork_unavailable');
        }
      };
      try {
        check();
        if (!UUID.test(id) || !await catalog.contains(id)) throw failure('请选择普通会话', 'fork_unavailable');
        check(); await bridge.selectThread(id); check();
        const page = await bridge.readPage(id, { includeTurns: true, turnLimit: 1, includeOutputs: false, maxOutputCharsPerItem: 0 });
        const thread = pageThread(page, id);
        if (!thread[localCodexTarget] || thread.status.type === 'systemError' || !await catalog.contains(id)) {
          throw failure('请选择可用的本机 Codex 会话', 'fork_unavailable');
        }
        if (thread.status.type === 'active') throw failure('请等待本轮回复结束后再分叉本机会话', 'fork_busy');
        if (!page.turns.length) throw failure('原会话还没有可分叉的消息。', 'fork_empty');
        check();
      } catch (error) { throw Object.assign(error, { outcome: 'notSubmitted' }); }
      const child = await bridge.forkThread(id);
      if (!UUID.test(child) || child.toLowerCase() === id.toLowerCase()) throw failure('分支创建结果待核对', 'fork_unconfirmed');
      return child;
    },
    async rpcFactory() { return openRpc(); },
    async selectThread(threadId, options = {}) {
      if (!only(options, ['activate', 'loadIfNeeded', 'canContinue']) || options.activate !== undefined && typeof options.activate !== 'boolean'
        || options.loadIfNeeded !== undefined && typeof options.loadIfNeeded !== 'boolean'
        || options.canContinue !== undefined && typeof options.canContinue !== 'function') throw failure('无效的会话选择参数', 'DESKTOP_APP_OPTIONS');
      if (typeof threadId !== 'string' || !UUID.test(threadId)) throw failure('请填写有效的 Codex 会话 ID', 'DESKTOP_APP_SCOPE');
      const current = generation, check = () => {
        if (closed || generation !== current || options.canContinue?.() === false) throw failure('本次共享已取消，请重新操作', 'DESKTOP_APP_SCOPE');
        if (!connected(bridge)) throw failure('Codex 桥接已断开', 'DESKTOP_APP_DISCONNECTED');
      };
      const requireCatalogThread = async () => {
        if (!await catalog.contains(threadId)) throw failure('会话已归档或不在当前 Codex 索引中，请刷新列表', 'DESKTOP_APP_SCOPE');
      };
      check();
      await requireCatalogThread();
      check(); await bridge.selectThread(threadId); check();
      const thread = await read(threadId), readAt = performance.now();
      check();
      // Desktop can omit the display title of imported sessions. Use only the
      // title of this explicitly selected conversation from the local catalog.
      const title = thread.name === threadId ? await catalog.titleFor?.(threadId) : undefined;
      check();
      if (options.activate === true && openThread) {
        await requireCatalogThread(); check();
        await openThread(threadId); check();
        await requireCatalogThread(); check();
      }
      const selection = { title };
      selected.set(threadId, selection);
      let initial = title ? { ...thread, name: title } : thread;
      return { openScopedRpc() {
        check();
        const snapshot = initial;
        initial = null;
        // Reuse this selection's snapshot once, only within a normal polling
        // interval. A slow cold tunnel should never seed the room with old data.
        return openRpc(id => id === threadId && selected.get(id) === selection
          && performance.now() - readAt < pollIntervalMs && snapshot ? snapshot : undefined);
      } };
    },
    listThreads: options => catalog.list(options),
    async reconnect() {
      if (closed) throw failure('Codex 接入已关闭', 'DESKTOP_APP_DISCONNECTED');
      disconnect(); await bridge.reconnect();
      await ensureInstalled?.();
      if (!connected(bridge) && launchBridge) await launchBridge();
      await waitConnected(bridge);
    },
    close() {
      if (closePromise) return closePromise;
      closed = true;
      closePromise = Promise.resolve().then(() => {
        disconnect(); bridge.off('connected', notifyConnected); bridge.off('disconnected', disconnect); bridge.off('closed', disconnect);
        return bridge.close();
      });
      return closePromise;
    },
  });
  return attachment;
}
