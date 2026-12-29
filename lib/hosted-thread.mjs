import { projectCode } from './preview-markup.mjs';
import { privateProjectPath } from './attachment-paths.mjs';
import { EventEmitter } from 'node:events';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { MessageAuthors } from './message-authors.mjs';
import { activityItem, activityDetail } from './thread-activities.mjs';
import { NATIVE_INPUT_DIGEST, NATIVE_INPUT_ID, DISPLAY_ONLY_INPUT } from './user-presentation.mjs';
import { trustedAttachments } from './guest-uploads.mjs';
import { boundedSnapshot, terminalDiffs, turnPresentation, authorItems } from './scoped-thread.mjs';
import { projectNotices, roomTurnId, noticePage, withNotices, visibleNotices } from './session-notices.mjs';
import { dialogue, messageVersion, pageText, validRange } from './message-pages.mjs';

// The Co² core side of a shared session served over the host protocol. It
// knows nothing about any Desktop: it reads the product-neutral view from a
// HostSession and offers the same surface SharedRoom uses for ScopedThread.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ACTIVITY_STATUS = { running: 'inProgress', completed: 'completed', failed: 'failed' };
const FALLBACK_POLL_MS = 5000;
const failure = (message, code) => Object.assign(new Error(message), { code });

// Only well-formed image bytes are served as images.
function imageMime(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (/^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))) return 'image/gif';
  return null;
}

// The neutral activity becomes the display record Co² already renders.
function activityRaw(item) {
  const status = ACTIVITY_STATUS[item.status] ?? 'completed';
  const timing = { ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}), ...(item.exitCode !== undefined ? { exitCode: item.exitCode } : {}),
    ...(item.truncated ? { activityTruncated: true } : {}) };
  switch (item.activity) {
    case 'command': return { id: item.id, type: 'commandExecution', command: item.command.command, aggregatedOutput: item.command.output, status, ...timing };
    case 'tool': {
      const { name, output, server, error } = item.tool;
      // Providers may already include the safe reason in the output. Never
      // classify the whole output as the reason for a failed call.
      const text = error && !output.includes(error) ? [output, error].filter(Boolean).join('\n') : output;
      const content = [{ type: 'text', text }];
      return server
        ? { id: item.id, type: 'mcpToolCall', server, tool: name, status, ...timing, ...(text && { result: { content } }) }
        : { id: item.id, type: 'dynamicToolCall', tool: name, namespace: item.title !== name ? item.title : '', status, ...timing,
          ...(text && { contentItems: content }) };
    }
    case 'diff': return { id: item.id, type: 'fileChange', status, ...timing,
      ...(item.invalidChanges === true ? { invalidChanges: true } : {}),
      changes: item.diff.changes.map(change => ({ path: change.path, kind: { type: change.kind }, diff: change.diff })) };
    case 'plan': return { id: item.id, type: 'todo-list', explanation: item.plan.explanation,
      plan: item.plan.steps.map(step => ({ step: step.step, status: step.status === 'running' ? 'inProgress' : step.status })) };
    default: return null;
  }
}

export class HostedThread extends EventEmitter {
  constructor({ session, threadId, ownerName, authorEvidence, onAuthorsChanged }) {
    super();
    if (!session?.read || typeof threadId !== 'string' || !threadId) throw new Error('A host session and thread are required');
    this.session = session; this.threadId = threadId;
    this._key = randomBytes(32);
    this._authors = ownerName === undefined ? null : new MessageAuthors(ownerName, { evidence: authorEvidence, onChange: onAuthorsChanged });
    const provider = session.provider ?? {};
    this._snapshot = { type: 'snapshot', title: session.title ?? '共享会话', items: [], status: 'offline', revision: 0,
      capabilities: [...(session.supports('read.files') || session.supports('read.images') ? ['file-original'] : []), 'activity-details'],
      host: { id: provider.id, name: provider.name },
      // Guest pages treat the session as synced by polling with queued
      // delivery: receipt names, the queue hint and the attachment switch.
      desktopBridge: true,
      // Older guest pages and Agent plugins read this field.
      ...(provider.id === 'claude-code' ? { hostAgent: 'claude-code' } : {}) };
    this._itemTurns = new Map(); this._turnPresentation = new Map(); this._refs = new Map();
    this._submissions = new Map(); this._submissionTail = Promise.resolve();
    this._started = false; this._closed = false; this._approval = false;
    this._onChanged = () => this._scheduleRefresh();
    this._onClosed = reason => {
      if (this._closed) return;
      if (reason?.code) this.emit('backend-failure', reason.code);
      this._publish({ status: 'offline' });
    };
  }

  get approvalPending() { return this._approval; }
  get snapshot() {
    const view = boundedSnapshot(withNotices(this.displayView(), this._notices?.previews, this._key));
    if (view.notices) view.notices = visibleNotices(view.notices, view.items, true);
    return view;
  }
  displayView() {
    const items = this._snapshot.items.map(item => {
      const turnId = this._itemTurns.get(item.id);
      return turnId === undefined ? item : { ...item,
        turnId: roomTurnId(this._key, turnId),
        ...this._turnPresentation.get(turnId) };
    });
    return { ...this._snapshot, items: this._authors ? this._authors.decorate(items) : items };
  }

  async sharedHistory() {
    if (this._closed || !this._started || !this.session.exportPages) throw new Error('History unavailable');
    const view = await this.session.readExport();
    if (this._closed || this.session.closed || view.status === 'offline') throw new Error('History unavailable');
    const copy = new HostedThread({ session: this.session, threadId: this.threadId });
    copy._key = this._key;
    copy._history = true;
    // Preview-only files never acquire an original download handle here.
    copy._load({ ...view, turns: view.turns.map(turn => ({ ...turn, items: turn.items.map(item =>
      item.attachments ? { ...item, attachments: item.attachments.filter(ref => !ref.display?.preview) } : item) })) });
    const display = copy.displayView();
    copy.historyItems = { ...display, notices: copy._notices.previews, items: this._authors ? this._authors.decorate(display.items) : display.items };
    return copy;
  }

  // Only the oldest retained dialogue item can be a suffix. Give Agents a
  // prefix to continue from, leaving browser and import snapshots untouched.
  agentSnapshot(snapshot) {
    const first = snapshot.historyTruncated && snapshot.items.find(dialogue);
    if (!first || snapshot.revision !== this._snapshot.revision) return snapshot;
    const item = this._snapshot.items.find(i => i.id === first.id && i.role === first.role);
    if (!item || item.text === first.text || !item.text.endsWith(first.text)) return snapshot;
    const preview = { ...first, text: '', totalChars: item.text.length, textVersion: messageVersion(item) };
    const items = snapshot.items.map(i => i === first ? preview : i);
    const result = { ...snapshot, items };
    // Never grow a full snapshot to make space for paging metadata. A
    // boundary item with no room even for its handle remains outside the view.
    const remaining = Buffer.byteLength(JSON.stringify(first)) - Buffer.byteLength(JSON.stringify(preview)) + 2;
    if (remaining < 2) return { ...snapshot, items: snapshot.items.filter(i => i !== first) };
    preview.text = pageText(item.text, 0, 4000, remaining);
    return result;
  }

  noticePage(request) {
    if (this._closed || this.session.closed || this._snapshot.status === 'offline') return null;
    return noticePage(this._notices?.pages, request);
  }

  messagePage({ messageId, version, offset, limit }) {
    if (this._closed || this.session.closed || this._snapshot.status === 'offline' || !validRange(offset, limit)) return null;
    const item = this._snapshot.items.find(i => i.id === messageId && dialogue(i));
    if (!item || messageVersion(item) !== version) return null;
    const text = pageText(item.text, offset, limit);
    return text === null ? null : { messageId, version, offset, text, totalChars: item.text.length };
  }

  // A separate projection never publishes unbounded history to a shared room.
  exportSnapshot(view) {
    if (this._started || this._authors) throw new Error('Expected a private export projection');
    this._ownerExport = true;
    this._load(view);
    return { ...this._snapshot,
      items: this._snapshot.items.map(item => ({ ...item, ...(item.files && { files: item.files.filter(f => !f.preview) }), turnId: this._itemTurns.get(item.id) })) };
  }

  confirmedItemId(requestId, authorId) {
    if (this._closed || this._snapshot.status === 'offline') return null;
    return this._authors?.confirmedItemId(requestId, authorId) ?? null;
  }

  async start() {
    if (this._closed) throw new Error('Hosted thread is closed');
    if (this._started) return this.snapshot;
    const view = await this.session.read();
    // A close notification can overtake the response to this first read.
    if (this._closed || this.session.closed || view.status === 'offline') throw failure('共享会话已断开', 'session_closed');
    this._load(view);
    this.session.on('changed', this._onChanged);
    this.session.on('closed', this._onClosed);
    // Providers notify changes; a slow poll covers a missed notification.
    this._poll = setInterval(() => this._scheduleRefresh(), FALLBACK_POLL_MS);
    this._poll.unref?.();
    this._started = true;
    return this.snapshot;
  }

  async refresh() {
    if (this._closed) throw new Error('Hosted thread is closed');
    if (this._refreshPromise) return this._refreshPromise;
    this._refreshPromise = this.session.read().then(view => {
      if (!this._closed && !this.session.closed) this._load(view);
      return this.snapshot;
    })
      .finally(() => { this._refreshPromise = null; });
    return this._refreshPromise;
  }

  _scheduleRefresh() {
    if (this._closed || this._refreshTimer) return;
    this._refreshTimer = setTimeout(() => {
      this._refreshTimer = null;
      this.refresh().catch(error => this.emit('fault', { code: error?.code ?? 'refresh-failed' }));
    }, 50);
    this._refreshTimer.unref?.();
  }

  _attachmentId(item, kind, ref) { return createHmac('sha256', this._key).update(JSON.stringify([kind, item.id, ref])).digest('hex'); }
  _attachment(item, attachment) {
    const kind = attachment.kind === 'image' ? 'image' : 'file', d = attachment.display ?? {};
    const id = this._attachmentId(item, kind, attachment.ref);
    const fileKind = kind === 'file' ? d.fileKind ?? 'download' : undefined;
    this._refs.set(id, { ref: attachment.ref, kind: d.preview ? 'preview' : kind, itemId: item.id, fileKind });
    if (kind === 'image') return { kind, ref: { id, name: attachment.name, ...(d.index !== undefined ? { index: d.index } : {}), ...(d.url ? { url: d.url } : {}),
      ...(d.syntax ? { syntax: d.syntax } : {}), ...(d.linkIndex !== undefined ? { linkIndex: d.linkIndex } : {}), ...(d.label !== undefined ? { label: d.label } : {}) } };
    return { kind, ref: { id, name: attachment.name, kind: fileKind,
      ...(d.preview ? { preview: d.preview, ...(d.line ? { line: d.line } : {}) } : {}), ...(d.index !== undefined ? { index: d.index, syntax: d.syntax } : {}),
      ...(d.label !== undefined ? { label: d.label } : {}), ...(d.previewRef ? { previewImageId: this._attachmentId(item, 'image', d.previewRef) } : {}) } };
  }

  _load(view) {
    const items = [], itemTurns = new Map(), presentations = new Map();
    this._refs.clear();
    for (const turn of view.turns) {
      presentations.set(turn.id, turnPresentation({ status: turn.status === 'running' ? 'inProgress' : turn.status, durationMs: turn.durationMs }));
      for (const item of turn.items) {
        let out;
        if (item.type === 'message') {
          const images = [], files = [];
          for (const attachment of item.attachments ?? []) {
            // Older plugins can report project links as ordinary files. Never
            // turn those references into unrestricted originals or import assets.
            if (item.role === 'assistant' && attachment.kind === 'file') {
              const purpose = attachment.display?.preview;
              if (privateProjectPath(attachment.name) || !purpose && projectCode(attachment.name)
                || purpose === 'visual' && !/\.html?$/i.test(attachment.name)) continue;
            }
            const { kind, ref } = this._attachment(item, attachment);
            (kind === 'image' ? images : files).push(ref);
          }
          out = { id: item.id, role: item.role, text: item.text,
            ...(item.role === 'assistant' && item.phase ? { phase: item.phase === 'final' ? 'final_answer' : 'commentary' } : {}),
            ...(item.createdAt ? { createdAt: item.createdAt } : {}),
            ...(item.via ? { source: { kind: item.via === 'chatgpt' ? 'chatgpt' : 'cross_chat' } } : {}),
            ...(item.presentation ? { presentation: item.presentation } : {}),
            ...(item.imageIndices && images.length ? { attachmentImageIndices: [...item.imageIndices] } : {}),
            ...(images.length ? { images } : {}), ...(files.length ? { files } : {}) };
          // Original input text can rule out a different pending submission
          // even without an input ID. A display projection carries no evidence.
          if (item.displayOnly) out[DISPLAY_ONLY_INPUT] = true;
          else if (item.role === 'user') {
            if (item.inputId) out[NATIVE_INPUT_ID] = item.inputId;
            out[NATIVE_INPUT_DIGEST] = item.inputDigest ?? createHash('sha256').update(item.text).digest('hex');
          }
        } else out = activityItem(activityRaw(item), this._key);
        if (!out) continue;
        items.push(out); itemTurns.set(out.id, turn.id);
      }
    }
    this._itemTurns = itemTurns; this._turnPresentation = presentations;
    if (!this._ownerExport) this._notices = projectNotices(view, this._key, this._history);
    // New user items that no submission explains are the sharer's own input.
    let livePolledItems;
    if (this._authors && this._started) {
      const previous = new Set(this._snapshot.items.map(item => item.id));
      const anchor = items.findLastIndex(item => previous.has(item.id));
      if (anchor >= 0 || !previous.size && !this._snapshot.historyTruncated) livePolledItems = new Set(items.slice(anchor + 1).map(item => item.id));
    }
    this.sourceAvailable = view.sourceAvailable === true && this.session.supports('read.source');
    this._attachmentsAvailable = view.attachmentsAvailable !== false;
    this._publish({ title: view.title || '共享会话', items, status: view.status, historyTruncated: view.historyTruncated === true,
      historyDetailsOmitted: view.detailsOmitted === true }, livePolledItems);
    // Approval can change independently of the conversation's running status.
    const pending = view.approvalPending === true;
    if (pending !== this._approval) { this._approval = pending; this.emit('approval-state', { pending }); }
  }

  _publish(update, livePolledItems) {
    if (this._closed) return;
    if (update.items) update = { ...update, items: terminalDiffs(update.items, this._itemTurns) };
    if (update.items && this._authors) {
      try { this._authors.observe(authorItems(update.items), this._itemTurns, null, livePolledItems); }
      catch { this.close(); this.emit('fault', { code: 'author-metadata-limit' }); return; }
    }
    this._snapshot = { ...this._snapshot, ...update, revision: this._snapshot.revision + 1 };
    if (!this._ownerExport && !this._history) this.emit('snapshot', this.snapshot);
  }

  _visible(id, kind) {
    const entry = this._refs.get(id);
    return Boolean(!this._closed && this._snapshot.status !== 'offline' && entry?.kind === kind) ? entry : null;
  }
  hasImage(id) { return Boolean(this._visible(id, 'image')); }
  hasFile(id) { return Boolean(this._visible(id, 'file')); }
  hasPreview(id) { return Boolean(this._visible(id, 'preview')); }
  async readPreview(id, allowed) {
    const entry = this._visible(id, 'preview');
    if (!entry || !allowed()) throw new Error('Unavailable preview');
    const { bytes, mime } = await this.session.readAttachment(entry.ref, { maxBytes: 1024 * 1024, representation: 'preview', allowed });
    if (!allowed() || !this.hasPreview(id) || !/^text\/plain(?:; ?charset=utf-8)?$/i.test(mime)) throw new Error('Unavailable preview');
    return { bytes, mime };
  }
  async readImage(id) {
    const entry = this._visible(id, 'image');
    if (!entry) throw new Error('Unavailable image');
    const { bytes } = await this.session.readAttachment(entry.ref, { ownerExport: this._ownerExport, sharedHistory: this._history });
    const mime = imageMime(bytes);
    if (!mime || !this.hasImage(id)) throw new Error('Unavailable image');
    return { bytes, mime };
  }
  // Originals are always available; a preview only for a previewable kind.
  async readFile(id, { representation = 'preview' } = {}) {
    const entry = this._visible(id, 'file');
    if (!entry || !['preview', 'original'].includes(representation)) throw new Error('Unavailable file');
    if (representation === 'preview' && entry.fileKind === 'download') throw new Error('Preview unavailable; download the original file');
    const { bytes, mime } = await this.session.readAttachment(entry.ref, { representation, ownerExport: this._ownerExport, sharedHistory: this._history });
    if (!this.hasFile(id)) throw new Error('Unavailable file');
    return { bytes, mime: /^[a-z]+\/[a-z0-9.+-]+(?:; ?charset=utf-8)?$/i.test(mime ?? '') ? mime : 'application/octet-stream' };
  }
  hasActivity(id) {
    return !this._closed && this._snapshot.status !== 'offline'
      && (this._history ? this._snapshot : this.snapshot).items.some(item => item.role === 'activity' && item.detailId === id);
  }
  async readActivity(id) {
    const item = this._snapshot.items.find(item => item.role === 'activity' && item.detailId === id);
    if (!item || !this.hasActivity(id)) throw new Error('Unavailable activity');
    return activityDetail(item);
  }

  // Same contract as ScopedThread.submitApproved: a request ID runs once, the
  // owner's decision is rechecked before the write, and an uncertain outcome is
  // never retried.
  async submitApproved(text, requestId, { canDispatch, author, authorRole, attachments = [] } = {}) {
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
    if (this._submissions.size >= 1000) throw new Error('Submission limit reached; start a new sharing session');
    const result = this._submissionTail.then(async () => {
      if (this._closed || this._snapshot.status === 'offline') throw new Error('Shared thread is not connected');
      if (canDispatch && canDispatch() !== true) throw failure('Submission authorization was revoked before dispatch', 'SUBMISSION_REVOKED');
      try { if (attachments.length) this.validateUploadedAttachments(); for (const a of attachments) a.verify(); }
      catch { throw failure('Attachment changed or was revoked', 'ATTACHMENT_INVALID'); }
      const deliveryId = requestId;
      const attribution = author && this._authors ? this._authors.begin(requestId, text, author, { clientUserMessageId: deliveryId }) : null;
      const newlyRetained = [];
      const check = () => {
        if (canDispatch && canDispatch() !== true) return false;
        for (const a of attachments) if (!a.retained) { a.retain(); newlyRetained.push(a); }
        return true;
      };
      try {
        const receipt = await this.session.deliver({ text, author: { name: author?.name ?? '协作者', role: authorRole === 'agent' ? 'agent' : 'guest' },
          attachments, check, deliveryId });
        this._scheduleRefresh();
        // "delivered" names the turn the host started; "queued" waits in its queue.
        if (receipt.outcome === 'delivered' && receipt.turnId) {
          if (attribution && !this._closed) { this._authors.complete(attribution, { id: receipt.turnId, clientUserMessageId: receipt.inputId }); this._publish({}); }
          return { turnId: receipt.turnId };
        }
        if (attribution && !this._closed) { this._authors.queued(attribution); this._publish({}); }
        return { kind: 'queued', queueId: receipt.deliveryId };
      } catch (cause) {
        if (cause?.outcome === 'notSubmitted' || cause?.outcome === 'rejected' || cause?.code === 'delivery_revoked') {
          for (const a of newlyRetained) a.releaseRetention();
          if (attribution && !this._closed) { this._authors.discard(requestId); this._publish({}); }
          if (cause?.code === 'delivery_revoked') throw failure('Submission authorization was revoked before dispatch', 'SUBMISSION_REVOKED');
          throw Object.assign(cause, { outcome: 'notSubmitted' });
        }
        if (attribution && !this._closed) { this._authors.uncertain(attribution); this._publish({}); }
        throw failure('Submission outcome is unknown; this request will not be retried', 'SUBMISSION_UNCERTAIN');
      }
    });
    this._submissions.set(requestId, { text, attachments: [...attachments], result });
    this._submissionTail = result.catch(() => {});
    return result;
  }

  // The owner's per-share attachment switch, applied only where the provider
  // declared deliver.attachments. SharedRoom reads these through rpcFacade.
  canConfigureLocalUploads() {
    return !this._closed && this.session.attachmentPolicy !== 'none' && this.session.supports('deliver.attachments') && this._attachmentsAvailable !== false;
  }
  setLocalUploadPermission(enabled) {
    if (typeof enabled !== 'boolean' || enabled && !this.canConfigureLocalUploads()) throw failure('此会话不支持访客附件', 'HOST_UPLOAD_UNAVAILABLE');
    this._uploads = enabled;
    this.session.setAttachments?.(enabled);
  }
  canUploadAttachments() {
    return this.session.attachmentPolicy === 'always' ? this.canConfigureLocalUploads() : this._uploads === true && this.canConfigureLocalUploads();
  }
  validateUploadedAttachments() {
    if (!this.canUploadAttachments()) throw Object.assign(failure('当前共享未开放访客附件', 'HOST_UPLOAD_UNAVAILABLE'), { outcome: 'notSubmitted' });
  }
  // SharedRoom keeps its upload policy on an RPC-shaped object.
  get rpcFacade() {
    const thread = this;
    // A host without attachment control offers no switch at all.
    const switchable = this.session.attachmentPolicy !== 'none';
    return this._facade ??= Object.assign(new EventEmitter(), {
      capabilities: { transport: 'host-protocol', uploadToggle: this.session.attachmentPolicy !== 'always', provider: this.session.provider?.id },
      canConfigureLocalUploads: () => thread.canConfigureLocalUploads(),
      ...(switchable ? { setLocalUploadPermission: enabled => thread.setLocalUploadPermission(enabled) } : {}),
      canUploadAttachments: () => thread.canUploadAttachments(),
      close: () => thread.session.close(),
    });
  }

  close() {
    if (this._closed) return;
    this._publish({ status: 'offline' });
    this._closed = true; this._started = false;
    clearInterval(this._poll); clearTimeout(this._refreshTimer);
    this.session.off('changed', this._onChanged); this.session.off('closed', this._onClosed);
    this._snapshot.items = []; this._refs.clear(); this._notices = null;
    this._authors?.clear();
  }
}
