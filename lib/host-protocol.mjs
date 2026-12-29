// Co² host protocol (co2-host/1): the capability catalog and the shapes both
// sides validate. See docs/host-protocol.md. Built-in modules only, so host
// plugins can ship a copy of this file.

export const PROTOCOL = 'co2-host/1';
export const DESCRIPTOR_FILE = 'host-hub.json';
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const ATTACHMENT_CHUNK_BYTES = 1024 * 1024;
export const HEARTBEAT_MS = 10000;
export const IDLE_TIMEOUT_MS = 35000;
export const IMPORT_CAPABILITY = 'sessions.import';
export const PROJECT_CAPABILITY = 'sessions.project';
export const FORK_CAPABILITY = 'sessions.fork';

export const CAPABILITY_LEVELS = Object.freeze(['full', 'partial', 'none']);

// The original catalog stays mandatory. Extensions are negotiated in the
// private descriptor so even a new SDK can still connect to a strict v1 hub.
export const CAPABILITIES = Object.freeze([
  { id: 'sessions.list', group: 'discovery', required: true, label: '列出可分享的会话' },
  { id: IMPORT_CAPABILITY, group: 'discovery', extension: true, label: '导入并打开独立会话' },
  { id: PROJECT_CAPABILITY, group: 'discovery', extension: true, label: '按会话 ID 核验完整工作目录' },
  { id: FORK_CAPABILITY, group: 'discovery', extension: true, label: '从选定会话创建原生分支' },
  { id: 'read.messages', group: 'read', required: true, label: '读取提问与回答正文' },
  { id: 'read.phases', group: 'read', label: '区分过程文字与最终回答' },
  { id: 'read.commands', group: 'read', label: '命令执行及输出' },
  { id: 'read.tools', group: 'read', label: '工具调用及结果' },
  { id: 'read.diffs', group: 'read', label: '文件改动对比' },
  { id: 'read.plans', group: 'read', label: '执行计划' },
  { id: 'read.images', group: 'read', label: '会话中的图片' },
  { id: 'read.files', group: 'read', label: '会话中引用的文件' },
  { id: 'read.source', group: 'read', extension: true, label: '预览引用的项目代码和配置' },
  { id: 'read.visual', group: 'read', extension: true, label: '显示会话内的交互图表' },
  { id: 'read.turn-timing', group: 'read', label: '回合用时' },
  { id: 'read.notices', group: 'read', extension: true, label: '会话等待、回合异常和工具错误提示' },
  { id: 'read.history-truncation', group: 'read', label: '标注只读到了部分历史' },
  { id: 'deliver.text', group: 'deliver', required: true, label: '投递文字消息' },
  { id: 'deliver.attachments', group: 'deliver', label: '投递访客附件' },
  { id: 'deliver.author-binding', group: 'deliver', label: '按消息 ID 准确署名' },
  { id: 'deliver.wake-idle', group: 'deliver', label: '叫醒空闲会话' },
  { id: 'deliver.confirm', group: 'deliver', label: '写入前再确认一次授权' },
  { id: 'deliver.in-place-reply', group: 'deliver', label: '回答留在本会话' },
  { id: 'control.approval-pending', group: 'control', label: '上报等待工具审批' },
  { id: 'control.peer-cannot-approve', group: 'control', label: '投递的消息不能替分享者批准操作' },
  { id: 'lifecycle.closed-notice', group: 'lifecycle', label: '会话关闭时主动通知' },
]);
export const EXTENSIONS = Object.freeze(CAPABILITIES.filter(c => c.extension).map(c => c.id));
const defaults = Object.fromEntries(EXTENSIONS.map(id => [id, 'none']));
export const CAPABILITY_IDS = Object.freeze(CAPABILITIES.map(capability => capability.id));

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const only = (value, keys) => record(value) && Object.keys(value).every(key => keys.includes(key));
const text = (value, max) => typeof value === 'string' && value.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);
// Conversation content (messages, outputs, diffs) may hold terminal escapes; only NUL is refused.
const content = (value, max) => typeof value === 'string' && value.length <= max && !value.includes('\u0000');
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/.test(value);
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const protocolError = (code, message = code) => Object.assign(new Error(message), { code });

export const supports = (capabilities, capability) => ['full', 'partial'].includes(capabilities?.[capability]);

// Returns the normalized hello or throws with the reason the hub reports.
export function validateHello(hello, generation) {
  if (!only(hello, ['type', 'protocol', 'generation', 'provider', 'instance', 'capabilities']) || hello.type !== 'hello') throw protocolError('invalid_hello');
  if (hello.protocol !== PROTOCOL) throw protocolError('unsupported_protocol');
  if (hello.generation !== generation) throw protocolError('stale_generation');
  const { provider, instance, capabilities } = hello;
  if (!only(provider, ['id', 'name', 'version']) || typeof provider.id !== 'string' || !/^[a-z][a-z0-9-]{1,31}$/.test(provider.id)
    || !text(provider.name, 60) || !provider.name.trim() || !text(provider.version, 40)) throw protocolError('invalid_provider');
  if (!only(instance, ['id', 'label']) || !id(instance.id) || instance.label !== undefined && !text(instance.label, 200)) throw protocolError('invalid_instance');
  if (!record(capabilities)) throw protocolError('invalid_capabilities');
  for (const key of Object.keys(capabilities)) if (!CAPABILITY_IDS.includes(key)) throw protocolError('unknown_capability', key);
  for (const capability of CAPABILITIES) {
    const level = capabilities[capability.id];
    if (capability.extension && level === undefined) continue;
    if (!CAPABILITY_LEVELS.includes(level)) throw protocolError('missing_capability', capability.id);
    if (capability.required && level !== 'full') throw protocolError('required_capability', capability.id);
  }
  return { provider: { ...provider }, instance: { ...instance }, capabilities: { ...defaults, ...capabilities } };
}

// Metadata lookup is separate from both paged display text and session/open.
// A missing record must not be confused with an empty or shortened path.
export function validateProject(value, sessionId) {
  if (!only(value, ['sessionId', 'cwd']) || value.sessionId !== sessionId
    || value.cwd !== null && (!text(value.cwd, 4096) || !value.cwd || /[\r\n\t]/u.test(value.cwd))) {
    throw protocolError('invalid_project');
  }
  return value.cwd;
}

export function projectMethods(handlers, enabled) {
  return {
    async 'sessions/project'(params) {
      if (!enabled() || !handlers.projectFor) throw protocolError('project_unavailable');
      if (!only(params, ['sessionId']) || !id(params.sessionId)) throw protocolError('invalid_project');
      const { sessionId } = params;
      const result = { sessionId, cwd: await handlers.projectFor(sessionId) };
      validateProject(result, sessionId);
      return result;
    },
  };
}

// The absence of an extension means "unknown", never proof that the product
// cannot fork. Only native operations are defined for the current providers.
export function validateForkStatus(value) {
  if (!only(value, ['status', 'reason']) || !['native', 'unsupported', 'unavailable', 'unknown'].includes(value.status)
    || value.reason !== undefined && !['busy', 'closed', 'bridge', 'cli', 'empty', 'workspace', 'version'].includes(value.reason)
    || value.status === 'native' && value.reason !== undefined) throw protocolError('invalid_fork_status');
  return value;
}

export function validateForkResult(value, request) {
  if (!only(value, ['sessionId', 'operationId', 'sourceId']) || !id(value.sessionId)
    || value.sourceId !== request.sessionId || value.operationId !== request.operationId
    || value.sessionId.toLowerCase() === request.sessionId.toLowerCase()) throw protocolError('invalid_fork_result');
  return value;
}

export function forkMethods(handlers, enabled, receipts = new Map()) {
  const refuse = code => { throw Object.assign(protocolError(code), { outcome: 'notSubmitted' }); };
  const check = () => {
    if (!enabled() || !handlers.forkStatus || !handlers.forkSession) refuse('fork_unavailable');
  };
  function validate(params, create) {
    check();
    if (!only(params, create ? ['sessionId', 'operationId'] : ['sessionId']) || !id(params.sessionId)
      || create && (typeof params.operationId !== 'string' || !UUID.test(params.operationId))) refuse('invalid_fork');
  }
  return {
    async 'sessions/forkStatus'(params) {
      validate(params, false);
      return validateForkStatus(await handlers.forkStatus(params.sessionId));
    },
    // Read-only reconciliation for a lost reply. Never replay a mutation.
    'sessions/forkResult'(params) {
      validate(params, true);
      const entry = receipts.get(params.operationId);
      if (!entry || entry.sourceId !== params.sessionId || !entry.result) throw protocolError('fork_unconfirmed');
      return entry.result;
    },
    async 'sessions/fork'(params) {
      validate(params, true);
      const { sessionId, operationId } = params;
      const status = validateForkStatus(await handlers.forkStatus(sessionId));
      check();
      if (status.status !== 'native') refuse('fork_unavailable');
      if (receipts.has(operationId)) throw protocolError('fork_unconfirmed');
      const entry = { sourceId: sessionId };
      if (receipts.size >= 256) receipts.delete(receipts.keys().next().value);
      receipts.set(operationId, entry);
      const child = await handlers.forkSession(sessionId, { operationId, canContinue: enabled });
      entry.result = validateForkResult({ sourceId: sessionId, operationId, sessionId: child }, params);
      return entry.result;
    },
  };
}

// The recipient generates the id. A plugin can only derive a directory
// beneath its own Co² runtime, never take an arbitrary cwd, URL or command.
export function validateSessionImport(value) {
  if (!only(value, ['importId', 'title', 'truncated', 'messages']) || typeof value.importId !== 'string' || !UUID.test(value.importId)
    || !text(value.title, 512) || !value.title.trim() || typeof value.truncated !== 'boolean'
    || !Array.isArray(value.messages) || !value.messages.length || value.messages.length > 2048
    || value.messages.some(m => !only(m, ['role', 'text']) || !['user', 'assistant'].includes(m.role)
      || !content(m.text, MAX_TEXT) || !m.text.trim())
    || Buffer.byteLength(JSON.stringify(value)) > MAX_FRAME_BYTES - 1024) throw protocolError('invalid_import');
  return value;
}

export function validateImportedSession(value) {
  if (!only(value, ['importId', 'sessionId']) || typeof value.importId !== 'string'
    || !UUID.test(value.importId) || !id(value.sessionId)) throw protocolError('invalid_import_result');
  return value;
}

// Import is a provider operation, not authority to open, read or deliver to
// any existing session. Both the SDK and the built-in receivers use this gate.
export function importMethods(handlers, enabled) {
  const allowed = () => {
    if (!enabled() || !handlers.importStatus || !handlers.importSession || !handlers.revealImported)
      throw Object.assign(protocolError('import_unavailable'), { outcome: 'notSubmitted' });
  };
  return {
    async 'sessions/importStatus'(params) {
      allowed();
      if (!only(params, [])) throw protocolError('invalid_import');
      return { available: await handlers.importStatus() === true };
    },
    async 'sessions/import'(params) {
      allowed();
      const input = validateSessionImport(params);
      if (await handlers.importStatus() !== true) throw Object.assign(protocolError('import_unavailable'), { outcome: 'notSubmitted' });
      allowed();
      const result = validateImportedSession(await handlers.importSession(input));
      if (result.importId !== input.importId) throw protocolError('invalid_import_result');
      return result;
    },
    async 'sessions/revealImported'(params) {
      allowed();
      return { opened: await handlers.revealImported(validateImportedSession(params)) === true };
    },
  };
}

const TURN_STATUSES = ['running', 'completed', 'failed', 'interrupted'];
const ACTIVITY_STATUSES = ['running', 'completed', 'failed'];
const MAX_TEXT = 1024 * 1024;

export const FILE_DISPLAY_KINDS = Object.freeze(['download', 'text', 'markdown', 'table', 'pdf', 'xlsx', 'docx', 'pptx', 'video', 'audio']);
const integer = value => Number.isSafeInteger(value) && value >= 0 && value < 10000;

// Optional display hints: where an attachment sits inside Markdown text, the
// link label, the file's display kind and an image that previews it.
function display(value) {
  if (value === undefined) return undefined;
  if (!only(value, ['index', 'syntax', 'linkIndex', 'label', 'url', 'fileKind', 'previewRef', 'preview', 'line'])
    || value.index !== undefined && !integer(value.index) || value.linkIndex !== undefined && !integer(value.linkIndex)
    || value.syntax !== undefined && !['image', 'link', 'visual'].includes(value.syntax) || value.label !== undefined && !content(value.label, 1000)
    || value.url !== undefined && !(text(value.url, 4096) && /^https?:\/\//i.test(value.url))
    || value.fileKind !== undefined && !FILE_DISPLAY_KINDS.includes(value.fileKind)
    || value.preview !== undefined && (!['source','visual'].includes(value.preview) || !integer(value.index)
      || value.fileKind !== 'text' || value.previewRef !== undefined || value.url !== undefined || value.linkIndex !== undefined
      || value.syntax !== (value.preview === 'visual' ? 'visual' : 'link'))
    || value.syntax === 'visual' && value.preview !== 'visual'
    || value.line !== undefined && (value.preview !== 'source' || !Number.isSafeInteger(value.line) || value.line < 1 || value.line > 999999999)
    || value.previewRef !== undefined && !id(value.previewRef)) throw protocolError('invalid_view', 'attachment display');
  return { ...value };
}

function attachmentRefs(value, capabilities, role) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 16) throw protocolError('invalid_view', 'attachments');
  return value.filter(item => supports(capabilities, item?.kind === 'image' ? 'read.images' : 'read.files')).map(item => {
    if (!only(item, ['ref', 'name', 'kind', 'display']) || !id(item.ref) || !text(item.name, 240) || !['image', 'file'].includes(item.kind)) throw protocolError('invalid_view', 'attachment');
    const hints = display(item.display);
    if (hints?.preview && (item.kind !== 'file' || role !== 'assistant' || !supports(capabilities, 'read.' + hints.preview))) {
      throw protocolError('invalid_view', 'unsupported inline preview');
    }
    return { ref: item.ref, name: item.name, kind: item.kind, ...(hints ? { display: hints } : {}) };
  });
}

function presentation(value) {
  if (value === undefined) return undefined;
  if (!only(value, ['kind', 'replies']) || value.kind !== 'question_reply' || !Array.isArray(value.replies) || !value.replies.length || value.replies.length > 64
    || value.replies.some(reply => !only(reply, ['question', 'answer']) || !content(reply.question, 8192) || !content(reply.answer, 8192))) throw protocolError('invalid_view', 'presentation');
  return { kind: value.kind, replies: value.replies.map(({ question, answer }) => ({ question, answer })) };
}

// The source of a notice is its enclosing view or turn, never an arbitrary
// ID supplied inside the notice. No raw errors, actions or approval data.
function noticeFields(value, capabilities, status) {
  if (value === undefined) return {};
  const valid = supports(capabilities, 'read.notices') && only(value, ['kind', 'text', 'retryAt', 'truncated'])
    && (value.kind === 'paused' && status !== 'completed'
      || ['waitingForInput', 'retrying'].includes(value.kind) && (!status || status === 'running')
      || value.kind === 'failed' && (!status || status === 'failed')
      || value.kind === 'interrupted' && status === 'interrupted')
    && (value.text === undefined || text(value.text, 65536))
    && (value.retryAt === undefined || text(value.retryAt, 128)
      && /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/u.test(value.retryAt)
      && Number.isFinite(Date.parse(value.retryAt)))
    && (value.truncated === undefined || value.truncated === true);
  if (!valid) throw protocolError('invalid_view', 'notice');
  return { notice: { ...value } };
}

function activity(item, capabilities) {
  const base = { id: item.id, type: 'activity', activity: item.activity, status: item.status, title: item.title,
    ...(Number.isFinite(item.durationMs) && item.durationMs >= 0 ? { durationMs: item.durationMs } : {}),
    ...(Number.isSafeInteger(item.exitCode) ? { exitCode: item.exitCode } : {}),
    ...(item.truncated === true ? { truncated: true } : {}) };
  if (!ACTIVITY_STATUSES.includes(item.status) || !content(item.title, 8192)) throw protocolError('invalid_view', 'activity');
  switch (item.activity) {
    case 'command':
      if (!supports(capabilities, 'read.commands')) return null;
      if (!only(item.command, ['command', 'output']) || !content(item.command.command, 8192) || item.command.output !== undefined && !content(item.command.output, MAX_TEXT)) throw protocolError('invalid_view', 'command');
      return { ...base, command: { command: item.command.command, output: item.command.output ?? '' } };
    case 'tool':
      if (!supports(capabilities, 'read.tools')) return null;
      if (!only(item.tool, ['server', 'name', 'output', 'error']) || !text(item.tool.name, 256) || item.tool.server !== undefined && !text(item.tool.server, 256)
        || item.tool.error !== undefined && (!supports(capabilities, 'read.notices') || item.status !== 'failed' || !text(item.tool.error, 65536))
        || item.tool.output !== undefined && !content(item.tool.output, MAX_TEXT)) throw protocolError('invalid_view', 'tool');
      return { ...base, tool: { ...(item.tool.server ? { server: item.tool.server } : {}), name: item.tool.name, output: item.tool.output ?? '',
        ...(item.tool.error ? { error: item.tool.error } : {}) } };
    case 'diff':
      if (!supports(capabilities, 'read.diffs')) return null;
      if (!only(item.diff, ['changes']) || !Array.isArray(item.diff.changes) || item.diff.changes.length > 1024
        || item.diff.changes.some(change => !only(change, ['path', 'kind', 'diff']) || !text(change.path, 4096)
          || !['add', 'delete', 'update'].includes(change.kind) || !content(change.diff, MAX_TEXT))) throw protocolError('invalid_view', 'diff');
      return { ...base, ...(item.invalidChanges === true ? { invalidChanges: true } : {}),
        diff: { changes: item.diff.changes.map(change => ({ ...change })) } };
    case 'plan':
      if (!supports(capabilities, 'read.plans')) return null;
      if (!only(item.plan, ['explanation', 'steps']) || !Array.isArray(item.plan.steps) || item.plan.steps.length > 256
        || item.plan.explanation !== undefined && !content(item.plan.explanation, 16384)
        || item.plan.steps.some(step => !only(step, ['step', 'status']) || !content(step.step, 8192) || !['pending', 'running', 'completed'].includes(step.status))) throw protocolError('invalid_view', 'plan');
      return { ...base, plan: { ...(item.plan.explanation ? { explanation: item.plan.explanation } : {}), steps: item.plan.steps.map(step => ({ ...step })) } };
    default: throw protocolError('invalid_view', 'activity kind');
  }
}

// Validates a provider's session view and drops anything an undeclared
// capability would have produced. Throws on malformed data.
export function normalizeView(view, capabilities, { exporting = false } = {}) {
  if (!only(view, ['title', 'status', 'notice', 'approvalPending', 'historyTruncated', 'detailsOmitted', 'attachmentsAvailable', 'sourceAvailable', 'turns']) || !text(view.title, 512)
    || view.sourceAvailable !== undefined && (typeof view.sourceAvailable !== 'boolean' || !supports(capabilities, 'read.source'))
    || view.attachmentsAvailable !== undefined && typeof view.attachmentsAvailable !== 'boolean'
    || !['running', 'idle', 'offline'].includes(view.status) || !Array.isArray(view.turns) || view.turns.length > (exporting ? 100000 : 10000)) throw protocolError('invalid_view');
  const seen = new Set(), turnIds = new Set(), turns = [];
  for (const turn of view.turns) {
    if (!only(turn, ['id', 'status', 'durationMs', 'items', 'notice']) || !id(turn.id) || turnIds.has(turn.id) || !TURN_STATUSES.includes(turn.status) || !Array.isArray(turn.items)) throw protocolError('invalid_view', 'turn');
    turnIds.add(turn.id);
    const items = [];
    for (const item of turn.items) {
      if (!record(item) || !id(item.id) || seen.has(item.id)) throw protocolError('invalid_view', 'item id');
      seen.add(item.id);
      if (item.type === 'message') {
        if (!only(item, ['id', 'type', 'role', 'text', 'phase', 'inputId', 'inputDigest', 'createdAt', 'attachments', 'via', 'presentation', 'imageIndices', 'displayOnly']) || !['user', 'assistant'].includes(item.role)
          || !content(item.text, exporting ? 48 * 1024 * 1024 : MAX_TEXT) || item.phase !== undefined && !['commentary', 'final'].includes(item.phase)
          || item.inputId !== undefined && !UUID.test(item.inputId)
          || item.displayOnly !== undefined && (item.displayOnly !== true || item.role !== 'user' || item.inputId !== undefined)
          || item.inputDigest !== undefined && (item.role !== 'user' || item.displayOnly === true
            || typeof item.inputDigest !== 'string' || !/^[a-f0-9]{64}$/.test(item.inputDigest))
          || item.createdAt !== undefined && !(Number.isFinite(item.createdAt) && item.createdAt > 0)
          || item.via !== undefined && !['chatgpt', 'other-chat'].includes(item.via)
          || item.imageIndices !== undefined && !(Array.isArray(item.imageIndices) && item.imageIndices.length <= 16 && item.imageIndices.every(integer))) throw protocolError('invalid_view', 'message');
        const attachments = attachmentRefs(item.attachments, capabilities, item.role), card = presentation(item.presentation);
        items.push({ id: item.id, type: 'message', role: item.role, text: item.text,
          ...(item.phase && supports(capabilities, 'read.phases') ? { phase: item.phase } : {}),
          ...(item.inputId && supports(capabilities, 'deliver.author-binding') ? { inputId: item.inputId.toLowerCase() } : {}),
          ...(item.inputDigest && supports(capabilities, 'deliver.author-binding') ? { inputDigest: item.inputDigest } : {}),
          ...(item.displayOnly ? { displayOnly: true } : {}),
          ...(item.createdAt ? { createdAt: item.createdAt } : {}),
          ...(item.via ? { via: item.via } : {}), ...(card ? { presentation: card } : {}),
          ...(item.imageIndices && attachments?.length ? { imageIndices: [...item.imageIndices] } : {}),
          ...(attachments?.length ? { attachments } : {}) });
      } else if (item.type === 'activity') {
        const projected = activity(item, capabilities);
        if (projected) items.push(projected);
      } else throw protocolError('invalid_view', 'item type');
    }
    const notice = noticeFields(turn.notice, capabilities, turn.status);
    turns.push({ id: turn.id, status: turn.status, items,
      ...(items.length || !turn.items.length ? notice : {}),
      ...(supports(capabilities, 'read.turn-timing') && Number.isFinite(turn.durationMs) && turn.durationMs >= 0 ? { durationMs: turn.durationMs } : {}) });
  }
  return { title: view.title, status: view.status, turns, ...noticeFields(view.notice, capabilities),
    ...(view.approvalPending === true && supports(capabilities, 'control.approval-pending') ? { approvalPending: true } : {}),
    ...(view.historyTruncated === true && supports(capabilities, 'read.history-truncation') ? { historyTruncated: true } : {}),
    ...(view.detailsOmitted === true && supports(capabilities, 'read.history-truncation') ? { detailsOmitted: true } : {}),
    // A host can lose attachment support while shared (for example, a moved environment).
    ...(view.sourceAvailable === true ? { sourceAvailable: true } : {}),
    ...(view.attachmentsAvailable === false && supports(capabilities, 'deliver.attachments') ? { attachmentsAvailable: false } : {}) };
}

// session/open may lower capabilities for one session (never raise them).
// switch: the owner turns guest attachments on per share (Co² forwards it with
// session/setAttachments); always: accepted whenever declared; none: this
// host has no attachment control at all.
export const attachmentPolicy = result => ['always', 'none'].includes(result?.attachmentPolicy) ? result.attachmentPolicy : 'switch';
export function sessionCapabilities(capabilities, result) {
  if (result?.attachmentPolicy !== undefined && !['switch', 'always', 'none'].includes(result.attachmentPolicy)) throw protocolError('invalid_open_result');
  const limits = result?.limits;
  if (limits === undefined) return { ...capabilities };
  if (!record(limits)) throw protocolError('invalid_open_result');
  const order = { none: 0, partial: 1, full: 2 }, out = { ...capabilities };
  for (const [key, level] of Object.entries(limits)) {
    if (!CAPABILITY_IDS.includes(key) || !CAPABILITY_LEVELS.includes(level)) throw protocolError('invalid_open_result');
    if (CAPABILITIES.find(c => c.id === key).required) continue;
    if (order[level] < order[out[key]]) out[key] = level;
  }
  return out;
}

export function validateSessionList(result) {
  if (!only(result, ['sessions', 'nextCursor', 'total']) || !Array.isArray(result.sessions) || result.sessions.length > 500
    || result.total !== undefined && !(Number.isSafeInteger(result.total) && result.total >= 0)
    || result.nextCursor !== null && result.nextCursor !== undefined && !text(result.nextCursor, 512)) throw protocolError('invalid_session_list');
  return { sessions: result.sessions.map(session => {
    if (!only(session, ['id', 'title', 'cwd', 'updatedAt', 'running', 'available']) || !id(session.id) || !text(session.title, 512)
      || session.cwd !== undefined && !text(session.cwd, 4096) || session.updatedAt !== undefined && !Number.isFinite(session.updatedAt)
      || session.running !== undefined && typeof session.running !== 'boolean'
      || session.available !== undefined && typeof session.available !== 'boolean') throw protocolError('invalid_session_list');
    return { ...session };
  }), nextCursor: result.nextCursor ?? null, ...(result.total !== undefined ? { total: result.total } : {}) };
}

export function validateDeliverResult(result) {
  if (!only(result, ['outcome', 'inputId', 'turnId']) || !['queued', 'delivered'].includes(result.outcome)
    || result.inputId !== undefined && !UUID.test(result.inputId) || result.turnId !== undefined && !id(result.turnId)) throw Object.assign(protocolError('invalid_deliver_result'), { outcome: 'unknown' });
  return { ...result };
}

// Markdown table of each provider's declarations, for docs and reviews.
export function capabilityMatrix(providers) {
  const mark = { full: '✅', partial: '⚠️', none: '❌' };
  const header = `| 能力 | ${providers.map(p => p.name).join(' | ')} |\n| --- |${providers.map(() => ' --- |').join('')}`;
  const rows = CAPABILITIES.map(capability => `| ${capability.label}（\`${capability.id}\`）${capability.required ? ' · 必需' : ''} | `
    + providers.map(p => `${mark[p.capabilities[capability.id]] ?? (capability.extension ? mark.none : '?')}${p.notes?.[capability.id] ? ` ${p.notes[capability.id]}` : ''}`).join(' | ') + ' |');
  return [header, ...rows].join('\n');
}
