import { EventEmitter } from 'node:events';
import { MessageAuthors } from './message-authors.mjs';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { imageInputParts, imageRefs, assistantImageRefs, readImage, inlineImageBytes, imageMessageText, structuredImageBindings } from './thread-images.mjs';
import { fileRefs, filePaths, assistantFileRefs, readFilePreview } from './thread-files.mjs';
import { activityItem, activityDetail, aggregateTurnActivities, projectActivity } from './thread-activities.mjs';
import { nativeErrorNotice, nativeThreadNotice, nativeTurnNotice } from './codex-notices.mjs';
import { userPresentation, safeUserPresentation, userMessageMetadata, USER_SOURCE_TEXT, NATIVE_INPUT_DIGEST, NATIVE_INPUT_ID, DISPLAY_ONLY_INPUT } from './user-presentation.mjs';
import { attachmentInput, trustedAttachments } from './guest-uploads.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const APPROVALS = new Set([
  'item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
  'item/permissions/requestApproval', 'execCommandApproval', 'applyPatchApproval',
]);

function textItem(item, imageKey, importAttachments = () => []) {
  if (!item || typeof item.id !== 'string') return null;
  if (item.type === 'agentMessage' && typeof item.text === 'string') {
    const imported = importAttachments('assistant', item.text);
    const images = item.displayOnly ? [] : assistantImageRefs(item.id, item.text, imageKey, imported);
    const files = item.displayOnly ? [] : assistantFileRefs(item.id, item.text, imageKey, imported);
    return { id: item.id, role: 'assistant', text: item.text,
      ...(['commentary', 'final_answer'].includes(item.phase) ? { phase: item.phase } : {}),
      ...(images.length ? { images } : {}), ...(files.length ? { files } : {}) };
  }
  if (['userMessage', 'steeringUserMessage'].includes(item.type) && Array.isArray(item.content ?? item.input)) {
    const input = item.content ?? item.input;
    const displayOnly = item.displayOnly === true;
    const text = input.filter(part => part?.type === 'text' && typeof part.text === 'string')
      .map(part => part.text).join('\n');
    const content = displayOnly ? input : [...input, ...importAttachments('user', text)];
    const images = imageRefs(item.id, content, imageKey);
    const files = fileRefs(item.id, content, imageKey);
    const imageInputs = imageInputParts(content);
    for (const file of files) {
      const source = filePaths({ files: [file] })[0];
      const index = imageInputs.findIndex(image => image.type === 'localImage' && image.path === source);
      // Room-local display correlation only. Same filenames or prompt text
      // cannot suppress a different file or grant a new read capability.
      if (index >= 0 && file.kind === 'download') file.previewImageId = images[index].id;
    }
    const normalized = displayOnly ? { text } : userPresentation(text);
    const presentation = displayOnly ? undefined : safeUserPresentation(item.presentation) ?? normalized.presentation;
    const out = { id: item.id, role: 'user', text: normalized.text, ...userMessageMetadata(item),
      ...(presentation ? { presentation } : {}), ...(images.length ? { images } : {}), ...(files.length ? { files } : {}) };
    if (displayOnly) out[DISPLAY_ONLY_INPUT] = true;
    const originalText = item[USER_SOURCE_TEXT] ?? (normalized.presentation ? text : undefined);
    if (typeof originalText === 'string') out[USER_SOURCE_TEXT] = originalText;
    if (!displayOnly && /^[a-f0-9]{64}$/.test(item[NATIVE_INPUT_DIGEST] ?? '')) out[NATIVE_INPUT_DIGEST] = item[NATIVE_INPUT_DIGEST];
    if (!displayOnly && typeof item[NATIVE_INPUT_ID] === 'string') out[NATIVE_INPUT_ID] = item[NATIVE_INPUT_ID];
    const bindings = structuredImageBindings(imageMessageText(out), content);
    if (bindings.length) {
      out.attachmentImageIndices = bindings.map(binding => binding.index);
      for (const { sourceIndex, index } of bindings) images[sourceIndex].index = index;
    }
    return out;
  }
  return activityItem(item, imageKey);
}

function running(turn) { return TURN_STATUSES.get(turn?.status) === 'running'; }
const liveNotice = pending => pending?.willRetry || pending?.notice.kind === 'paused' ? pending.notice : undefined;
const waitingOnApproval = status => status?.type === 'active' && Array.isArray(status.activeFlags)
  && status.activeFlags.includes('waitingOnApproval');

const TURN_STATUSES = new Map([
  ['inProgress', 'running'], ['in_progress', 'running'], ['running', 'running'],
  ['completed', 'completed'], ['complete', 'completed'], ['succeeded', 'completed'],
  ['failed', 'failed'], ['error', 'failed'],
  ['interrupted', 'interrupted'], ['cancelled', 'interrupted'], ['canceled', 'interrupted'],
]);
function turnPresentation(turn) {
  const status = TURN_STATUSES.get(turn?.status);
  const duration = turn?.durationMs;
  return { ...(status ? { turnStatus: status } : {}),
    ...(Number.isFinite(duration) && duration >= 0 && duration <= 7 * 24 * 60 * 60 * 1000
      ? { turnDurationMs: duration } : {}) };
}

function nativePresentation(turn, pending) {
  const presentation = turnPresentation(turn);
  let notice = nativeTurnNotice(turn);
  if (!notice) return presentation;
  if (!notice.text && pending?.turnId === turn.id && !pending.willRetry
    && (notice.kind === 'failed' || pending.notice.kind === 'paused')) {
    notice = { ...pending.notice, kind: pending.notice.kind === 'paused' ? 'paused' : notice.kind };
  }
  presentation.notice = notice;
  // No event, filtered transcript or partially loaded turn may masquerade as
  // a native zero-item failure.
  if (Array.isArray(turn.items) && !turn.items.length && !turn.itemsOmitted
    && (turn.itemsView == null || turn.itemsView === 'full')) presentation.empty = true;
  return presentation;
}

const SNAPSHOT_BYTES = 48 * 1024 - 1;
const LIVE_TURN_LIMIT = 64;
const LIVE_ITEM_LIMIT = 4096;
const LIVE_TEXT_BYTES = 2 * 1024 * 1024;
const authorItems = items => items.map(item => typeof item[USER_SOURCE_TEXT] === 'string' ? { ...item, text: item[USER_SOURCE_TEXT] } : item);
const liveTextBytes = item => Buffer.byteLength(item.text) + Buffer.byteLength(JSON.stringify(item.presentation ?? null))
  + (typeof item[USER_SOURCE_TEXT] === 'string' ? Buffer.byteLength(item[USER_SOURCE_TEXT]) : 0)
  + (item.role === 'activity' ? activityDetail(item).bytes.length : 0);
const itemEvidence = item => JSON.stringify([item.id, item.role, item.text, item.detailId, item.phase, item.presentation,
  item.source, item.createdAt, item[DISPLAY_ONLY_INPUT], item.images?.map(image => image.id), item.files?.map(file => file.id)]);
const fileChangeEvidence = (projected, imageKey) => projected && !projected.activityTruncated
  ? activityItem(projected, imageKey)?.detailId : undefined;

function storedFileChanges(record, imageKey) {
  return record.fileChanges ??= new Map(record.rawItems.filter(item => item?.type === 'fileChange')
    .map(item => [item.id, fileChangeEvidence(projectActivity(item), imageKey)]));
}

function activityAnchor(record, imageKey, includesDiff) {
  const hash = createHash('sha256');
  for (const item of record.items.values()) hash.update(itemEvidence(item));
  if (includesDiff) hash.update(JSON.stringify([...storedFileChanges(record, imageKey)]));
  return hash.digest('hex');
}

const FILE_CHANGE_TRACKER_VERSION = '0.163.0';
const normalizedPatch = patch => patch.replace(/\r\n/gu, '\n').replace(/\n+$/u, '');
const patchDigest = patch => createHash('sha256').update(normalizedPatch(patch)).digest('hex');

function singlePatchDigest(diff) {
  if (typeof diff !== 'string' || !diff.startsWith('diff --git ') || diff.includes('\ndiff --git ')) return;
  return patchDigest(diff);
}

function reconciledSingleFileDiff(item, record, live, imageKey) {
  if (record.presentation.turnStatus !== 'completed' || !live.observedStart || !live.cumulativePatch) return item;
  const { id, detailId, digest } = live.cumulativePatch;
  if (live.fileChanges.size !== 1 || live.fileChanges.get(id) !== detailId) return item;
  const edits = record.rawItems.filter(raw => raw?.type === 'fileChange');
  const [edit] = edits;
  if (edits.length !== 1 || edit.id !== id || edit.status !== 'completed' || edit.changes?.length !== 1) return item;
  const [change] = edit.changes;
  if (change?.kind?.type !== 'update' || change.kind.movePath != null || change.kind.move_path != null
    || typeof change.path !== 'string' || !change.path.startsWith('/')
    || typeof change.diff !== 'string' || !change.diff.startsWith('@@ ')) return item;

  const detail = JSON.parse(activityDetail(item).bytes);
  if (detail.truncated || detail.files.length !== 2) return item;
  const cumulative = detail.files.find(file => file.kind === 'update' && patchDigest(file.diff) === digest);
  const toolEdit = detail.files.find(file => file.path === change.path);
  if (!cumulative || !toolEdit || cumulative === toolEdit || !change.path.endsWith(`/${cumulative.path}`)
    || cumulative.path.split('/').some(part => !part || part === '.' || part === '..')) return item;
  const patch = normalizedPatch(cumulative.diff);
  const hunk = patch.indexOf('\n@@ ');
  if (hunk < 0 || /^(?:rename |copy |new file mode |deleted file mode |Binary files |GIT binary patch)/mu.test(patch.slice(0, hunk))
    || patch.slice(hunk + 1) !== normalizedPatch(change.diff)) return item;

  // In the audited local app-server version, only apply_patch updates the
  // turn tracker. A complete single edit emitted before its matching cumulative
  // patch identifies the same file even when the tracker uses a Git-relative path.
  return activityItem({ id: item.id, type: 'fileChange', status: 'completed', changes: [cumulative] }, imageKey);
}

function acknowledgedActivities(record, live, imageKey, auditedFileTracker) {
  if (!live.final || !record || record.running) return null;
  const activities = [];
  for (const item of live.items.values()) {
    const stored = record.items.get(item.id);
    if (stored && itemEvidence(stored) === itemEvidence(item)) continue;
    const derived = live.derived.has(item.id);
    if (!record.fullItems || (!derived && !(item.kind === 'diff' && live.fileChanges.size))) return null;
    if (item.kind === 'diff') {
      const storedEdits = storedFileChanges(record, imageKey);
      for (const [id, detailId] of live.fileChanges) {
        if (!detailId || storedEdits.get(id) !== detailId) return null;
      }
      // A complete history may include more edits than the live subscription.
      // Keep its diff when an older cumulative event could hide those files.
      if (storedEdits.size !== live.fileChanges.size) continue;
    }
    if (derived) activities.push(item.kind === 'diff' && auditedFileTracker
      ? reconciledSingleFileDiff(item, record, live, imageKey) : item);
  }
  return activities;
}

function terminalDiffs(items, itemTurns) {
  const last = new Map(), diffs = new Map();
  items.forEach((item, index) => {
    const turn = itemTurns.get(item.id);
    if (turn === undefined) return;
    last.set(turn, index);
    if (item.kind === 'diff' && item.role === 'activity') {
      if (!diffs.has(turn)) diffs.set(turn, []);
      diffs.get(turn).push(item);
    }
  });
  return items.flatMap((item, index) => {
    const turn = itemTurns.get(item.id);
    return [...(turn !== undefined && item.kind === 'diff' && item.role === 'activity' ? [] : [item]),
      ...(last.get(turn) === index ? diffs.get(turn) ?? [] : [])];
  });
}
function compactTurnPresentation(items) {
  const firstByTurn = new Map();
  for (const item of items) {
    if (typeof item.turnId !== 'string') continue;
    const first = firstByTurn.get(item.turnId);
    if (!first) { firstByTurn.set(item.turnId, item); continue; }
    for (const field of ['turnStatus', 'turnDurationMs']) {
      if (first[field] === undefined && item[field] !== undefined) first[field] = item[field];
      delete item[field];
    }
  }
  return firstByTurn;
}
function boundedSnapshot(snapshot) {
  const originalTitle = snapshot.title;
  const bounded = { ...snapshot, title: [...originalTitle].slice(0, 512).join(''), items: [], historyTruncated: true };
  if (snapshot.historyDetailsOmitted === true) bounded.historyDetailsOmitted = true;
  else delete bounded.historyDetailsOmitted;
  let truncated = snapshot.historyTruncated === true || snapshot.historyDetailsOmitted === true || originalTitle !== bounded.title;
  const presentations = new Map();
  const fits = () => Buffer.byteLength(JSON.stringify(bounded), 'utf8') <= SNAPSHOT_BYTES;
  for (let index = snapshot.items.length - 1; index >= 0; index--) {
    const originalItem = snapshot.items[index];
    if (originalItem.role === 'activity') continue;
    const item = { ...originalItem, text: imageMessageText(originalItem),
      ...(originalItem.images ? { images: originalItem.images.map(({ id, name, index, url, syntax, linkIndex, label }) => ({ id, name,
        ...(index !== undefined ? { index } : {}), ...(url ? { url } : {}), ...(syntax ? { syntax } : {}),
        ...(linkIndex !== undefined ? { linkIndex } : {}), ...(label !== undefined ? { label } : {}) })) } : {}),
      ...(originalItem.files ? { files: originalItem.files.map(({ id, name, kind, index, syntax, label, previewImageId, preview, line }) => ({ id, name, kind,
        ...(preview ? { preview, ...(line && { line }) } : {}),
        ...(index !== undefined ? { index, syntax } : {}), ...(label !== undefined ? { label } : {}), ...(previewImageId ? { previewImageId } : {}) })) } : {}) };
    delete item[USER_SOURCE_TEXT];
    delete item[NATIVE_INPUT_DIGEST];
    delete item[NATIVE_INPUT_ID];
    delete item[DISPLAY_ONLY_INPUT];
    delete item.receiptName;
    if (item.source) item.source = { kind: item.source.kind };
    if (item.attachmentImageIndices) item.attachmentImageIndices = [...item.attachmentImageIndices];
    if (item.presentation) { presentations.set(item.id, safeUserPresentation(item.presentation)); delete item.presentation; }
    bounded.items.unshift(item);
    if (fits()) continue;
    truncated = true;
    // Preserve a tail of the oldest included message; newest messages stay in order.
    const original = item.text;
    // Truncation changes Markdown token positions. Do not bind references from
    // the full reply to a different image in its truncated tail.
    if (item.role === 'assistant') { delete item.images; delete item.files; }
    else for (const image of item.images ?? []) delete image.index;
    delete item.attachmentImageIndices;
    presentations.delete(item.id);
    let low = 0, high = original.length;
    item.text = '';
    if (!fits()) { bounded.items.shift(); break; }
    while (low < high) {
      const size = Math.ceil((low + high) / 2);
      item.text = original.slice(-size);
      if (fits()) low = size;
      else high = size - 1;
    }
    let start = original.length - low;
    // Avoid starting at the second half of an emoji surrogate pair.
    if (start > 0 && /[\uDC00-\uDFFF]/.test(original[start]) && /[\uD800-\uDBFF]/.test(original[start - 1])) start++;
    item.text = original.slice(start);
    break;
  }
  // The selected dialogue suffix and every retained text byte are fixed above.
  // Repeating presentation metadata on every item can consume several KiB in
  // long turns. One anchor per visible turn is enough for all its cards/body.
  const turnAnchors = compactTurnPresentation(bounded.items);
  const originals = snapshot.items.filter(item => item.role === 'activity').reverse();
  const important = originals.filter(item => ['diff', 'plan'].includes(item.kind));
  const ordinary = originals.filter(item => !['diff', 'plan'].includes(item.kind));
  const selected = new Map();
  const stub = original => ({ id: original.id, role: 'activity', text: original.text, kind: original.kind,
    detailId: original.detailId, ...(original.status ? { status: original.status } : {}),
    ...(original.invalidChanges ? { invalidChanges: true } : {}),
    ...(original.turnId ? { turnId: original.turnId } : {}),
    ...(!turnAnchors.has(original.turnId) && original.turnStatus ? { turnStatus: original.turnStatus } : {}),
    ...(!turnAnchors.has(original.turnId) && original.turnDurationMs !== undefined ? { turnDurationMs: original.turnDurationMs } : {}) });
  const include = original => {
    const item = stub(original); bounded.items.push(item);
    // Keep the read handle even if optional turn presentation cannot fit.
    if (!fits()) { delete item.turnStatus; delete item.turnDurationMs; }
    if (!fits()) { bounded.items.pop(); truncated = true; return false; }
    selected.set(original.id, item);
    if (item.turnId && !turnAnchors.has(item.turnId)) turnAnchors.set(item.turnId, item);
    return true;
  };
  // Reserve lightweight entries for every important artifact before allocating
  // previews or old tool rows. Details still use the existing activity-request.
  let missingImportant = false;
  for (const original of important) if (!include(original)) missingImportant = true;
  // Optional user plan/question previews follow dialogue in the budget. They
  // never evict an important activity handle or the user's original text.
  for (const item of bounded.items) {
    if (presentations.has(item.id)) {
      item.presentation = presentations.get(item.id);
      if (!fits()) { delete item.presentation; truncated = true; }
    }
  }
  for (const original of important) {
    const item = selected.get(original.id);
    if (!item) continue;
    if (original.summary) {
      item.summary = { fileCount: original.summary.fileCount, added: original.summary.added, removed: original.summary.removed,
        files: original.summary.files.map(({ path, added, removed }) => ({ path, added, removed })), remaining: original.summary.remaining };
      if (!fits()) { delete item.summary; truncated = true; }
    }
    if (original.preview) {
      item.preview = original.preview;
      if (!fits()) { delete item.preview; truncated = true; }
    }
  }
  // Do not replace an omitted Diff/plan with unrelated, smaller tool rows.
  if (!missingImportant) for (const original of ordinary) include(original);
  const omittedActivities = originals.length - selected.size;
  if (omittedActivities) {
    bounded.omittedActivities = omittedActivities;
    if (!fits()) delete bounded.omittedActivities;
    truncated = true;
  }
  const order = new Map(snapshot.items.map((item, index) => [item.id, index]));
  bounded.items.sort((a, b) => order.get(a.id) - order.get(b.id));
  compactTurnPresentation(bounded.items);
  if (bounded.items.length !== snapshot.items.length) truncated = true;
  if (!truncated) delete bounded.historyTruncated;
  return bounded;
}

// This adapter limits RPC/data scope, not the actions an agent can infer from a prompt.
// Only the local host may submit input authorized by its message policy or an owner decision.
// The caller owns the RPC connection and must disconnect it after closing this adapter.
export class ScopedThread extends EventEmitter {
  constructor({ rpc, threadId, ownerName, authorEvidence, onAuthorsChanged, importAttachments }) {
    super();
    if (!rpc?.request || typeof threadId !== 'string' || !threadId) throw new Error('A fixed thread and RPC client are required');
    this.rpc = rpc;
    this.threadId = threadId;
    this._importAttachments = importAttachments;
    this._imageKey = randomBytes(32);
    this._authors = ownerName === undefined ? null : new MessageAuthors(ownerName, { evidence: authorEvidence, onChange: onAuthorsChanged });
    this._snapshot = { type: 'snapshot', title: '共享会话', items: [], status: 'offline', revision: 0,
      capabilities: ['file-original', 'activity-details'],
      ...(rpc.capabilities?.transport === 'desktop-app-tools' ? { desktopBridge: true } : {}),
      // Tells guests and Agents which product runs the shared conversation.
      ...(rpc.capabilities?.transport === 'claude-code' ? { hostAgent: 'claude-code' } : {}) };
    this._turns = new Map();
    this._itemTurns = new Map();
    this._turnPresentation = new Map();
    // Live events can lead thread/read's persisted history. Retain only the
    // unacknowledged event overlay, then release it when history catches up.
    this._liveTurns = new Map();
    this._liveItems = 0;
    this._liveTextBytes = 0;
    this._liveImageBytes = 0;
    this._retainedActivities = new Map();
    this._retainedActivityBytes = 0;
    this._omittedLiveActivities = false;
    this._settledEventTurns = new Set();
    this._submissions = new Map();
    this._submissionTail = Promise.resolve();
    this._started = false;
    this._closed = false;
    this._change = 0;
    this._nativeApprovalPending = false;
    this._nativeApprovalRevision = 0;
    this._onNotification = message => this._notification(message);
    this._onServerRequest = message => this._serverRequest(message);
    this._onClosed = reason => {
      if (reason?.code) this.emit('backend-failure', reason.code);
      this._publish({ status: 'offline' });
    };
  }

  get snapshot() {
    // Grouping IDs are room-local presentation keys, never native turn handles.
    const items = this._snapshot.items.map(item => {
      const turnId = this._itemTurns.get(item.id);
      const { turnStatus, turnDurationMs } = this._turnPresentation.get(turnId) ?? {};
      return turnId === undefined ? item : { ...item,
        turnId: createHmac('sha256', this._imageKey).update(JSON.stringify(['turn', turnId])).digest('hex'),
        ...(turnStatus ? { turnStatus } : {}), ...(turnDurationMs !== undefined ? { turnDurationMs } : {}) };
    });
    return boundedSnapshot({ ...this._snapshot, items: this._authors ? this._authors.decorate(items) : items });
  }

  // Host-protocol owner export only. Guest access still uses hasImage/hasFile.
  async readExportAttachment(id, representation = 'original') {
    const locate = () => {
      if (this._closed || this._snapshot.status === 'offline') throw new Error('Unavailable');
      for (const item of this._snapshot.items) {
        const image = item.images?.find(ref => ref.id === id);
        if (image) return { image };
        const file = item.files?.find(ref => ref.id === id && !ref.preview);
        if (file) return { file };
      }
      throw new Error('Unavailable');
    };
    const { image, file } = locate();
    const result = image ? await readImage(image) : await readFilePreview(file, { representation });
    locate();
    return result;
  }

  hasImage(id) {
    return !this._closed && this._snapshot.status !== 'offline'
      && this.snapshot.items.some(item => item.images?.some(image => image.id === id));
  }

  async readImage(id) {
    if (!this.hasImage(id)) throw new Error('Unavailable image');
    const ref = this._snapshot.items.flatMap(item => item.images ?? []).find(image => image.id === id);
    const result = await readImage(ref);
    if (!this.hasImage(id)) throw new Error('Unavailable image');
    return result;
  }

  hasFile(id) {
    return !this._closed && this._snapshot.status !== 'offline'
      && this.snapshot.items.some(item => item.files?.some(file => file.id === id));
  }

  async readFile(id, options) {
    if (!this.hasFile(id)) throw new Error('Unavailable file');
    const ref = this._snapshot.items.flatMap(item => item.files ?? []).find(file => file.id === id);
    const result = await readFilePreview(ref, options);
    if (!this.hasFile(id)) throw new Error('Unavailable file');
    return result;
  }

  hasActivity(id) {
    return !this._closed && this._snapshot.status !== 'offline'
      && this.snapshot.items.some(item => item.role === 'activity' && item.detailId === id);
  }

  async readActivity(id) {
    if (!this.hasActivity(id)) throw new Error('Unavailable activity');
    const item = this._snapshot.items.find(item => item.role === 'activity' && item.detailId === id);
    const result = activityDetail(item);
    if (!this.hasActivity(id)) throw new Error('Unavailable activity');
    return result;
  }

  async start() {
    if (this._closed) throw new Error('Scoped thread is closed');
    if (this._started) return this.snapshot;
    if (this._startPromise) return this._startPromise;
    this._startPromise = this._start();
    try { return await this._startPromise; }
    finally { this._startPromise = null; }
  }

  async _start() {
    // Check the selected thread before subscribing. Never list or discover other threads.
    const read = await this.rpc.request('thread/read', { threadId: this.threadId, includeTurns: true });
    this._validateThread(read);
    if (this._closed) throw new Error('Scoped thread is closed');
    this._observeNativeApproval(read.thread.status, { fromInitialRead: true });
    this._load(read.thread);
    this.rpc.on('notification', this._onNotification);
    this.rpc.on('serverRequest', this._onServerRequest);
    this.rpc.on('closed', this._onClosed);
    try {
      if (this.rpc.capabilities?.updates === 'polling') {
        // Binding the first read already starts the polling timer. The bridge
        // has no resume operation, so another read would be redundant here.
        this._started = true;
        return this.snapshot;
      }
      const resumed = await this.rpc.request('thread/resume', { threadId: this.threadId });
      this._validateThread(resumed);
      if (this._closed) throw new Error('Scoped thread is closed');
      this._started = true;
      // read is authoritative even if resume was configured to omit old turns.
      await this.refresh();
      return this.snapshot;
    } catch (error) {
      this._detach();
      this._started = false;
      this._publish({ status: 'offline' });
      throw error;
    }
  }

  _validateThread(result) {
    if (result?.thread?.id !== this.threadId) {
      this.close();
      throw new Error('Backend returned a different thread; sharing stopped');
    }
  }

  async refresh() {
    if (this._closed) throw new Error('Scoped thread is closed');
    if (this._refreshPromise) return this._refreshPromise;
    this._refreshPromise = (async () => {
      const change = this._change;
      const approvalRevision = this._nativeApprovalRevision;
      const result = await this.rpc.request('thread/read', { threadId: this.threadId, includeTurns: true });
      this._validateThread(result);
      if (this._closed) return this.snapshot;
      // A request or newer status may have arrived after this read began.
      if (approvalRevision === this._nativeApprovalRevision) this._observeNativeApproval(result.thread.status);
      // A response requested before a live delta must not overwrite that newer text.
      if (change === this._change) this._load(result.thread);
      else this._scheduleRefresh();
      return this.snapshot;
    })();
    try { return await this._refreshPromise; }
    finally { this._refreshPromise = null; }
  }

  _load(thread) {
    this.localProject = typeof thread.cwd === 'string' && thread.mode !== 'durable'
      && (thread.environments === undefined || Array.isArray(thread.environments) && thread.environments.every(env => env?.environmentId === 'local')) ? thread.cwd : null;
    const appServerAgent = this.rpc.initialization?.userAgent;
    const auditedFileTracker = this.rpc.localAppServer === true && thread.cliVersion === FILE_CHANGE_TRACKER_VERSION
      && typeof appServerAgent === 'string' && appServerAgent.split(' ', 1)[0].endsWith(`/${FILE_CHANGE_TRACKER_VERSION}`)
      && Array.isArray(thread.environments) && thread.environments.length === 1 && thread.environments[0]?.environmentId === 'local';
    const records = new Map();
    for (const turn of Array.isArray(thread.turns) ? thread.turns : []) {
      if (typeof turn.id !== 'string') continue;
      const rawItems = Array.isArray(turn.items) ? turn.items : [];
      const presentation = nativePresentation(turn, this._pendingError);
      const record = { running: running(turn), presentation, items: new Map(), rawItems,
        fullItems: turn.itemsView === 'full' && Array.isArray(turn.items) && Boolean(presentation.turnStatus)
          && thread.historyDetailsOmitted !== true };
      for (const raw of aggregateTurnActivities(turn.id, turn.diff, rawItems, turn.status, turn.cwd)) {
        const item = textItem(raw, this._imageKey, this._importAttachments);
        if (item && !record.items.has(item.id)) record.items.set(item.id, item);
      }
      records.set(turn.id, record);
    }
    for (const [turnId, live] of this._liveTurns) {
      let record = records.get(turnId);
      // A fresh read may be the first confirmation of a failure when the
      // completion event was missed. A stale live start cannot mask it.
      if (!live.final && !record?.running && record?.presentation.notice) {
        live.running = false;
        live.final = true;
        live.presentation = record.presentation;
      }
      const activities = acknowledgedActivities(record, live, this._imageKey, auditedFileTracker);
      if (activities) {
        // Once reconciled, later reads can reflect an owner's history rollback.
        // Rollback while events are still ahead of persistence is ambiguous;
        // this prototype requires stopping/restarting sharing for that case.
        if (activities.length) this._retainActivities(turnId, record, activities);
        this._forgetLiveTurn(turnId);
        this._settledEventTurns.add(turnId);
        if (this._settledEventTurns.size > LIVE_TURN_LIMIT) this._settledEventTurns.delete(this._settledEventTurns.values().next().value);
        continue;
      }
      if (!record) { record = { running: live.running, presentation: {}, items: new Map() }; records.set(turnId, record); }
      record.running = live.running;
      // A completion event supersedes stale running metadata. Do not invent
      // timing when that event did not include it; a reconciled read restores
      // any duration subsequently supplied by persisted history.
      record.presentation = live.final ? { ...live.presentation } : { ...record.presentation, ...live.presentation };
      for (const [id, item] of live.items) record.items.set(id, item);
    }
    // Retained activities only decorate the same persisted turn. They never
    // supply a missing turn or overwrite a newer authoritative presentation.
    for (const [turnId, entry] of this._retainedActivities) {
      const record = records.get(turnId);
      if (!record?.fullItems || record.running || activityAnchor(record, this._imageKey, entry.includesDiff) !== entry.anchor) {
        this._dropActivities(turnId); continue;
      }
      for (const item of entry.items) record.items.set(item.id, item);
    }
    const turns = new Map(), itemTurns = new Map(), presentations = new Map(), items = [];
    for (const [turnId, record] of records) {
      turns.set(turnId, record.running);
      presentations.set(turnId, record.presentation);
      for (const item of record.items.values()) {
        if (itemTurns.has(item.id)) continue;
        itemTurns.set(item.id, turnId);
        items.push(item);
      }
    }
    this._threadNotice = nativeThreadNotice(thread.status);
    const pending = this._pendingError;
    if (pending) {
      const before = this._snapshot.items.filter(item => this._itemTurns.get(item.id) === pending.turnId);
      const after = records.get(pending.turnId)?.items;
      const progressed = after && (after.size > before.length || before.some(item => {
        const next = after.get(item.id);
        return next && (next.text.length > item.text.length || item.status === 'running' && next.status === 'completed');
      }));
      if (!turns.get(pending.turnId) || presentations.get(pending.turnId)?.notice
        || liveNotice(pending) && (progressed || this._threadNotice || waitingOnApproval(thread.status))) {
        this._pendingError = undefined;
      }
    }
    this._turns = turns;
    this._itemTurns = itemTurns;
    this._turnPresentation = presentations;
    // A lagging top-level "active" status must not undo an observed completion.
    const active = [...turns.values()].some(Boolean) || (turns.size === 0 && thread.status?.type === 'active');
    let livePolledItems;
    if (this._authors && this._started && this.rpc.capabilities?.updates === 'polling') {
      const previous = new Set(this._snapshot.items.map(item => item.id));
      const anchor = items.findLastIndex(item => previous.has(item.id));
      // An older page recovered after a truncated read is history, not a new
      // Desktop input. Only consider items appended after the known timeline.
      if (anchor >= 0 || !previous.size && !this._snapshot.historyTruncated) {
        livePolledItems = new Set(items.slice(anchor + 1).map(item => item.id));
      }
    }
    this._dialogueComplete = thread.dialogueComplete === true;
    this._publish({ title: typeof thread.name === 'string' && thread.name.trim() ? thread.name : '共享会话', items,
      historyTruncated: thread.historyTruncated === true,
      historyDetailsOmitted: thread.historyDetailsOmitted === true || this._omittedLiveActivities, status: active ? 'running' : 'idle' }, null, livePolledItems);
  }

  _retainActivities(turnId, record, items) {
    const bytes = items.reduce((total, item) => total + liveTextBytes(item), 0);
    this._dropActivities(turnId);
    if (bytes > LIVE_TEXT_BYTES) { this._omittedLiveActivities = true; return; }
    while (this._retainedActivities.size >= LIVE_TURN_LIMIT || this._retainedActivityBytes + bytes > LIVE_TEXT_BYTES) {
      this._dropActivities(this._retainedActivities.keys().next().value);
      this._omittedLiveActivities = true;
    }
    const includesDiff = items.some(item => item.kind === 'diff');
    this._retainedActivities.set(turnId, { anchor: activityAnchor(record, this._imageKey, includesDiff), items, bytes, includesDiff });
    this._retainedActivityBytes += bytes;
  }

  _dropActivities(turnId) {
    const entry = this._retainedActivities.get(turnId);
    if (!entry) return;
    this._retainedActivityBytes -= entry.bytes;
    this._retainedActivities.delete(turnId);
  }

  _rememberTurn(turnId, active, final = false, presentation) {
    let live = this._liveTurns.get(turnId);
    if (!live) {
      if (this._liveTurns.size >= LIVE_TURN_LIMIT) { this._liveLimit(); return null; }
      live = { running: active, final, presentation: presentation ?? {}, items: new Map(), derived: new Set(), fileChanges: new Map() };
      this._liveTurns.set(turnId, live);
    } else { live.running = active; live.final = final; if (presentation) live.presentation = presentation; }
    return live;
  }

  _rememberItem(turnId, item, { derived = false, fileChange, completed = false } = {}) {
    let live = this._liveTurns.get(turnId);
    if (!live) live = this._rememberTurn(turnId, Boolean(this._turns.get(turnId)));
    if (!live) return false;
    const previous = live.items.get(item.id);
    const itemCount = this._liveItems + (previous ? 0 : 1) + (fileChange && !live.fileChanges.has(fileChange.id) ? 1 : 0);
    const cost = liveTextBytes;
    const bytes = this._liveTextBytes + cost(item) - (previous ? cost(previous) : 0);
    const imageBytes = this._liveImageBytes + inlineImageBytes(item) - (previous ? inlineImageBytes(previous) : 0);
    if (itemCount > LIVE_ITEM_LIMIT || bytes > LIVE_TEXT_BYTES || imageBytes > 32 * 1024 * 1024) { this._liveLimit(); return false; }
    this._liveItems = itemCount;
    this._liveTextBytes = bytes;
    this._liveImageBytes = imageBytes;
    live.items.set(item.id, item);
    if (derived) live.derived.add(item.id);
    else if (item.kind !== 'diff') live.derived.delete(item.id);
    if (fileChange) {
      const detailId = fileChangeEvidence(fileChange, this._imageKey);
      live.fileChanges.set(fileChange.id, detailId);
      if (live.observedStart) {
        live.completedFileChange = completed && fileChange.status === 'completed' && detailId ? { id: fileChange.id, detailId } : null;
      }
    }
    return true;
  }

  _forgetLiveTurn(turnId) {
    const live = this._liveTurns.get(turnId);
    if (!live) return;
    this._liveItems -= live.items.size + live.fileChanges.size;
    for (const item of live.items.values()) {
      this._liveTextBytes -= liveTextBytes(item);
      this._liveImageBytes -= inlineImageBytes(item);
    }
    this._liveTurns.delete(turnId);
  }

  _liveLimit() {
    this.close();
    this.emit('fault', { code: 'live-buffer-limit' });
  }

  _publish(update, liveItemId = null, livePolledItems) {
    if (this._closed) return;
    if (update.status === 'offline') this._threadNotice = this._pendingError = undefined;
    if (update.items) update = { ...update, items: terminalDiffs(update.items, this._itemTurns) };
    if (update.items && this._authors) {
      try { this._authors.observe(authorItems(update.items), this._itemTurns, liveItemId, livePolledItems); }
      catch { this.close(); this.emit('fault', { code: 'author-metadata-limit' }); return; }
    }
    this._change++;
    this._snapshot = { ...this._snapshot, ...update, revision: this._snapshot.revision + 1 };
    this.emit('snapshot', this.snapshot);
  }

  _scheduleRefresh() {
    if (this._closed || this._refreshTimer) return;
    this._refreshTimer = setTimeout(() => {
      this._refreshTimer = null;
      this.refresh().catch(error => this.emit('fault', { code: error?.code ?? 'refresh-failed' }));
    }, 100);
    this._refreshTimer.unref?.();
  }

  _publishLiveItem(turnId, raw, evidence) {
    const item = textItem(raw, this._imageKey);
    if (!item) return;
    const previousTurn = this._itemTurns.get(item.id);
    if (previousTurn !== undefined && previousTurn !== turnId) return;
    const index = this._snapshot.items.findIndex(value => value.id === item.id);
    if (index !== -1 && this._snapshot.items[index].role !== item.role) return;
    if (!this._rememberItem(turnId, item, evidence)) return;
    const previous = this._snapshot.items[index];
    if (!previous || previous.text !== item.text || previous.detailId !== item.detailId) this._observeProgress(turnId);
    this._itemTurns.set(item.id, turnId);
    const items = this._snapshot.items.slice();
    if (index === -1) items.push(item);
    else items[index] = item;
    this._publish({ items }, item.id);
  }

  _observeProgress(turnId) {
    if (this._pendingError?.turnId === turnId && liveNotice(this._pendingError)) this._pendingError = undefined;
    const presentation = this._turnPresentation.get(turnId);
    if (presentation?.turnStatus === 'running' && presentation.notice) {
      delete presentation.notice;
      delete presentation.empty;
    }
  }

  _acceptsTurnEvents(turnId) {
    return this._turns.has(turnId) && (this._turns.get(turnId) || !this._settledEventTurns.has(turnId));
  }

  _notification(message) {
    if (this._closed) return;
    const p = message?.params;
    // No fallback to an item ID or a remembered turn: notifications must name this thread.
    if (!p || p.threadId !== this.threadId) return;
    const unsettled = this._acceptsTurnEvents(p.turnId);
    switch (message.method) {
      case 'error': {
        if (!this._turns.get(p.turnId) || typeof p.willRetry !== 'boolean'
          || !p.error || typeof p.error !== 'object' || Array.isArray(p.error)) return;
        // An error alone does not end a turn. Only an explicit retry or
        // misalignment block gets live UI. A final error can supply the
        // reason on completion.
        const notice = nativeErrorNotice(p.error, p.willRetry ? 'retrying' : 'failed');
        const previous = liveNotice(this._pendingError);
        this._pendingError = { turnId: p.turnId, willRetry: p.willRetry, notice };
        if (previous || liveNotice(this._pendingError)) this._publish({});
        if (!p.willRetry) this._scheduleRefresh();
        break;
      }
      case 'thread/approval/changed':
        if (p.pending === true) this._clearRetryForApproval();
        if (typeof p.pending === 'boolean') this.emit('approval-state', { pending: p.pending });
        break;
      case 'item/userMessage/observed': {
        // Desktop patches carry whole state, not app-server item events. Keep
        // their live author evidence separate from the text overlay: native
        // state remains authoritative for text, completion and rollback.
        if (!this._authors || typeof p.turnId !== 'string') return;
        const item = textItem(p.item, this._imageKey);
        if (item?.role !== 'user') return;
        const previousTurn = this._itemTurns.get(item.id);
        if (previousTurn !== undefined && previousTurn !== p.turnId) return;
        try { this._authors.observe(authorItems([item]), new Map([[item.id, p.turnId]]), item.id); }
        catch { this.close(); this.emit('fault', { code: 'author-metadata-limit' }); return; }
        this._scheduleRefresh();
        break;
      }
      case 'turn/started': {
        if (typeof p.turn?.id !== 'string') return;
        if (this._settledEventTurns.has(p.turn.id)) { this._scheduleRefresh(); return; }
        const presentation = { ...turnPresentation(p.turn), turnStatus: 'running' };
        const live = this._rememberTurn(p.turn.id, true, false, presentation);
        if (!live) return;
        if (this.rpc.localAppServer === true && !this._turns.has(p.turn.id)) live.observedStart = true;
        this._turnPresentation.set(p.turn.id, presentation);
        this._turns.set(p.turn.id, true);
        this._pendingError = this._threadNotice = undefined;
        this._publish({ status: 'running' });
        break;
      }
      case 'turn/completed': {
        if (!this._acceptsTurnEvents(p.turn?.id)) { this._scheduleRefresh(); return; }
        const presentation = nativePresentation(p.turn, this._pendingError);
        if (presentation.empty && [...this._itemTurns.values()].includes(p.turn.id)) delete presentation.empty;
        if (this._pendingError?.turnId === p.turn.id) this._pendingError = undefined;
        if (!this._rememberTurn(p.turn.id, false, true, presentation)) return;
        this._turnPresentation.set(p.turn.id, presentation);
        this._turns.set(p.turn.id, false);
        const active = [...this._turns.values()].some(Boolean);
        if (!active) this._threadNotice = undefined;
        this._publish({ status: active ? 'running' : 'idle' });
        this._scheduleRefresh();
        break;
      }
      case 'turn/diff/updated':
      case 'turn/plan/updated': {
        if (!unsettled) return;
        const live = this._liveTurns.get(p.turnId);
        if (message.method === 'turn/diff/updated' && live?.observedStart) {
          const digest = live.completedFileChange && singlePatchDigest(p.diff);
          live.cumulativePatch = digest ? { ...live.completedFileChange, digest } : null;
        }
        const raw = message.method === 'turn/plan/updated'
          ? { id: `${p.turnId}:plan`, type: 'todo-list', explanation: p.explanation, plan: p.plan }
          : this._combinedDiff(p.turnId, null, p.diff);
        this._publishLiveItem(p.turnId, raw, { derived: true });
        break;
      }
      case 'item/started':
      case 'item/completed': {
        if (!unsettled) { this._scheduleRefresh(); return; }
        const fileChange = p.item?.type === 'fileChange' ? projectActivity(p.item) : undefined;
        const raw = fileChange ? this._combinedDiff(p.turnId, p.item) : p.item;
        this._publishLiveItem(p.turnId, raw, { fileChange, completed: message.method === 'item/completed' });
        break;
      }
      case 'item/agentMessage/delta': {
        if (typeof p.delta !== 'string' || !unsettled || this._itemTurns.get(p.itemId) !== p.turnId) return;
        const index = this._snapshot.items.findIndex(item => item.id === p.itemId && item.role === 'assistant');
        if (index === -1) return;
        const items = this._snapshot.items.slice();
        items[index] = textItem({ id: p.itemId, type: 'agentMessage', phase: items[index].phase,
          text: items[index].text + p.delta }, this._imageKey);
        if (!this._rememberItem(p.turnId, items[index])) return;
        this._observeProgress(p.turnId);
        this._publish({ items });
        break;
      }
      case 'thread/status/changed':
        this._observeNativeApproval(p.status);
        if (p.status?.type === 'idle' || p.status?.type === 'systemError'
          || (p.status?.type === 'active' && Array.isArray(p.status.activeFlags))) {
          const previous = this._threadNotice;
          this._threadNotice = nativeThreadNotice(p.status);
          const clearPending = liveNotice(this._pendingError) && (this._threadNotice || p.status.type !== 'active' || waitingOnApproval(p.status));
          if (clearPending) this._pendingError = undefined;
          if (clearPending || previous?.kind !== this._threadNotice?.kind) this._publish({});
        }
        this._scheduleRefresh();
        break;
      case 'thread/name/updated':
        this._scheduleRefresh();
        break;
      // Unknown methods, child-agent events, tool output and reasoning never reach guests.
      default: break;
    }
  }

  _combinedDiff(turnId, incoming, diff) {
    const previous = this._snapshot.items.filter(item => this._itemTurns.get(item.id) === turnId && item.kind === 'diff')
      .map(item => ({ id: item.id, type: 'fileChange', status: item.status,
        changes: JSON.parse(activityDetail(item).bytes).files.map(file => ({ ...file, kind: { type: file.kind } })) }));
    // Some transports deliver the already normalized aggregate as an item.
    if (incoming && previous.length === 1 && incoming.id === previous[0].id) return incoming;
    return aggregateTurnActivities(turnId, diff, [...previous, ...(incoming ? [incoming] : [])],
      incoming?.status ?? (this._turns.get(turnId) ? 'running' : 'completed')).find(item => item.type === 'fileChange');
  }

  _observeNativeApproval(status, { fromInitialRead = false } = {}) {
    // App tools can emit their first approval change before we subscribe.
    // Seed from that validated read, then follow explicit adapter changes.
    const appToolsInitialRead = fromInitialRead && this.rpc.capabilities?.transport === 'desktop-app-tools';
    if (this.rpc.localAppServer !== true && !appToolsInitialRead) return;
    if (status?.type === 'idle') this._setNativeApprovalPending(false);
    else if (status?.type === 'active' && Array.isArray(status.activeFlags)
      && status.activeFlags.every(flag => typeof flag === 'string')) {
      this._setNativeApprovalPending(status.activeFlags.includes('waitingOnApproval'));
    }
  }

  _clearRetryForApproval() {
    if (!this._pendingError?.willRetry) return;
    this._pendingError = undefined;
    this._publish({});
  }

  _setNativeApprovalPending(pending) {
    if (pending) this._clearRetryForApproval();
    this._nativeApprovalRevision++;
    if (this._nativeApprovalPending === pending) return;
    this._nativeApprovalPending = pending;
    this.emit('approval-state', { pending });
  }

  _serverRequest(message) {
    const p = message?.params;
    if (this._closed || p?.threadId !== this.threadId || !APPROVALS.has(message.method)) return;
    if (p.turnId !== undefined && !this._turns.has(p.turnId)) return;
    // Owner-only signal. Never send an answer: Desktop remains the approval authority.
    if (this.rpc.localAppServer === true) this._setNativeApprovalPending(true);
    this.emit('approval-pending', { type: 'approval-pending', kind: message.method });
  }

  async submitApproved(text, requestId, { canDispatch, author, authorRole, attachments = [], clientUserMessageId: requestedInputId } = {}) {
    if (!trustedAttachments(attachments)) throw new Error('Untrusted attachments');
    if (typeof text !== 'string' || (!text.trim() && !attachments.length) || text.length > 8000) throw new Error('Prompt must contain text or attachments (maximum 8000 characters)');
    if (typeof requestId !== 'string' || !UUID.test(requestId)) throw new Error('A UUID request ID is required');
    if (canDispatch !== undefined && typeof canDispatch !== 'function') throw new Error('Dispatch authorization must be a local callback');
    requestId = requestId.toLowerCase();
    const saved = this._submissions.get(requestId);
    if (saved) {
      if (saved.text !== text || saved.attachments.length !== attachments.length || saved.attachments.some((a, i) => a !== attachments[i])) throw new Error('Request ID already used with a different prompt');
      return saved.result;
    }
    if (!this._started || this._closed || this._snapshot.status === 'offline') throw new Error('Shared thread is not connected');
    // Never evict IDs and accidentally permit an old accepted input to execute again.
    if (this._submissions.size >= 1000) throw new Error('Submission limit reached; start a new sharing session');
    const result = this._submissionTail.then(async () => {
      if (this._closed || this._snapshot.status === 'offline') throw new Error('Shared thread is not connected');
      // Admission can be revoked while an earlier submission is awaiting its RPC.
      // Recheck immediately before dispatch; never turn a stale owner click into work.
      if (canDispatch && canDispatch() !== true) {
        const error = new Error('Submission authorization was revoked before dispatch');
        error.code = 'SUBMISSION_REVOKED';
        throw error;
      }
      let response;
      const newlyRetained = [];
      // Check the Desktop state before recording attribution or retaining files.
      this.rpc.validateSubmission?.();
      try { if (attachments.length) this.rpc.validateUploadedAttachments?.(); for (const a of attachments) a.verify(); }
      catch { throw Object.assign(new Error('Attachment changed or was revoked'), { code: 'ATTACHMENT_INVALID' }); }
      const input = attachmentInput(text, attachments);
      // A host provider passes its delivery ID so the session echoes it back.
      const clientUserMessageId = this.rpc.supportsClientMessageId === true
        ? (typeof requestedInputId === 'string' && UUID.test(requestedInputId) ? requestedInputId.toLowerCase() : randomUUID()) : undefined;
      const attribution = author && this._authors ? this._authors.begin(requestId, input[0].text, author, { clientUserMessageId }) : null;
      try {
        const request = { threadId: this.threadId, input,
          ...(clientUserMessageId !== undefined ? { clientUserMessageId } : {}),
          ...(attachments.length && this.rpc.supportsUploadedAttachments ? { attachments } : {}) };
        // RpcClient's third argument is a numeric timeout. Only the app bridge
        // accepts a local dispatch callback there; preserve older transports.
        if (this.rpc.capabilities?.submission === 'native-queue') {
          // Only transports that state relayAuthor accept a display name here.
          const relay = this.rpc.capabilities?.relayAuthor === true && typeof author?.name === 'string'
            ? { author: author.name, authorRole: authorRole === 'agent' ? 'agent' : 'guest' } : {};
          response = await this.rpc.request('turn/start', request, { ...relay, canDispatch: () => {
            if (canDispatch?.() !== true) return false;
            // The worker calls back immediately before writing to the native queue.
            for (const attachment of attachments) {
              if (!attachment.retained) { attachment.retain(); newlyRetained.push(attachment); }
            }
            return true;
          } });
        } else {
          for (const attachment of attachments) attachment.retain();
          response = await this.rpc.request('turn/start', request);
        }
      } catch (cause) {
        const notSubmitted = this.rpc.capabilities?.submission === 'native-queue' && ['notSubmitted', 'rejected'].includes(cause?.outcome);
        if (attribution && !this._closed) {
          if (notSubmitted) this._authors.discard(requestId);
          else this._authors.uncertain(attribution);
          this._publish({});
        }
        if (notSubmitted) {
          for (const attachment of newlyRetained) attachment.releaseRetention();
          throw cause;
        }
        if (cause?.code === 'SUBMISSION_REVOKED') throw cause;
        const error = new Error('Submission outcome is unknown; this request will not be retried');
        error.code = 'SUBMISSION_UNCERTAIN';
        throw error;
      }
      if (this.rpc.capabilities?.submission === 'native-queue' && clientUserMessageId !== undefined && UUID.test(response?.queued?.id ?? '')
        && response.queued.clientUserMessageId === clientUserMessageId) {
        if (attribution && !this._closed) { this._authors.queued(attribution); this._publish({}); }
        return { kind: 'queued', queueId: response.queued.id };
      }
      if (typeof response?.turn?.id !== 'string') {
        if (attribution && !this._closed) { this._authors.uncertain(attribution); this._publish({}); }
        const error = new Error('Submission outcome is unknown; backend omitted the turn ID');
        error.code = 'SUBMISSION_UNCERTAIN';
        throw error;
      }
      if (attribution && !this._closed) { this._authors.complete(attribution, response.turn); this._publish({}); }
      return { turnId: response.turn.id, ...(typeof response.turn.clientUserMessageId === 'string'
        ? { clientUserMessageId: response.turn.clientUserMessageId } : {}) };
    });
    this._submissions.set(requestId, { text, attachments: [...attachments], result });
    this._submissionTail = result.catch(() => {});
    return result;
  }

  // Internal items with their native turn grouping, for a host provider that
  // re-exposes this thread over the host protocol. Never sent to guests as is.
  rawView() {
    const notice = this._threadNotice ?? liveNotice(this._pendingError);
    return { title: this._snapshot.title, status: this._snapshot.status, items: this._snapshot.items,
      ...(notice ? { notice, ...(!this._threadNotice && { noticeTurnId: this._pendingError.turnId }) } : {}),
      itemTurns: this._itemTurns, turnPresentation: this._turnPresentation,
      historyTruncated: this._snapshot.historyTruncated === true && !this._dialogueComplete, historyDetailsOmitted: this._snapshot.historyDetailsOmitted === true };
  }

  hasSettledTurn(turnId) {
    const status = this._turnPresentation.get(turnId)?.turnStatus;
    // History pages omit older turns as a unit. Reconcile this turn with its
    // persisted record even if those older turns have not been loaded.
    return Boolean(status && status !== 'running' && !this._liveTurns.has(turnId));
  }

  _detach() {
    this.rpc.off('notification', this._onNotification);
    this.rpc.off('serverRequest', this._onServerRequest);
    this.rpc.off('closed', this._onClosed);
  }

  close() {
    if (this._closed) return;
    this._publish({ status: 'offline' });
    this._closed = true;
    this._started = false;
    clearTimeout(this._refreshTimer);
    this._detach();
    this._liveTurns.clear();
    this._retainedActivities.clear();
    this._settledEventTurns.clear();
    this._turnPresentation.clear();
    this._liveItems = 0;
    this._liveTextBytes = 0;
    this._liveImageBytes = 0;
    this._retainedActivityBytes = 0;
    this._snapshot.items = [];
    this._authors?.clear();
  }
}

// Product-neutral helpers shared with the host protocol path (hosted-thread.mjs).
export { boundedSnapshot, terminalDiffs, turnPresentation, authorItems };
