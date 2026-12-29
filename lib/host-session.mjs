import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { ATTACHMENT_CHUNK_BYTES, PROJECT_CAPABILITY, validateProject, FORK_CAPABILITY, normalizeView, validateSessionList, validateDeliverResult, validateForkStatus,
  validateForkResult, supports, sessionCapabilities, attachmentPolicy, protocolError, UUID } from './host-protocol.mjs';

// Co² core's view of one shared session served by a host plugin. Everything
// here is product-neutral: it uses only the protocol and the plugin's declared
// capabilities, never a Desktop's own API.

const MAX_ATTACHMENT_BYTES = 64 * 1024 * 1024;
const confirmations = new WeakMap(); // hub -> Map(deliveryId -> check)
const pendingCloses = new WeakMap(); // connection -> Map(sessionId -> Promise)

function confirmRegistry(hub) {
  let registry = confirmations.get(hub);
  if (!registry) {
    registry = new Map();
    confirmations.set(hub, registry);
    hub.handle('delivery/confirm', (connection, params) => {
      const entry = registry.get(params?.deliveryId);
      // Only the connection that received the delivery may confirm it, once.
      if (!entry || entry.connection !== connection) return { allowed: false };
      registry.delete(params.deliveryId);
      return { allowed: entry.check() === true };
    });
  }
  return registry;
}

// refresh asks the provider to re-check its Desktop (for example after the
// owner reopened Co²); focus asks it to show the session in its Desktop.
export async function listProviderSessions(connection, { search = '', cursor, refresh = false } = {}) {
  return validateSessionList(await connection.request('sessions/list', { search, ...(cursor ? { cursor } : {}), ...(refresh ? { refresh: true } : {}) }));
}

// This handle is scoped to the host connection chosen by the manager. It
// never enters a SharedRoom or a guest's set of allowed session methods.
export function providerFork(connection, sessionId) {
  const available = () => connection && !connection.closed && supports(connection.capabilities, FORK_CAPABILITY);
  return {
    async project() {
      if (!connection || connection.closed || !supports(connection.capabilities, PROJECT_CAPABILITY)) throw protocolError('project_unavailable');
      return validateProject(await connection.request('sessions/project', { sessionId }), sessionId);
    },
    async status() {
      if (!available()) return { status: 'unknown' };
      return validateForkStatus(await connection.request('sessions/forkStatus', { sessionId }));
    },
    async create(operationId, { reconcile = false } = {}) {
      if (!available()) throw Object.assign(protocolError('fork_unavailable'), { outcome: 'notSubmitted' });
      const params = { sessionId, operationId };
      const result = await connection.request(reconcile ? 'sessions/forkResult' : 'sessions/fork', params, { timeoutMs: 45000 });
      return validateForkResult(result, params).sessionId;
    },
  };
}

export class HostSession extends EventEmitter {
  constructor(connection, sessionId) {
    super();
    this.connection = connection; this.sessionId = sessionId; this.closed = false;
    this.capabilities = connection.capabilities;
    this.provider = connection.provider;
    this.onNotification = (method, params) => {
      if (params?.sessionId !== sessionId) return;
      if (method === 'session/changed') this.emit('changed');
      // An optional failure code says why the Desktop lost the session.
      else if (method === 'session/closed') this.close(protocolError(typeof params.code === 'string' && /^[a-z0-9_-]{1,64}$/.test(params.code) ? params.code : 'session_closed',
        typeof params.reason === 'string' ? params.reason.slice(0, 200) : 'session_closed'));
    };
    this.onClosed = reason => this.close(protocolError('provider_disconnected', String(reason)));
  }
  supports(capability) { return supports(this.capabilities, capability); }
  async open({ focus = false, loadIfNeeded = false, canContinue = () => true } = {}) {
    const check = () => {
      if (this.closed) throw this.closeReason ?? protocolError('session_closed');
      if (!canContinue()) throw protocolError('session_open_cancelled', '本次共享已取消，请重新操作');
    };
    let opened = false;
    try {
      check();
      const closing = pendingCloses.get(this.connection)?.get(this.sessionId);
      if (closing) { await closing; check(); }
      this.connection.on('notification', this.onNotification);
      this.connection.once('closed', this.onClosed);
      const result = await this.connection.request('session/open', { sessionId: this.sessionId,
        ...(focus ? { focus: true } : {}), ...(loadIfNeeded ? { loadIfNeeded: true } : {}) });
      opened = true;
      check();
      this.exportPages = result?.exportPages === true;
      this.title = typeof result?.title === 'string' ? result.title.slice(0, 512) : undefined;
      this.capabilities = sessionCapabilities(this.connection.capabilities, result);
      // "switch": the owner turns guest attachments on per share; "always": the
      // host takes them whenever the provider declared deliver.attachments.
      this.attachmentPolicy = attachmentPolicy(result);
      return this;
    } catch (error) {
      // A rejected open needs local teardown only. A successful open that
      // cannot be used must release the provider's session before a retry.
      await this.close(opened ? undefined : error);
      throw error;
    }
  }
  // The provider has one cursor per open session. Concurrent reads of the
  // same snapshot share the in-flight request, never a completed response.
  readExport() {
    return this.historyRead ??= this.readHistory().finally(() => { this.historyRead = null; });
  }
  async readHistory() {
    // A legacy provider cannot attest that an ordinary read covers the entire session.
    if (this.exportPages) {
      try { return await this.readExportPages(); }
      catch (error) {
        if (this.closed || error.code !== 'export_too_large') throw error;
      }
    }
    return { ...await this.read(), historyTruncated: true };
  }
  async readExportPages() {
    const chunks = [];
    let cursor;
    do {
      if (this.closed || chunks.length >= 64) throw protocolError('export_expired');
      const page = await this.connection.request('session/exportPage', { sessionId: this.sessionId, cursor });
      if (typeof page?.data !== 'string' || page.data.length > 1400000 ||
          (page.cursor !== null && !UUID.test(page.cursor))) throw protocolError('invalid_export_page');
      chunks.push(Buffer.from(page.data, 'base64'));
      cursor = page.cursor;
    } while (cursor);
    return normalizeView(JSON.parse(Buffer.concat(chunks).toString('utf8')), this.capabilities, { exporting: true });
  }

  async read() {
    if (this.closed) throw protocolError('session_closed');
    return normalizeView(await this.connection.request('session/read', { sessionId: this.sessionId }), this.capabilities);
  }
  // check() is re-evaluated by Co² immediately before a provider that declares
  // deliver.confirm writes; providers without it rely on the check made here.
  async deliver({ text, author, attachments = [], check = () => true, deliveryId = randomUUID() }) {
    if (this.closed) throw Object.assign(protocolError('session_closed'), { outcome: 'notSubmitted' });
    if (!UUID.test(deliveryId)) throw protocolError('invalid_delivery_id');
    if (attachments.length && !this.supports('deliver.attachments')) throw Object.assign(protocolError('attachments_unsupported'), { outcome: 'notSubmitted' });
    if (check() !== true) throw Object.assign(protocolError('delivery_revoked'), { outcome: 'notSubmitted' });
    const registry = this.supports('deliver.confirm') ? confirmRegistry(this.connection.hub) : null;
    registry?.set(deliveryId, { connection: this.connection, check });
    try {
      const result = await this.connection.request('session/deliver', { sessionId: this.sessionId, deliveryId, text,
        author: { name: author.name, role: author.role === 'agent' ? 'agent' : 'guest' },
        ...(attachments.length ? { attachments: attachments.map(({ name, path, image, size, sha256 }) => ({ name, path, image: image === true, size, sha256 })) } : {}) });
      return { ...validateDeliverResult(result), deliveryId };
    } finally { registry?.delete(deliveryId); }
  }
  // Best effort: the provider also enforces the owner's switch at its Desktop.
  setAttachments(allowed) {
    if (this.closed || this.attachmentPolicy !== 'switch' || !this.supports('deliver.attachments')) return;
    this.connection.request('session/setAttachments', { sessionId: this.sessionId, allowed: allowed === true }).catch(() => {});
  }
  async readAttachment(ref, { maxBytes = MAX_ATTACHMENT_BYTES, ownerExport = false, sharedHistory = false, representation, allowed = () => true } = {}) {
    const chunks = [];
    let offset = 0, size, name, mime;
    do {
      if (!allowed()) throw protocolError('preview_revoked');
      const part = await this.connection.request('session/readAttachment', { sessionId: this.sessionId, ref, offset, length: ATTACHMENT_CHUNK_BYTES,
        ...(sharedHistory && this.exportPages ? { sharedHistory: true } : {}),
        ...(ownerExport && this.exportPages ? { ownerExport: true } : {}), ...(representation ? { representation } : {}) });
      if (!allowed()) throw protocolError('preview_revoked');
      if (typeof part?.data !== 'string' || !Number.isSafeInteger(part.size) || part.size < 0 || part.size > maxBytes) throw protocolError('invalid_attachment');
      if (size === undefined) ({ size, name, mime } = part);
      else if (part.size !== size) throw protocolError('attachment_changed');
      const bytes = Buffer.from(part.data, 'base64');
      if (!bytes.length && offset < size) throw protocolError('invalid_attachment');
      chunks.push(bytes); offset += bytes.length;
      if (offset > size) throw protocolError('invalid_attachment');
    } while (offset < size);
    return { name: typeof name === 'string' ? name.slice(0, 240) : 'attachment', mime: typeof mime === 'string' ? mime.slice(0, 100) : 'application/octet-stream', bytes: Buffer.concat(chunks) };
  }
  close(reason) {
    if (this.closed) return this.closing;
    this.closed = true;
    this.closeReason = reason;
    this.connection.off('notification', this.onNotification);
    this.connection.off('closed', this.onClosed);
    if (!reason) {
      let closing = pendingCloses.get(this.connection);
      if (!closing) { closing = new Map(); pendingCloses.set(this.connection, closing); }
      // A provider may finish closing asynchronously. Wait for its reply
      // before opening the same ID again, even after the old room is removed.
      this.closing = this.connection.request('session/close', { sessionId: this.sessionId }).catch(() => {}).finally(() => {
        if (closing.get(this.sessionId) === this.closing) closing.delete(this.sessionId);
      });
      closing.set(this.sessionId, this.closing);
    }
    this.emit('closed', reason);
    return this.closing;
  }
}

export async function openHostSession(connection, sessionId, options) {
  return new HostSession(connection, sessionId).open(options);
}
