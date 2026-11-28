import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { RpcClient } from './rpc.mjs';
import { ScopedThread } from './scoped-thread.mjs';
import { lookupFresh } from './network.mjs';
import { displayName } from './display-name.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { IMAGE_CHUNK_BYTES } from './thread-images.mjs';
import { importManifestFromGuestView, importWindowChunks } from './import-handoff.mjs';
import { importAttachmentLookup } from './import-attachment-receipts.mjs';
import { e2ee } from './e2ee.mjs';
import { base64url } from './e2ee-protocol.mjs';
import { GuestPermissions, recoveryHash } from './guest-permissions.mjs';
import { attentionFor } from './attention.mjs';
import { createManagerSettings } from './manager-settings.mjs';
import { createMessageAuthorHistory } from './message-author-history.mjs';
import { appInfo } from './app-info.mjs';
import { privateIPv4 } from './lan-network.mjs';
import { GuestUploads, UploadError, uploadMessage, uploadIds, MAX_UPLOAD_BYTES, MAX_ATTACHMENTS, UPLOAD_CHUNK_BYTES } from './guest-uploads.mjs';

export const secret = () => randomBytes(32).toString('base64url');
export const lanInviteToken = (registrationSecret, roomId) => createHmac('sha256', registrationSecret)
  .update('codex-co2/lan-invite/v1/' + roomId).digest('base64url');
// LAN rooms survive a service restart with the same invitation, so their
// end-to-end key is derived the same way. The relay only sees a hash of the secret.
export const lanE2eeKey = (registrationSecret, roomId) => createHmac('sha256', registrationSecret)
  .update('codex-co2/lan-e2ee/v1/' + roomId).digest('base64url');
const HANDSHAKE_TIMEOUT = 30000, PROPOSALS_PER_MINUTE = 20;
export const RELAY_E2EE_REQUIRED = '中继不支持端到端加密，共享已停止。请升级中继后重新分享。';
// Relays before E2EE reject the extra `e2ee` register field outright. The same refusal can
// also mean a mismatched external relay secret, so the wording names both possibilities.
export const RELAY_REGISTRATION_REFUSED = '中继拒绝了共享登记。如果中继早于端到端加密版本，请升级中继后重新分享。';
// Keep each sealed frame below the relay's 96 KiB WebSocket limit.
const FRAME_LIMIT = 96 * 1024 - 1024;
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const send = (ws, data) => {
  if (ws?.readyState !== WebSocket.OPEN) return false;
  const encoded = JSON.stringify(data);
  if (ws.bufferedAmount + Buffer.byteLength(encoded) > 1024 * 1024) { ws.close(1013, 'Slow connection'); return false; }
  ws.send(encoded);
  return true;
};
function wsURL(origin, suffix) { const u = new URL(suffix, origin); u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'; return u.href; }
const INVITE_LIFETIMES = Object.freeze({ '1h': 3600000, '1d': 86400000, '7d': 604800000, permanent: null });
function validateInviteLifetime(intranetOnly, value) {
  if ((!intranetOnly && value !== undefined) || (value !== undefined && (typeof value !== 'string' || !Object.hasOwn(INVITE_LIFETIMES, value)))) throw new Error('无效的内网邀请时效');
  return intranetOnly ? value ?? '1h' : undefined;
}
const HOUR = 3600000, RENEW_LEAD = 300000, RENEW_RETRY = 30000, RENEW_ACK_TIMEOUT = 10000;
const READ_FAILURE_CODES = new Set([
  'desktop_read_timeout', 'desktop_request_timeout', 'desktop_ipc_closed', 'desktop_ipc_unavailable',
  'desktop_read_failed', 'desktop_thread_mismatch', 'desktop_bridge_timeout', 'unexpected_bridge_message',
  'DESKTOP_APP_INCOMPATIBLE', 'DESKTOP_APP_TURN_TOO_LARGE', 'DESKTOP_APP_DISCONNECTED',
  'author-metadata-limit', 'live-buffer-limit', 'refresh-failed',
]);
// Legacy guests have no resumable credential. Their member lifetime is one connection.
const memberIdFor = guest => guest.resumeHash ? guest.participantId : guest.id;

// This is the trusted LOCAL owner controller. No browser guest can call it.
export class SharedRoom extends EventEmitter {
  constructor({ relayUrl, inviteOrigin, intranetOnly = false, registrationSecret, socketPath, threadId, permissions, recovery, authorHistory, runtimeDir, inheritAdmissions = false, restart, ownerName = '分享者', requireApproval = false, desktopUploads = true, ttlMs = HOUR, inviteLifetime, rpcFactory = RpcClient.connect, canRenew = () => true, onDiagnostic = () => {} }) {
    super();
    if (!displayName(ownerName)) throw new Error('请填写 1–40 个字符的显示名称');
    this.ownerName = displayName(ownerName);
    if (typeof requireApproval !== 'boolean') throw new Error('消息审批设置必须为布尔值');
    this.requireApproval = requireApproval;
    // Older checkpoints predate queue uploads: restoring one must not expand access.
    this.desktopUploadsAllowed = restart ? restart.desktopUploads === true : desktopUploads === true;
    const url = new URL(relayUrl);
    if (!['https:', 'http:'].includes(url.protocol) || (url.protocol === 'http:' && !['127.0.0.1', 'localhost'].includes(url.hostname))) throw new Error('Relay requires HTTPS (HTTP only for loopback development)');
    const rawInvite = inviteOrigin ?? url.origin, invite = new URL(rawInvite);
    if (invite.origin !== rawInvite || invite.username || invite.password) throw new Error('Invalid invitation origin');
    if (invite.origin !== url.origin && !(intranetOnly === true && url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)
      && invite.protocol === 'http:' && privateIPv4(invite.hostname) && invite.port)) throw new Error('Separate invitation origin requires explicit private LAN transport');
    if (intranetOnly && !(invite.protocol === 'http:' && privateIPv4(invite.hostname) && invite.port)) throw new Error('LAN invitation requires an explicit private IPv4 listener');
    if (!/^[A-Za-z0-9_-]{43}$/.test(registrationSecret)) throw new Error('Missing relay registration credential');
    Object.assign(this, { relayUrl: url.origin, inviteOrigin: invite.origin, intranetOnly, registrationSecret, socketPath, threadId, rpcFactory, canRenew, onDiagnostic, authorHistory, runtimeDir });
    this.roomId = restart?.roomId ?? randomUUID(); this.hostToken = secret();
    // The loopback registration secret stays local. Domain separation gives each
    // LAN room a reproducible invitation without persisting a bearer token.
    this.inviteToken = intranetOnly ? lanInviteToken(registrationSecret, this.roomId) : secret();
    // Never sent to the relay: it travels only in the invitation fragment.
    this.e2eeKey = intranetOnly ? lanE2eeKey(registrationSecret, this.roomId) : e2ee.newKey();
    this.handshakes = new Map();
    this.proposalTimes = new Map();
    this.uploads = runtimeDir ? new GuestUploads(runtimeDir, this.roomId) : null;
    if (this.uploads) { this.uploadPruner = setInterval(() => { try { this.uploads.prune(); } catch { this.close({ reason: 'interrupted' }); } }, 60000); this.uploadPruner.unref(); }
    const now = Date.now(), lifetime = validateInviteLifetime(intranetOnly, inviteLifetime);
    if (intranetOnly) Object.defineProperties(this, {
      inviteLifetime: { value: lifetime, enumerable: true },
      inviteExpiresAt: { value: restart ? restart.inviteExpiresAt : lifetime === 'permanent' ? null : now + INVITE_LIFETIMES[lifetime], enumerable: true },
    });
    this.expiresAt = Math.min(now + Math.min(Math.max(ttlMs, 60000), 86400000), this.inviteExpiresAt ?? Number.MAX_SAFE_INTEGER);
    this.guests = new Map(); this.proposals = new Map(); this.state = 'connecting'; this.closed = false;
    this.startedAt = now;
    this.permissions = permissions;
    this.recovery = recovery;
    this.admissionScope = restart ? restart.admissionScope : permissions?.begin(threadId, inheritAdmissions);
    // Registration and an already waiting visitor may arrive in one WS read.
    // Queue only membership events until the restored ACL has been installed.
    this.restartJoins = restart ? new Map() : null;
    this.departedGuests = new Map();
    this.imageTransfers = new Set();
    this.importDownloads = new WeakMap();
    this.previewWaiters = new Set();
  }
  async start(selection) {
    this.rpc = await (selection?.openScopedRpc ? selection.openScopedRpc() : this.rpcFactory(this.socketPath));
    this.onRpcEvent = message => {
      const p = message?.params;
      if (p?.threadId !== this.threadId || !['turn/started', 'turn/completed', 'item/started', 'item/completed', 'item/agentMessage/delta'].includes(message.method)) return;
      this.diagnostic('backend-event', { method: message.method, turnId: p.turnId ?? p.turn?.id, itemId: p.itemId ?? p.item?.id,
        itemType: p.item?.type, textBytes: typeof p.item?.text === 'string' ? Buffer.byteLength(p.item.text) : undefined,
        deltaBytes: typeof p.delta === 'string' ? Buffer.byteLength(p.delta) : undefined });
    };
    const importAttachments = await importAttachmentLookup(this.runtimeDir, this.threadId);
    this.rpc.on('notification', this.onRpcEvent);
    this.thread = new ScopedThread({ rpc: this.rpc, threadId: this.threadId, ownerName: this.ownerName,
      importAttachments,
      authorEvidence: this.authorHistory?.get(this.threadId),
      onAuthorsChanged: evidence => this.authorHistory?.remember(this.threadId, evidence) });
    const reportReadFailure = code => {
      if (!this.closed) this.diagnostic('desktop-read-failure', { code: READ_FAILURE_CODES.has(code) ? code : 'refresh-failed' });
    };
    this.thread.on('backend-failure', reportReadFailure);
    this.thread.on('snapshot', snapshot => {
      if (this.closed) return;
      // A lost native connection cannot leave an admitted room serving stale
      // history or accepting more proposals. Re-sharing requires a local gesture.
      if (snapshot.status === 'offline') {
        this.lastError = '本地 Codex 已断开，共享已停止；请重新分享会话';
        this.close({ reason: 'interrupted' }); return;
      }
      this.latestSnapshot = snapshot;
      this.diagnostic('snapshot', this.snapshotMetadata(snapshot));
      if (!this.snapshotTimer) this.snapshotTimer = setTimeout(() => { this.snapshotTimer = null; if (!this.closed) this.deliver(this.latestSnapshot); }, 100);
      if (snapshot.status === 'idle') this.approvalPending = false;
      const configurable = this.canConfigureDesktopUploads;
      const enabled = configurable && this.uploadsEnabled;
      if (this.lastDesktopUploads && !enabled) {
        this.desktopUploadsAllowed = false;
        this.discardUnsentDesktopUploads();
      }
      const uploadPolicyChanged = this.lastConfigurableUploads !== configurable || this.lastDesktopUploads !== enabled;
      this.lastConfigurableUploads = configurable; this.lastDesktopUploads = enabled;
      if (this.displayTitle !== snapshot.title || this.displayStatus !== snapshot.status || uploadPolicyChanged) {
        this.displayTitle = snapshot.title; this.displayStatus = snapshot.status; this.emit('change');
      }
    });
    this.thread.on('approval-pending', () => { this.approvalPending = true; this.emit('change'); });
    this.thread.on('approval-state', ({ pending }) => {
      if (!this.closed && this.approvalPending !== pending) { this.approvalPending = pending; this.emit('change'); }
    });
    this.thread.on('fault', ({ code }) => {
      if (this.closed) return;
      reportReadFailure(code);
      this.lastError = '会话读取失败，共享已停止；请检查本地 Codex';
      this.close({ reason: 'interrupted' });
    });
    try { await this.thread.start(); await this.connect(); }
    catch (error) { this.close(); throw error; }
    this.scheduleExpiry();
    return this;
  }
  expired(now = Date.now()) { return now >= this.expiresAt || (this.inviteExpiresAt != null && now >= this.inviteExpiresAt); }
  canExtendLease() { return this.inviteExpiresAt == null || this.expiresAt < this.inviteExpiresAt; }
  scheduleExpiry() {
    clearTimeout(this.expiry); clearTimeout(this.renewalTimer);
    if (this.closed) return;
    const remaining = Math.min(this.expiresAt, this.inviteExpiresAt ?? Number.MAX_SAFE_INTEGER) - Date.now();
    if (remaining <= 0) return this.close({ reason: 'expired' });
    this.expiry = setTimeout(() => this.scheduleExpiry(), remaining); this.expiry.unref();
    if (this.renewalSupported && this.canExtendLease()) this.scheduleRenewal(Math.max(0, remaining - RENEW_LEAD));
  }
  scheduleRenewal(wait) {
    clearTimeout(this.renewalTimer);
    this.renewalTimer = setTimeout(() => this.maybeRenew(), wait); this.renewalTimer.unref();
  }
  maybeRenew(now = Date.now()) {
    if (this.closed) return;
    if (this.expired(now)) return this.close({ reason: 'expired' });
    if (!this.renewalSupported || !this.canExtendLease() || now < this.expiresAt - RENEW_LEAD) return;
    const retryIn = this.pendingRenewal ? this.lastRenewalSentAt + RENEW_RETRY - now : 0;
    if (retryIn > 0) { this.scheduleRenewal(retryIn); return; }
    this.scheduleRenewal(RENEW_RETRY);
    this.checkConnection(now);
    if (this.closed || this.state !== 'online' || this.ws?.readyState !== WebSocket.OPEN
      || !this.thread?.snapshot || this.thread.snapshot.status === 'offline' || !this.canRenew()) return;
    // Keep one immutable target until acknowledged. A retry cannot slide the
    // deadline or extend it twice, even when an ACK or connection was lost.
    this.pendingRenewal ??= { requestId: randomUUID(), previousExpiresAt: this.expiresAt, expiresAt: Math.min(this.expiresAt + HOUR, this.inviteExpiresAt ?? Number.MAX_SAFE_INTEGER) };
    if (!send(this.ws, { type: 'renew', ...this.pendingRenewal })) return;
    this.lastRenewalSentAt = now;
    clearTimeout(this.renewalAckTimer);
    this.renewalAckTimer = setTimeout(() => {
      this.renewalAckTimer = null;
      if (!this.closed && this.pendingRenewal) this.diagnostic('renewal-timeout', {});
    }, RENEW_ACK_TIMEOUT);
    this.renewalAckTimer.unref();
  }
  confirmRenewal(message) {
    if (this.closed) return false;
    if (this.expired()) { this.close({ reason: 'expired' }); return false; }
    const pending = this.pendingRenewal;
    if (!this.renewalSupported || !pending || message.roomId !== this.roomId || message.requestId !== pending.requestId
      || message.expiresAt !== pending.expiresAt || pending.previousExpiresAt !== this.expiresAt
      || (this.inviteExpiresAt != null && message.expiresAt > this.inviteExpiresAt)) return false;
    this.expiresAt = pending.expiresAt;
    this.pendingRenewal = null; this.lastRenewalSentAt = null;
    clearTimeout(this.renewalAckTimer);
    this.scheduleExpiry();
    // Only a currently admitted, still-authorized identity gets a longer
    // recovery grant. Offline or removed visitors keep their original deadline.
    const renewed = [];
    for (const guest of this.guests.values()) {
      if (guest.status !== 'admitted' || !guest.resumeHash) continue;
      const grant = this.permissions?.get(this.admissionScope, guest.resumeHash);
      if (!grant) continue;
      this.permissions.allow(this.admissionScope, guest.resumeHash, grant, this.expiresAt);
      renewed.push({ id: guest.id, name: grant.name });
    }
    if (renewed.length) {
      try { this.checkpointMembers(); } catch { return false; }
      for (const guest of renewed) this.deliver({ type: 'visitor-recovery', scopeId: this.admissionScope,
        expiresAt: this.expiresAt, name: guest.name, resumed: true }, guest.id);
    }
    this.diagnostic('renewal-confirmed', { expiresAt: this.expiresAt });
    this.emit('change'); return true;
  }
  async connect() {
    if (this.closed) return;
    if (this.expired()) return this.close({ reason: 'expired' });
    const ws = new WebSocket(wsURL(this.relayUrl, '/host'), { lookup: lookupFresh, perMessageDeflate: false, maxPayload: 65536, handshakeTimeout: 10000 });
    this.ws = ws;
    this.lastHeartbeat = Date.now();
    ws.on('ping', () => { if (this.ws === ws) this.lastHeartbeat = Date.now(); });
    clearInterval(this.heartbeatWatch);
    this.heartbeatWatch = setInterval(() => this.checkConnection(), 15000);
    this.heartbeatWatch.unref();
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { reject(new Error('Relay registration timed out')); ws.terminate(); }, 12000);
      ws.once('open', () => {
        if (this.closed || this.expired()) { this.close({ reason: 'expired' }); return; }
        send(ws, { type: 'register', registrationSecret: this.registrationSecret,
          roomId: this.roomId, hostToken: this.hostToken, inviteToken: this.inviteToken, expiresAt: this.expiresAt, e2ee: true,
          ...(this.intranetOnly ? { inviteExpiresAt: this.inviteExpiresAt } : {}) });
      });
      ws.on('message', bytes => {
        if (this.closed || this.ws !== ws) return;
        this.lastHeartbeat = Date.now();
        let message;
        try { message = JSON.parse(bytes); } catch { return; }
        if (!message || typeof message !== 'object' || Array.isArray(message)) return;
        if (message.type === 'registered') {
          clearTimeout(timeout);
          if (this.expired()) { this.close({ reason: 'expired' }); reject(new Error('Sharing expired')); return; }
          const confirmsPending = message.renewalSupported === true && this.pendingRenewal && message.expiresAt === this.pendingRenewal.expiresAt;
          if ((this.intranetOnly && (!Object.hasOwn(message, 'inviteExpiresAt') || message.inviteExpiresAt !== this.inviteExpiresAt))
            || message.roomId !== this.roomId || !Number.isSafeInteger(message.expiresAt)
            || (message.expiresAt !== this.expiresAt && !confirmsPending)) {
            this.close(); reject(new Error('Relay returned an unexpected expiry')); return;
          }
          // Never fall back to plaintext: an older relay cannot carry this room.
          if (!Array.isArray(message.capabilities) || !message.capabilities.includes('e2ee')) {
            this.lastError = RELAY_E2EE_REQUIRED;
            this.close(); reject(Object.assign(new Error('Relay does not support end-to-end encryption'), { code: 'RELAY_NO_E2EE' })); return;
          }
          this.renewalSupported = message.renewalSupported === true;
          const firstRegistration = this.relayCapabilities === undefined;
          this.relayCapabilities = message.capabilities;
          if (firstRegistration || !this.canConfigureDesktopUploads) {
            this.desktopUploadsAllowed &&= this.canConfigureDesktopUploads;
            this.rpc?.setLocalUploadPermission?.(this.desktopUploadsAllowed);
            if (this.lastDesktopUploads && !this.desktopUploadsAllowed) this.discardUnsentDesktopUploads();
            this.lastDesktopUploads = this.desktopUploadsAllowed;
          }
          this.state = 'online'; this.retry = 0;
          if (confirmsPending) this.confirmRenewal({ ...message, requestId: this.pendingRenewal.requestId });
          if (!this.renewalSupported) { this.pendingRenewal = null; clearTimeout(this.renewalAckTimer); }
          this.scheduleExpiry(); this.emit('change'); resolve();
        }
        else if (message.type === 'registration-rejected' && this.relayCapabilities === undefined) {
          clearTimeout(timeout); reject(Object.assign(new Error('Relay rejected registration'), { code: 'RELAY_REGISTRATION_REJECTED' }));
        }
        else if (message.type === 'renewed') this.confirmRenewal(message);
        else if (message.type === 'error') { clearTimeout(timeout); reject(new Error('Relay refused registration or message')); }
        else this.receive(message);
      });
      ws.on('error', () => { clearTimeout(timeout); reject(new Error('Relay connection failed')); });
      ws.on('close', () => { clearTimeout(timeout); reject(new Error('Relay disconnected')); if (this.ws === ws) this.disconnected(); });
    });
  }
  checkConnection(now = Date.now()) {
    if (!this.closed && this.expired(now)) return this.close({ reason: 'expired' });
    // Timers resume after wake. Kill only a stale transport, retaining room ID,
    // invitation and the native thread; guests must prove their own prior approval again.
    if (!this.closed && this.ws && now - this.lastHeartbeat > 75000) this.ws.terminate();
  }
  disconnected() {
    if (this.closed) return;
    clearInterval(this.heartbeatWatch);
    clearTimeout(this.renewalTimer); clearTimeout(this.renewalAckTimer);
    this.state = 'offline';
    for (const guest of this.guests.values()) this.rememberDeparture(guest);
    this.guests.clear(); this.clearHandshakes();
    for (const id of new Set([...this.uploads?.items.values() ?? []].map(a => a.guestId))) this.uploads.dropGuest(id);
    for (const p of this.proposals.values()) {
      if (p.status === 'pending') { p.status = 'rejected'; p.text = ''; }
      else if (p.status === 'processing') p.status = 'unknown';
    }
    this.emit('change');
    clearTimeout(this.reconnect);
    if (this.expired()) return this.close({ reason: 'expired' });
    this.reconnect = setTimeout(() => this.connect().catch(() => {}), Math.min(1000 * 2 ** (this.retry = (this.retry ?? 0) + 1), 15000));
    this.reconnect.unref();
  }
  receive(message) {
    // Relay events are not awaited by EventEmitter. A failed durable grant
    // consumption must close this room, never escape as an uncaught exception
    // or fall through to an older in-memory visitor permission.
    try { this.receiveRelayMessage(message); }
    catch { this.recoveryAuthorizationFailed(); }
  }
  recoveryAuthorizationFailed() {
    this.lastError = '恢复授权无法安全保存，共享已停止。请检查运行目录。';
    try { this.close({ reason: 'interrupted' }); }
    catch { this.ws?.terminate?.(); }
    return new Error(this.lastError);
  }
  recoveryAuthorization(action) {
    try {
      if (this.recovery?.persistenceError) throw this.recovery.persistenceError;
      return action();
    } catch { throw this.recoveryAuthorizationFailed(); }
  }
  receiveRelayMessage(message) {
    if (this.closed || this.state !== 'online') return;
    if (this.expired()) return this.close({ reason: 'expired' });
    if (this.restartJoins) {
      // Keep each waiting visitor's join and handshake frames in arrival order.
      const queued = this.restartJoins.get(message.guestId);
      if (message.type === 'join-request' && !queued && this.restartJoins.size < 32) this.restartJoins.set(message.guestId, [message]);
      else if (message.type === 'guest-message' && queued && queued.length < 4) queued.push(message);
      if (message.type === 'guest-left') this.restartJoins.delete(message.guestId);
      return;
    }
    if (message.type === 'join-request') {
      // Every visitor must complete the sealed handshake before A sees a request.
      if (message.e2ee !== true || typeof message.guestId !== 'string' || this.handshakes.has(message.guestId)
        || this.guests.has(message.guestId) || this.guests.size + this.handshakes.size >= 32) return;
      const handshake = { guestId: message.guestId, resumeHash: recoveryHash(message.resumeHash) ? message.resumeHash : undefined };
      handshake.timer = setTimeout(() => this.failHandshake(message.guestId), HANDSHAKE_TIMEOUT).unref();
      this.handshakes.set(message.guestId, handshake);
      return;
    }
    if (message.type === 'guest-left') {
      if (this.handshakes.has(message.guestId)) { clearTimeout(this.handshakes.get(message.guestId).timer); this.handshakes.delete(message.guestId); }
      this.removeGuest(message.guestId, false, { forget: false }); return;
    }
    if (message.type === 'import-request') return this.receiveImportRequest(message);
    if (message.type === 'import-asset-ack' || message.type === 'import-asset-cancel') {
      const download = this.importDownloads.get(this.guests.get(message.guestId));
      if (!download || download.requestId !== message.importRequestId) return;
      if (message.type === 'import-asset-cancel') { download.cancelled = true; download.resume?.(false); }
      else if (download.index === message.index) download.resume?.(true);
      return;
    }
    if (message.type !== 'guest-message') return;
    const handshake = this.handshakes.get(message.guestId);
    if (handshake) return this.continueHandshake(handshake, message.payload);
    const guest = this.guests.get(message.guestId);
    // Plaintext or relay-originated guest payloads are never accepted.
    if (!guest?.session || message.importRequestId !== undefined) return;
    let payload, lane;
    try { ({ message: payload, lane } = guest.session.open(message.payload)); }
    catch { this.dropBrokenGuest(guest); return; }
    if (guest.status !== 'admitted') return;
    if ((lane === 'upload') !== (payload?.type === 'upload-chunk')) { this.dropBrokenGuest(guest); return; }
    if (payload?.type === 'import-key') {
      if (Object.keys(payload).length === 2 && e2ee.validKey(payload.key)) guest.importKey = payload.key;
      return;
    }
    if (payload?.type === 'snapshot-request' && Object.keys(payload).length === 1) return this.deliver(this.thread.snapshot, guest.id);
    if (payload?.type === 'image-request' && /^[a-f0-9]{64}$/.test(payload.imageId ?? '')
      && Object.keys(payload).every(k => ['type', 'imageId'].includes(k))) {
      void this.sendImage(guest, payload.imageId);
      return;
    }
    if (payload?.type === 'file-request' && /^[a-f0-9]{64}$/.test(payload.fileId ?? '')
      && (payload.representation === undefined || payload.representation === 'original')
      && Object.keys(payload).every(k => ['type', 'fileId', 'representation'].includes(k))) {
      void this.sendPreview(guest, payload.fileId, 'file', payload.representation); return;
    }
    if (payload?.type === 'activity-request' && /^[a-f0-9]{64}$/.test(payload.activityId ?? '')
      && Object.keys(payload).every(k => ['type', 'activityId'].includes(k))) {
      void this.sendPreview(guest, payload.activityId, 'activity'); return;
    }
    if (uploadMessage(payload)) {
      try {
        if (!this.uploadsEnabled) throw new UploadError('当前共享未开放附件上传。');
        this.deliver(this.uploads.receive(guest.id, payload, memberIdFor(guest)), guest.id);
      } catch (error) { this.deliver({ type: 'upload-status', uploadId: payload.uploadId, status: 'failed',
        message: error instanceof UploadError ? error.message : '上传失败，请移除后重新添加文件。' }, guest.id); }
      return;
    }
    // The relay cannot inspect sealed frames; reject what it used to reject.
    if (payload?.type !== 'proposal' || !/^[0-9a-f-]{36}$/i.test(payload.requestId ?? '') || typeof payload.text !== 'string' || payload.text.length > 8000
      || (!payload.text.trim() && !payload.attachmentIds?.length)
      || Object.keys(payload).some(k => !['type', 'requestId', 'text', 'attachmentIds'].includes(k))
      || (payload.attachmentIds !== undefined && !uploadIds(payload.attachmentIds))) return this.dropBrokenGuest(guest, 'invalid-message');
    const memberId = memberIdFor(guest), key = `${memberId}:${payload.requestId}`;
    if (this.proposals.has(key)) return this.proposalStatus(this.proposals.get(key), [guest]);
    const now = Date.now(), times = (this.proposalTimes.get(memberId) ?? []).filter(time => now - time < 60000);
    if (times.length >= PROPOSALS_PER_MINUTE) return this.deliver({ type: 'proposal-status', requestId: payload.requestId, status: 'rejected', message: '发送过快，请稍后再发。' }, guest.id);
    times.push(now); this.proposalTimes.set(memberId, times);
    const pendingBytes = [...this.proposals.values()].filter(p => ['pending', 'processing'].includes(p.status)).reduce((n, p) => n + Buffer.byteLength(p.text), 0);
    if (this.proposals.size >= 200 || pendingBytes + Buffer.byteLength(payload.text) > 65536) return this.deliver({ type: 'proposal-status', requestId: payload.requestId, status: 'rejected', message: '消息数量已达上限，请稍后再发或重新分享' }, guest.id);
    let attachments = [];
    try {
      if (payload.attachmentIds) {
        if (!this.uploadsEnabled) throw new Error('Unsupported upload');
        attachments = this.uploads.claim(guest.id, payload.attachmentIds);
      }
    } catch { return this.deliver({ type: 'proposal-status', requestId: payload.requestId, status: 'rejected', message: '附件已失效，请重新添加文件后发送。' }, guest.id); }
    const proposal = { id: key, requestId: payload.requestId, executionId: randomUUID(), memberId, guestId: guest.id, author: { id: guest.participantId, name: guest.name, kind: 'guest' }, name: guest.name, text: payload.text, attachments, status: 'pending', createdAt: Date.now() };
    this.proposals.set(key, proposal);
    if (this.requireApproval) { this.proposalStatus(proposal); this.emit('change'); }
    else void this.decide(key, true).catch(() => {});
  }
  continueHandshake(handshake, payload) {
    try {
      if (!handshake.session) {
        const accepted = e2ee.hostAccept({ key: this.e2eeKey, roomId: this.roomId, guestId: handshake.guestId, hello: payload });
        handshake.session = accepted.session;
        send(this.ws, { type: 'handshake', guestId: handshake.guestId, payload: accepted.message });
        return;
      }
      const { message: identity, lane } = handshake.session.open(payload);
      if (lane !== 'default' || identity.type !== 'identity' || Object.keys(identity).length !== 2 || !displayName(identity.name)) throw new Error('Invalid identity');
      handshake.name = displayName(identity.name);
    } catch { this.failHandshake(handshake.guestId); return; }
    clearTimeout(handshake.timer); this.handshakes.delete(handshake.guestId);
    // Recovery persistence failures propagate to receive(), which stops the room.
    this.join({ guestId: handshake.guestId, name: handshake.name, resumeHash: handshake.resumeHash, session: handshake.session });
  }
  failHandshake(guestId) {
    const handshake = this.handshakes.get(guestId);
    if (!handshake) return;
    clearTimeout(handshake.timer); handshake.session?.close();
    this.handshakes.delete(guestId);
    // A wrong or stripped invitation key never reaches A as a join request.
    send(this.ws, { type: 'close-guest', guestId, reason: 'e2ee-failed' });
  }
  clearHandshakes() {
    for (const handshake of this.handshakes.values()) { clearTimeout(handshake.timer); handshake.session?.close(); }
    this.handshakes.clear();
  }
  dropBrokenGuest(guest, reason = 'e2ee-failed') {
    // Tampered, replayed, plaintext or malformed frames end this connection
    // only. The visitor's saved approval remains for a fresh handshake.
    if (this.guests.get(guest.id) !== guest) return;
    send(this.ws, { type: 'close-guest', guestId: guest.id, reason });
    this.removeGuest(guest.id, false, { forget: false });
  }
  join({ guestId, name, resumeHash, session }) {
    if (this.closed || this.state !== 'online' || this.guests.size >= 20) { session.close(); send(this.ws, { type: 'deny', guestId }); return; }
    const hash = resumeHash;
    const recovered = hash && this.recoveryAuthorization(() => this.recovery?.consumeGrant(this.roomId, hash));
    if (this.closed || this.state !== 'online') return;
    const grant = recovered || (hash && this.permissions?.get(this.admissionScope, hash));
    this.guests.set(guestId, { id: guestId, participantId: grant?.participantId ?? randomUUID(),
      name: grant?.name ?? name, status: 'pending', session, ...(hash ? { resumeHash: hash } : {}) });
    if (grant) { this.admit(guestId, true, { resumed: !recovered }); return; }
    if (this.relayCapabilities?.includes('join-review')) send(this.ws, { type: 'join-review', guestId });
    this.emit('change');
  }
  receiveImportRequest(message) {
    const guest = this.guests.get(message.guestId);
    if (!guest || guest.status !== 'admitted' || typeof message.importRequestId !== 'string' || !/^[0-9a-f-]{36}$/i.test(message.importRequestId)) return;
    const { importRequestId } = message;
    if (message.kind === 'manifest' && Object.keys(message).length === 4) return this.sendImportManifest(guest, importRequestId);
    if (!/^[a-f0-9]{64}$/.test(message.id ?? '') || Object.keys(message).length !== 5) return;
    if (message.kind === 'image') return void this.sendImage(guest, message.id, importRequestId);
    if (message.kind === 'file') return void this.sendPreview(guest, message.id, 'file', 'original', importRequestId);
  }
  sendImportManifest(guest, importRequestId) {
    let payload = { type: 'import-unavailable' };
    try {
      if (!guest.importKey) throw new Error('No import key');
      // The recipient validates this manifest after decrypting it with the
      // guest's one-time key; the relay sees only opaque attachment ids.
      const manifest = importManifestFromGuestView(this.guestSnapshot(this.thread.snapshot, guest.id));
      const assets = new Map();
      for (const item of manifest.messages) for (const ref of item.attachments) {
        if (!ref.unavailable && !ref.remoteUrl && /^[a-f0-9]{64}$/.test(ref.id)) assets.set(ref.id, ref.kind);
      }
      const sealed = { type: 'import-manifest', sealed: base64url(e2ee.importSeal(guest.importKey, ['manifest'], e2ee.encodeJSON(manifest))),
        assets: [...assets].map(([id, kind]) => ({ id, kind })) };
      if (Buffer.byteLength(JSON.stringify(sealed)) <= FRAME_LIMIT) payload = sealed;
    } catch { /* The relay answers the recipient with a generic failure. */ }
    send(this.ws, { type: 'deliver', guestId: guest.id, importRequestId, payload });
  }
  sendImage(guest, imageId, importRequestId) { return this.sendPreview(guest, imageId, 'image', undefined, importRequestId); }
  waitForPreviewRelease(download, timeout) {
    return new Promise(resolve => {
      const wake = () => {
        clearTimeout(timer);
        this.previewWaiters.delete(wake);
        download.resume = null;
        resolve();
      };
      const timer = setTimeout(wake, timeout).unref();
      this.previewWaiters.add(wake);
      download.resume = wake;
    });
  }
  async sendPreview(guest, id, type, representation, importRequestId) {
    const download = importRequestId ? { requestId: importRequestId } : null;
    const identity = { [`${type}Id`]: id, ...(representation ? { representation } : {}) };
    const has = () => type === 'image' ? this.thread.hasImage(id)
      : type === 'activity' ? this.thread.hasActivity(id) : this.thread.hasFile(id);
    const connection = this.ws;
    const allowed = () => !download?.cancelled && !this.closed && this.state === 'online' && this.ws === connection
      && connection?.readyState === WebSocket.OPEN && !this.expired()
      && this.guests.get(guest.id) === guest && guest.status === 'admitted' && has();
    const busy = () => this.imageTransfers.has(guest.id) || this.imageTransfers.size >= 4;
    const previous = this.importDownloads.get(guest);
    if (download && busy() && allowed() && (!previous || previous.cancelled)) {
      // Visible thumbnails may already be streaming when the recipient confirms import.
      this.importDownloads.set(guest, download);
      const deadline = Date.now() + 10_000;
      while (allowed() && busy() && Date.now() < deadline) await this.waitForPreviewRelease(download, deadline - Date.now());
    }
    if (!allowed() || busy() || (importRequestId && !guest.importKey)) {
      if (download && this.importDownloads.get(guest) === download) this.importDownloads.delete(guest);
      this.deliver({ type: `${type}-unavailable`, ...identity }, guest.id, importRequestId); return;
    }
    const importKey = importRequestId ? guest.importKey : null;
    this.imageTransfers.add(guest.id);
    if (download) this.importDownloads.set(guest, download);
    try {
      const { bytes, mime } = type === 'image' ? await this.thread.readImage(id)
        : type === 'activity' ? await this.thread.readActivity(id)
        : await this.thread.readFile(id, { representation: representation ?? 'preview' });
      const total = Math.max(1, Math.ceil(bytes.length / IMAGE_CHUNK_BYTES));
      for (let index = 0; index < total; index++) {
        const deadline = Date.now() + 3000;
        while (allowed() && connection.bufferedAmount > 128 * 1024) {
          if (Date.now() > deadline) throw new Error('Slow image connection');
          await delay(10);
        }
        if (!allowed()) return;
        const chunk = bytes.subarray(index * IMAGE_CHUNK_BYTES, (index + 1) * IMAGE_CHUNK_BYTES);
        // Originals for the recipient's Co² go through the relay sealed with the
        // guest's import key; ordinary previews are sealed per session in deliver().
        const data = importKey ? Buffer.from(e2ee.importSeal(importKey, ['asset', type, id, index, total], chunk)).toString('base64')
          : chunk.toString('base64');
        if (!this.deliver({ type: `${type}-chunk`, ...identity, mime, index, total, data, ...(importKey ? { sealed: true } : {}) }, guest.id, importRequestId)) return;
        if (download && index + 1 < total && (index + 1) % importWindowChunks === 0) {
          // Only this original waits for the relay's HTTP writer; ordinary room traffic stays live.
          const drained = await new Promise(resolve => {
            const timer = setTimeout(() => resolve(false), 20_000).unref();
            download.index = index;
            download.resume = value => { clearTimeout(timer); resolve(value); };
          });
          download.resume = null;
          if (!drained) throw new Error('Original transfer interrupted');
        }
        // Let revocation, snapshots and tool approval signals run between chunks.
        if (index + 1 < total) await delay(0);
      }
    } catch {
      if (allowed()) this.deliver({ type: `${type}-unavailable`, ...identity }, guest.id, importRequestId);
    } finally {
      this.imageTransfers.delete(guest.id);
      if (download && this.importDownloads.get(guest) === download) this.importDownloads.delete(guest);
      for (const wake of this.previewWaiters) wake();
    }
  }
  diagnostic(kind, fields) { try { this.onDiagnostic({ at: new Date().toISOString(), kind, roomId: this.roomId, threadId: this.threadId, ...fields }); } catch {} }
  snapshotMetadata(snapshot) { return { revision: snapshot.revision, status: snapshot.status,
    items: snapshot.items.map(item => ({ id: item.id, role: item.role, textBytes: Buffer.byteLength(item.text) })) }; }
  get uploadsEnabled() {
    if (!this.uploads || !this.relayCapabilities?.includes('guest-upload')) return false;
    const allowed = this.rpc?.canUploadAttachments?.();
    return this.rpc?.capabilities?.transport === 'desktop-app-tools' ? this.desktopUploadsAllowed && this.canConfigureDesktopUploads && allowed === true : allowed !== false;
  }
  get canConfigureDesktopUploads() {
    return Boolean(this.uploads && this.relayCapabilities?.includes('guest-upload') && this.rpc?.capabilities?.transport === 'desktop-app-tools'
      && typeof this.rpc.setLocalUploadPermission === 'function' && this.rpc.canConfigureLocalUploads?.() === true);
  }
  guestSnapshot(payload, guestId) {
    return { ...payload, ...(guestId ? { importVersion: 2 } : {}),
      ...(payload.desktopBridge ? { desktopUploads: this.uploadsEnabled } : {}),
      capabilities: (payload.capabilities ?? []).filter(capability => this.relayCapabilities?.includes(capability)) };
  }
  sendSealed(payload, guestId) {
    // Each admitted connection has its own session, so broadcasts are sealed per guest.
    const targets = guestId ? [this.guests.get(guestId)] : [...this.guests.values()];
    let sent = false;
    for (const guest of targets) {
      if (guest?.status !== 'admitted' || !guest.session || guest.session.broken) continue;
      let envelope;
      try { envelope = guest.session.seal(payload); } catch { continue; }
      sent = send(this.ws, { type: 'deliver', guestId: guest.id, payload: envelope }) || sent;
    }
    return sent;
  }
  deliver(payload, guestId, importRequestId) {
    if (!payload) return;
    if (this.expired()) { this.close({ reason: 'expired' }); return false; }
    if (payload.type === 'snapshot') payload = this.guestSnapshot(payload, guestId);
    // Import replies go to the relay's HTTP handoff and are sealed by their callers.
    const sent = importRequestId ? send(this.ws, { type: 'deliver', guestId, importRequestId, payload }) : this.sendSealed(payload, guestId);
    if (payload.type === 'snapshot') this.deliver({ type: 'message-policy', requireApproval: this.requireApproval }, guestId);
    if (payload.type === 'snapshot' && this.uploads && this.relayCapabilities?.includes('guest-upload')) this.deliver({ type: 'upload-policy', enabled: this.uploadsEnabled,
      maxFileBytes: MAX_UPLOAD_BYTES, maxAttachments: MAX_ATTACHMENTS, chunkBytes: UPLOAD_CHUNK_BYTES }, guestId);
    if (payload.type === 'snapshot') this.diagnostic('relay-send', { ...this.snapshotMetadata(payload), sent,
      target: guestId ? 'single' : 'all', admittedGuests: [...this.guests.values()].filter(g => g.status === 'admitted').length });
    return sent;
  }
  admittedConnections(memberId) {
    return [...this.guests.values()].filter(g => g.status === 'admitted' && memberIdFor(g) === memberId);
  }
  proposalStatus(p, targets = this.admittedConnections(p.memberId)) {
    const payload = { type: 'proposal-status', requestId: p.requestId, status: p.status, authorName: p.author.name };
    if (p.message) payload.message = p.message;
    if (p.status === 'pending' || p.status === 'processing') {
      payload.text = [p.text, ...p.attachments.map(a => '📎 ' + a.name)].filter(Boolean).join('\n');
    }
    for (const guest of targets) this.deliver(payload, guest.id);
  }
  checkpointMembers() {
    if (this.intranetOnly && this.recovery) this.recoveryAuthorization(() =>
      this.recovery.checkpointMembers(this.roomId, this.admissionScope, this.permissions.grants(this.admissionScope)));
  }
  admit(id, allow, { resumed = false } = {}) {
    if (this.expired()) { this.close({ reason: 'expired' }); throw new Error('邀请已到期'); }
    const g = this.guests.get(id); if (!g || g.status !== 'pending' || this.state !== 'online') throw new Error('加入请求已失效');
    if (g.resumeHash && !resumed) {
      this.recoveryAuthorization(() => {
        if (allow) this.permissions?.allow(this.admissionScope, g.resumeHash, g, this.expiresAt);
        else { this.recovery?.revokeVisitor(this.threadId, g.resumeHash); this.permissions?.forget(this.admissionScope, g.resumeHash); }
      });
    }
    if (allow && g.resumeHash) this.checkpointMembers();
    if (this.closed || this.state !== 'online' || this.guests.get(id) !== g) throw new Error('加入请求已失效');
    const grant = allow && g.resumeHash && this.permissions?.get(this.admissionScope, g.resumeHash);
    const connections = g.resumeHash ? [...this.guests.values()].filter(other =>
      other.status === 'pending' && other.resumeHash === g.resumeHash) : [g];
    for (const connection of connections) {
      connection.status = allow ? 'admitted' : 'denied';
      connection.participantId = g.participantId;
      connection.name = g.name;
      send(this.ws, { type: allow ? 'admit' : 'deny', guestId: connection.id });
      if (!allow) { this.guests.delete(connection.id); continue; }
      if (grant) this.deliver({ type: 'visitor-recovery', scopeId: this.admissionScope, expiresAt: grant.expiresAt, name: g.name, resumed }, connection.id);
      this.deliver(this.thread.snapshot, connection.id);
      for (const p of this.proposals.values()) {
        if (p.memberId === memberIdFor(connection) && ['pending', 'processing'].includes(p.status)) this.proposalStatus(p, [connection]);
      }
    }
    this.emit('change');
  }
  setRequireApproval(requireApproval) {
    if (typeof requireApproval !== 'boolean') throw new Error('消息审批设置必须为布尔值');
    if (this.closed || this.state !== 'online') throw new Error('共享当前不可用');
    this.requireApproval = requireApproval;
    // Applies to new messages only. Pending proposals keep their explicit decisions.
    this.deliver({ type: 'message-policy', requireApproval }); this.emit('change');
  }
  setDesktopUploads(enabled) {
    if (typeof enabled !== 'boolean') throw new Error('附件上传设置必须为布尔值');
    if (this.closed || this.state !== 'online' || this.expired() || !this.canConfigureDesktopUploads) throw new Error('当前共享不支持更改附件上传设置');
    this.rpc.setLocalUploadPermission(enabled);
    this.desktopUploadsAllowed = enabled;
    if (!enabled) this.discardUnsentDesktopUploads();
    this.lastDesktopUploads = enabled;
    this.deliver(this.thread.snapshot);
    this.emit('change');
  }
  discardUnsentDesktopUploads() {
    for (const p of this.proposals.values()) {
      if (!p.attachments?.length || !['pending', 'processing'].includes(p.status) || p.attachments.some(a => a.retained)) continue;
      // Keep this proposal revoked across a later re-enable, including while
      // the queue worker is still initializing or an earlier message is busy.
      p.status = 'rejected'; p.text = ''; p.message = '附件上传已关闭，这条消息尚未提交。';
      this.proposalStatus(p);
    }
    for (const item of this.uploads.items.values()) if (!item.retained) this.uploads.remove(item);
  }
  async decide(id, allow) {
    if (this.expired()) { this.close({ reason: 'expired' }); throw new Error('邀请已到期'); }
    const p = this.proposals.get(id);
    if (!p || p.status !== 'pending') throw new Error('建议已处理或已失效');
    if (!allow) { p.status = 'rejected'; p.text = ''; this.uploads?.release(p.attachments); this.proposalStatus(p); this.emit('change'); return; }
    const canDispatch = () => !this.closed && !this.expired() && this.state === 'online' && this.admittedConnections(p.memberId).length > 0
      && (!p.attachments.length || this.uploadsEnabled);
    if (!canDispatch()) throw new Error('访客已离线或被移除');
    p.status = 'processing'; this.proposalStatus(p); this.emit('change');
    try {
      // Authorized by the local message policy or an explicit owner decision.
      // Never forward guest RPC/options or answer native tool approvals.
      const result = await this.thread.submitApproved(p.text, p.executionId, { author: p.author, attachments: p.attachments,
        canDispatch: () => p.status === 'processing' && canDispatch() });
      p.status = result?.kind === 'queued' ? 'queued' : 'accepted'; p.turnId = result?.turnId;
    } catch (error) {
      if (error.code === 'DESKTOP_STALE_USER_MESSAGE') {
        p.status = 'failed';
        p.message = '这条消息尚未发送。请分享者在 Codex 中重新加载这条会话，待重复的临时消息清除后再发送。';
      } else {
        if (error.code === 'DESKTOP_QUEUE_FILE_CONTEXT') p.message = error.safeMessage;
        p.status = ['notSubmitted', 'rejected'].includes(error.outcome) || ['SUBMISSION_REVOKED', 'ATTACHMENT_INVALID'].includes(error.code) ? 'rejected' : 'unknown';
      }
    }
    this.uploads?.release(p.attachments);
    p.text = '';
    this.diagnostic('submission', { status: p.status });
    this.proposalStatus(p); this.emit('change');
  }
  rememberDeparture(guest) {
    this.importDownloads.get(guest)?.resume?.(false);
    if (!guest?.resumeHash) return;
    this.departedGuests.set(guest.id, guest.resumeHash);
    if (this.departedGuests.size > 256) this.departedGuests.delete(this.departedGuests.keys().next().value);
  }
  guestHash(id) { return this.guests.get(id)?.resumeHash ?? this.departedGuests.get(id); }
  removeGuest(id, notifyRelay = true, { forget = true } = {}) {
    const guest = this.guests.get(id);
    const hash = this.guestHash(id);
    if (forget && hash) {
      this.recoveryAuthorization(() => {
        this.recovery?.revokeVisitor(this.threadId, hash);
        this.permissions?.forget(this.admissionScope, hash);
      });
      if (this.closed) return;
      for (const current of this.guests.values()) {
        if (current.id !== id && current.resumeHash === hash) this.removeGuest(current.id, true, { forget: false });
      }
    }
    this.rememberDeparture(guest);
    guest?.session?.close();
    if (notifyRelay) send(this.ws, { type: 'revoke', guestId: id }); this.guests.delete(id);
    if (guest) {
      const memberId = memberIdFor(guest), stillOnline = this.admittedConnections(memberId).length > 0;
      this.uploads?.dropGuest(id, { keepClaimed: stillOnline });
      if (!stillOnline) for (const p of this.proposals.values()) {
        if (p.memberId !== memberId || !['pending', 'processing'].includes(p.status)) continue;
        p.status = p.status === 'pending' ? 'rejected' : 'unknown';
        p.text = '';
        this.uploads?.release(p.attachments);
      }
    }
    this.emit('change');
  }
  view() {
    const members = new Map();
    for (const guest of this.guests.values()) {
      const key = guest.status === 'pending' ? guest.resumeHash ?? guest.id : memberIdFor(guest);
      if (!members.has(key)) members.set(key, guest);
    }
    return { roomId: this.roomId, threadId: this.threadId, ownerName: this.ownerName, requireApproval: this.requireApproval, title: this.thread?.snapshot?.title ?? '共享会话', state: this.state, endReason: this.endReason, startedAt: this.startedAt, expiresAt: this.expiresAt, renewalSupported: this.renewalSupported,
      ...(this.rpc?.capabilities?.transport === 'desktop-app-tools' && typeof this.rpc.setLocalUploadPermission === 'function'
        ? { canConfigureDesktopUploads: this.canConfigureDesktopUploads, desktopUploads: this.uploadsEnabled } : {}),
      ...(this.intranetOnly ? { intranetOnly: true, inviteLifetime: this.inviteLifetime, inviteExpiresAt: this.inviteExpiresAt } : {}),
      inviteUrl: `${this.inviteOrigin}/#room=${this.roomId}&invite=${this.inviteToken}${this.admissionScope ? `&scope=${this.admissionScope}` : ''}&k=${this.e2eeKey}`, guests: [...members.values()],
      proposals: [...this.proposals.values()].filter(p => ['pending', 'processing'].includes(p.status)).concat([...this.proposals.values()].filter(p => !['pending', 'processing'].includes(p.status)).slice(-20)).map(({executionId, attachments, ...p}) => ({...p, attachments: attachments?.map(a => ({ name: a.name, size: a.size })), text: ['pending','processing'].includes(p.status) ? p.text : ''})), approvalPending: Boolean(this.approvalPending), lastError: this.lastError ?? null };
  }
  close({ preserveAdmissions = false, reason } = {}) {
    if (this.closed) return; this.closed = true; this.state = 'revoked';
    this.endReason = reason;
    if (!preserveAdmissions) this.permissions?.revoke(this.admissionScope);
    else this.deliver({ type: 'share-paused' });
    clearTimeout(this.expiry); clearTimeout(this.reconnect); clearTimeout(this.snapshotTimer);
    clearTimeout(this.renewalTimer); clearTimeout(this.renewalAckTimer); this.pendingRenewal = null;
    clearInterval(this.heartbeatWatch);
    clearInterval(this.uploadPruner); this.uploads?.close();
    for (const p of this.proposals.values()) {
      if (p.status === 'pending') p.status = 'rejected';
      else if (p.status === 'processing') p.status = 'unknown';
      p.text = '';
    }
    this.approvalPending = false;
    send(this.ws, { type: 'revoke', ...(this.recovery && ['expired', 'interrupted', 'paused'].includes(reason) ? { reason } : {}) });
    this.ws?.close(); this.thread?.close();
    if (this.onRpcEvent) this.rpc?.off('notification', this.onRpcEvent);
    this.rpc?.close();
    for (const guest of this.guests.values()) { this.rememberDeparture(guest); guest.session?.close(); }
    this.guests.clear(); this.clearHandshakes(); this.emit('change');
  }
}

export async function startOwner({ socketPath, relayUrl, ensureRelay, registrationSecret, ownerDir, runtimeDir, port = 0, rpcFactory = RpcClient.connect,
  listThreads, selectThread, attached = false, history, recovery, authorHistory = createMessageAuthorHistory(), managerSettings = createManagerSettings(), permissions = new GuestPermissions(), connection = { state: 'not-started' }, checkConnection, rebuildRelay,
  reconnectDesktop, getDesktopConnection = () => null, getNetwork = () => ({ intranetOnly: false, lanAddress: null, interfaces: [], configurable: false }), setNetwork, getInviteOrigin, onDiagnostic, onState = () => {} }) {
  const ownerToken = secret(); const connections = new Set(); const rooms = new Map();
  const pendingThreads = new Set();
  let sharingGeneration = 0;
  let networkChanging = false, networkOperations = 0;
  let closed = false;
  let baseUrl;
  const types = { '/': ['index.html', 'text/html; charset=utf-8'], '/owner.js': ['owner.js', 'text/javascript; charset=utf-8'], '/owner.css': ['owner.css', 'text/css; charset=utf-8'],
    '/i18n.js': ['i18n.js', 'text/javascript; charset=utf-8'], '/locales.json': ['locales.json', 'application/json; charset=utf-8'],
    '/app-icon.png': ['app-icon.png', 'image/png'] };
  const localHost = req => req.headers.host === `127.0.0.1:${server.address().port}` || req.headers.host === `localhost:${server.address().port}`;
  const server = http.createServer(async (req, res) => {
    if (!localHost(req)) { res.writeHead(403).end(); return; }
    const resource = types[req.url];
    if (req.method !== 'GET' || !resource) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': resource[1], 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff', 'content-security-policy': `default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' ws://127.0.0.1:${server.address().port} ws://localhost:${server.address().port}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` });
    try {
      let bytes;
      try { bytes = await fs.readFile(path.join(ownerDir, resource[0])); }
      catch (error) {
        if (req.url !== '/app-icon.png' || error.code !== 'ENOENT') throw error;
        bytes = await fs.readFile(new URL('../macos/AppIcon.png', import.meta.url));
      }
      res.end(bytes);
    } catch { res.end(); }
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 65536, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    if (!localHost(req) || req.url !== '/owner' || req.headers.origin !== `http://${req.headers.host}`) return socket.destroy();
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws));
  });
  const state = () => {
    const network = getNetwork();
    const managerRoom = room => {
      const view = room.view();
      if (room.intranetOnly && Object.hasOwn(network, 'guestOrigin')) {
        if (!network.guestOrigin || connection.state !== 'local' || room.state !== 'online' || room.expired()
          || room.inviteOrigin !== getInviteOrigin?.() || !network.interfaces?.some(item => item.address === network.lanAddress)) {
          view.inviteUrl = null;
        } else if (network.guestOrigin !== room.inviteOrigin) {
          view.ipInviteUrl = view.inviteUrl;
          view.inviteUrl = network.guestOrigin + view.ipInviteUrl.slice(room.inviteOrigin.length);
        }
      }
      return view;
    };
    const current = { type: 'state', attached, appInfo, connection, network, desktop: getDesktopConnection(), networkBusy: networkChanging || networkOperations > 0 || pendingThreads.size > 0, settings: managerSettings.get(), history: history?.list() ?? [], historyFailed: history?.failed ?? false, authorHistoryFailed: authorHistory.failed,
      recoveryRequests: recovery?.list() ?? [],
      waitingLanRooms: recovery?.waitingLanRooms?.() ?? [],
      rooms: [...rooms.values()].reverse().sort((a, b) => b.startedAt - a.startedAt).map(managerRoom) };
    return { ...current, attention: attentionFor(current) };
  };
  const threadPage = async (options, verifyInstallation = false) => {
    const result = await listThreads(options, verifyInstallation);
    return Array.isArray(result) ? { threads: result, total: result.length, nextCursor: null } : result;
  };
  const broadcast = () => {
    const current = state();
    for (const ws of connections) send(ws, current);
    const active = current.rooms.filter(r => r.state !== 'revoked');
    onState({ rooms: active.length, attention: current.attention,
      pending: active.reduce((n, r) => n + r.guests.filter(g => g.status === 'pending').length + r.proposals.filter(p => p.status === 'pending').length, 0)
        + current.recoveryRequests.filter(r => ['pending', 'failed'].includes(r.status)).length });
  };
  recovery?.on('change', broadcast);
  // A restart takes the thread and policy exclusively from the verified local checkpoint.
  const createShare = async (options, canContinue, restart) => {
    const { threadId } = options;
    const inviteLifetime = validateInviteLifetime(getNetwork().intranetOnly, options.inviteLifetime);
    if (options.requireApproval !== undefined && typeof options.requireApproval !== 'boolean') throw new Error('消息审批设置必须为布尔值');
    if (!displayName(options.ownerName ?? '分享者')) throw new Error('请填写 1–40 个字符的显示名称');
    if (typeof threadId !== 'string') throw new Error('请选择尚未共享的会话');
    if (pendingThreads.has(threadId) || [...rooms.values()].some(r => !r.closed && r.threadId === threadId)) throw new Error('请选择尚未共享的会话');
    const { shareLimit } = managerSettings.get();
    const sharingCount = new Set([...pendingThreads, ...[...rooms.values()].filter(r => !r.closed).map(r => r.threadId)]).size;
    if (shareLimit !== null && sharingCount >= shareLimit) throw Object.assign(new Error('已达到同时共享上限（{limit} 条）'),
      { code: 'SHARE_LIMIT_REACHED', values: { limit: shareLimit } });
    pendingThreads.add(threadId);
    const generation = sharingGeneration;
    const current = () => !closed && generation === sharingGeneration && canContinue();
    let room;
    broadcast();
    try {
      let selection;
      if (selectThread) selection = await selectThread(threadId, { activate: !restart, canContinue: current });
      else if (listThreads && !(await threadPage()).threads.some(t => t.id === threadId)) throw new Error('请选择列表中的会话');
      if (!current()) throw new Error('本次共享已取消，请重新操作');
      const activeRelay = ensureRelay ? await ensureRelay() : relayUrl;
      if (!current()) throw new Error('本次共享已取消，请重新操作');
      room = new SharedRoom({ socketPath, threadId, permissions, recovery, authorHistory, runtimeDir, restart,
        inheritAdmissions: options.inheritAdmissions === true, ownerName: options.ownerName, requireApproval: options.requireApproval, desktopUploads: options.desktopUploads,
        relayUrl: activeRelay, inviteOrigin: getInviteOrigin?.(), intranetOnly: getNetwork().intranetOnly, inviteLifetime,
        registrationSecret, rpcFactory, onDiagnostic, canRenew: () => !closed && ['online', 'local'].includes(connection.state) });
      let historyKey;
      const remember = () => {
        if (!room.historyStarted) return;
        const title = (room.thread?.snapshot?.title ?? '共享会话').slice(0, 300);
        try {
          recovery?.updateRoom(room.roomId, { state: room.state, endReason: room.endReason,
            expiresAt: room.expiresAt, title, requireApproval: room.requireApproval, desktopUploads: room.desktopUploadsAllowed });
        } catch (error) {
          if (!recovery?.persistenceError) throw error;
          room.lastError = '恢复记录无法安全保存，共享已暂停。请检查运行目录权限。';
          room.close({ reason: 'interrupted' }); return;
        }
        const key = JSON.stringify([title, room.requireApproval]);
        if (key !== historyKey) {
          historyKey = key;
          history?.remember({ threadId: room.threadId, title, ownerName: room.ownerName,
            requireApproval: room.requireApproval, lastSharedAt: room.startedAt });
        }
      };
      room.on('change', () => { remember(); broadcast(); }); rooms.set(room.roomId, room);
      try { await room.start(selection); } catch (error) {
        if (['DESKTOP_IPC_TIMEOUT', 'DESKTOP_NO_OWNER'].includes(error.code)) throw error;
        // Name the real cause: retrying cannot help until the relay is upgraded.
        if (error.code === 'RELAY_NO_E2EE') throw new Error(RELAY_E2EE_REQUIRED);
        if (error.code === 'RELAY_REGISTRATION_REJECTED') throw new Error(RELAY_REGISTRATION_REFUSED);
        throw new Error('共享失败：请确认会话已有首轮记录，且公网中继可连接');
      }
      const authorized = current();
      if (!authorized || room.closed) throw new Error('本次共享已取消，请重新操作');
      if (restart) {
        permissions.restore(threadId, restart.admissionScope, authorized.members);
        recovery.markRestarted(room.roomId, room.expiresAt, room.inviteToken);
        room.historyStarted = true;
        const waiting = room.restartJoins;
        room.restartJoins = null;
        for (const queued of waiting.values()) for (const message of queued) room.receive(message);
        remember();
        return room;
      }
      room.historyStarted = true;
      recovery?.registerRoom({ roomId: room.roomId, inviteToken: room.inviteToken, admissionScope: room.admissionScope, threadId: room.threadId,
        title: (room.thread?.snapshot?.title ?? '共享会话').slice(0, 300), ownerName: room.ownerName,
        requireApproval: room.requireApproval, desktopUploads: room.desktopUploadsAllowed, inviteLifetime: room.inviteLifetime, intranetOnly: room.intranetOnly,
        origin: room.inviteOrigin, state: room.state, expiresAt: room.expiresAt, inviteExpiresAt: room.inviteExpiresAt });
      room.checkpointMembers();
      remember(); await history?.flush();
      if (!current() || room.closed) throw new Error('本次共享已取消，请重新操作');
      return room;
    } catch (error) {
      if (room) { room.close(); rooms.delete(room.roomId); }
      throw error;
    } finally { pendingThreads.delete(threadId); broadcast(); }
  };
  wss.on('connection', ws => {
    let authenticated = false;
    const timer = setTimeout(() => ws.close(1008), 5000);
    ws.on('message', async bytes => {
      let m;
      try { m = JSON.parse(bytes); } catch { return ws.close(1008); }
      if (!m || typeof m !== 'object' || Array.isArray(m)) return ws.close(1008);
      if (!authenticated) {
        if (m.type !== 'auth' || !equal(m.token, ownerToken)) return ws.close(1008);
        authenticated = true; clearTimeout(timer); connections.add(ws); send(ws, state()); return;
      }
      try {
        if (networkChanging && ['share', 'reshare', 'rebuild-relay', 'check-connection', 'reconnect-desktop', 'set-network-mode'].includes(m.type)) throw new Error('正在切换访问范围，请等待完成');
        if (m.type === 'set-share-limit') {
          await managerSettings.setShareLimit(m.shareLimit);
          broadcast(); send(ws, { type: 'settings-result', settings: managerSettings.get() });
        } else if (m.type === 'set-network-mode') {
          if (!setNetwork || !getNetwork().configurable) throw new Error('当前启动参数管理分享地址，无法在此切换');
          if (Object.keys(m).some(key => !['type', 'intranetOnly', 'lanAddress'].includes(key)) || typeof m.intranetOnly !== 'boolean'
            || (m.lanAddress !== undefined && !privateIPv4(m.lanAddress))) throw new Error('无效的内网共享设置');
          const network = getNetwork();
          const move = network.intranetOnly && m.intranetOnly && m.lanAddress && network.lanAddress && network.lanAddress !== m.lanAddress;
          if (pendingThreads.size || networkOperations || (!move && [...rooms.values()].some(room => !room.closed))) throw new Error('请先结束所有共享，并等待正在进行的操作完成');
          networkChanging = true; broadcast();
          try { await setNetwork({ intranetOnly: m.intranetOnly, lanAddress: m.intranetOnly ? m.lanAddress ?? null : null }); }
          finally { networkChanging = false; broadcast(); }
          if (move && getInviteOrigin?.()) await restoreLanRooms(getInviteOrigin());
          send(ws, { type: 'network-result', network: getNetwork(), ...(move ? { moved: true } : {}) });
        } else if (m.type === 'stop-waiting-lan-room') {
          const scope = recovery?.stopWaitingLanRoom(m.roomId);
          if (!scope) throw new Error('共享不存在');
          permissions.revoke(scope);
        } else if (m.type === 'reconnect-desktop') {
          if (!reconnectDesktop || Object.keys(m).some(key => key !== 'type') || pendingThreads.size || networkOperations) throw new Error('暂时无法重新连接 Codex，请等待当前操作完成');
          networkOperations++; broadcast();
          try { await reconnectDesktop(); broadcast(); send(ws, { type: 'desktop-result', connected: true }); }
          finally { networkOperations--; broadcast(); }
        } else if ((m.type === 'check-connection' && checkConnection) || (m.type === 'rebuild-relay' && rebuildRelay)) {
          networkOperations++; broadcast();
          try {
            if (m.type === 'check-connection') await checkConnection(); else await rebuildRelay();
            send(ws, { type: 'connection-result', ...(m.type === 'rebuild-relay' ? { rebuilt: true } : {}) });
          } finally { networkOperations--; broadcast(); }
        } else if (m.type === 'dismiss-room') {
          if (typeof m.roomId !== 'string' || !m.roomId || m.roomId.length > 128
            || Object.keys(m).some(key => !['type', 'roomId'].includes(key))) throw new Error('无效的共享标识');
          const room = rooms.get(m.roomId);
          if (room && !room.closed) throw new Error('共享尚未结束，无法移除');
          rooms.delete(m.roomId); broadcast();
        } else if (m.type === 'select-thread' && selectThread) {
          if (typeof m.threadId !== 'string' || m.threadId.length > 100) throw new Error('请填写有效的 Codex 会话 ID');
          await selectThread(m.threadId.trim());
          send(ws, { type: 'threads', attached, selectedThreadId: m.threadId.trim(), ...await threadPage() });
        } else if (m.type === 'threads' && listThreads) {
          const cursor = m.cursor ?? 0, search = m.search ?? '';
          if (!Number.isSafeInteger(cursor) || cursor < 0 || typeof search !== 'string' || search.length > 200) throw new Error('无效的会话列表查询');
          send(ws, { type: 'threads', attached, cursor, search, ...await threadPage({ cursor, search }, m.verifyInstallation === true) });
        } else if (m.type === 'threads') {
          const rpc = await rpcFactory(socketPath);
          try { const data = await rpc.request('thread/list', { limit: 50 }); send(ws, { type: 'threads', threads: data.data.map(t => ({ id: t.id, name: t.name || t.preview?.slice(0, 80) || '未命名会话' })) }); }
          finally { rpc.close(); }
        } else if (m.type === 'share' || m.type === 'reshare') {
          if (networkOperations) throw new Error('正在检查或重建连接，请等待完成');
          validateInviteLifetime(getNetwork().intranetOnly, m.inviteLifetime);
          if (m.type === 'reshare') {
            if (pendingThreads.has(m.threadId)) throw new Error('此会话正在重新分享，请等待完成');
            const saved = history?.list().find(entry => entry.threadId === m.threadId);
            if (!saved) throw new Error('没有找到分享历史，请从会话列表重新选择');
            // Restoring history is a local gesture, not automatic reauthorization.
            for (const room of rooms.values()) if (!room.closed && room.threadId === saved.threadId) {
              if (room.state === 'online') throw new Error('会话仍在共享，请复制当前邀请');
              room.close({ preserveAdmissions: true });
            }
            m.ownerName = saved.ownerName; m.requireApproval = saved.requireApproval;
          }
          const room = await createShare({ ...m, inheritAdmissions: m.type === 'reshare' }, () => ws.readyState === WebSocket.OPEN);
          send(ws, { type: 'share-result', threadId: m.threadId, roomId: room.roomId, restored: m.type === 'reshare' });
        } else if (m.type === 'approve-recovery' || m.type === 'reject-recovery') {
          if (!recovery || typeof m.requestId !== 'string' || m.requestId.length > 100
            || Object.keys(m).some(key => !['type', 'requestId'].includes(key))) throw new Error('恢复申请不可用');
          if (m.type === 'reject-recovery') {
            recovery.reject(m.requestId);
          } else {
            if (networkChanging || networkOperations) throw new Error('正在处理网络连接，请等待完成');
            const request = recovery.beginApproval(m.requestId);
            if (request) {
              let created;
              try {
                const generation = sharingGeneration;
                const current = () => !closed && generation === sharingGeneration && ws.readyState === WebSocket.OPEN
                  && recovery.approvalCurrent(m.requestId);
                if (request.intranetOnly !== getNetwork().intranetOnly
                  || request.origin !== (getInviteOrigin?.() ?? relayUrl)) throw new Error('恢复入口已改变，请重新发送邀请');
                if (pendingThreads.has(request.threadId)) throw new Error('此会话正在重新分享，请等待完成');
                let target = [...rooms.values()].find(r => !r.closed && r.threadId === request.threadId);
                if (target && (target.state !== 'online' || target.expired() || target.inviteOrigin !== request.origin)) {
                  throw new Error('共享正在重连，请连接恢复后重试');
                }
                if (!target) {
                  target = created = await createShare({ threadId: request.threadId, ownerName: request.ownerName,
                    requireApproval: request.requireApproval, desktopUploads: request.desktopUploads === true, inviteLifetime: request.inviteLifetime }, current);
                }
                if (!current() || target.closed || target.state !== 'online' || target.expired()
                  || !recovery.approve(m.requestId, { roomId: target.roomId, inviteUrl: target.view().inviteUrl, expiresAt: target.expiresAt })) {
                  throw new Error('恢复申请已取消或过期');
                }
              } catch (error) {
                if (created) created.close();
                recovery.fail(m.requestId);
                throw error;
              }
            }
          }
          broadcast(); send(ws, { type: 'recovery-result', requestId: m.requestId });
        } else {
          const room = rooms.get(m.roomId); if (!room) throw new Error('共享不存在');
          if (m.type === 'set-message-policy') room.setRequireApproval(m.requireApproval);
          else if (m.type === 'set-desktop-uploads') {
            if (Object.keys(m).some(key => !['type', 'roomId', 'enabled'].includes(key))) throw new Error('附件上传设置无效');
            room.setDesktopUploads(m.enabled);
          }
          else if (m.type === 'admit') room.admit(m.guestId, true);
          else if (m.type === 'deny') room.admit(m.guestId, false);
          else if (m.type === 'approve') await room.decide(m.proposalId, true);
          else if (m.type === 'reject') await room.decide(m.proposalId, false);
          else if (m.type === 'remove-guest') {
            const hash = room.guestHash(m.guestId);
            room.removeGuest(m.guestId);
            if (hash) for (const other of rooms.values()) {
              if (other !== room && other.admissionScope === room.admissionScope) {
                for (const guest of other.guests.values()) if (guest.resumeHash === hash) other.removeGuest(guest.id);
              }
            }
          }
          else if (m.type === 'revoke' && !room.closed) { recovery?.revokeThread(room.threadId); room.close(); }
          else if (m.type === 'revoke') { /* A stale card cannot revoke a replacement share. */ }
          else throw new Error('不支持的操作');
        }
      } catch (error) {
        if (['DESKTOP_IPC_TIMEOUT', 'DESKTOP_NO_OWNER', 'DESKTOP_IPC_UNAVAILABLE'].includes(error.code)) {
          // Structural diagnostics only: no request params, text, titles or capabilities.
          try { onDiagnostic?.({ event: 'desktop-ipc-failure', operation: m.type, code: error.code,
            method: error.method ?? (error.phase === 'connect' ? 'initialize' : 'thread-owner-discovery'),
            ...(error.systemCode ? { systemCode: error.systemCode } : {}),
            phase: error.phase ?? 'routing', elapsedMs: error.elapsedMs }); } catch {}
        }
        send(ws, { type: 'error', operation: m.type, message: error.message,
          ...(error.code === 'SHARE_LIMIT_REACHED' ? { code: error.code, values: error.values } : {}) });
      }
    });
    ws.on('error', () => {}); ws.on('close', () => { clearTimeout(timer); connections.delete(ws); });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const restarting = new Map();
  const restartRoom = async (roomId, origin, authorize) => {
    const eligible = () => !closed && !networkChanging && !networkOperations && getNetwork().intranetOnly
      && origin === getInviteOrigin?.() && authorize();
    const saved = eligible();
    if (!saved) return false;
    if (!restarting.has(roomId)) {
      const attempt = createShare(saved, eligible, saved).then(() => true).finally(() => restarting.delete(roomId));
      restarting.set(roomId, attempt);
    }
    return restarting.get(roomId);
  };
  async function restoreLanRooms(origin) {
    for (const roomId of recovery?.restartRoomIds(origin) ?? []) {
      if (closed) break;
      try { await restartRoom(roomId, origin, () => recovery.hostRestartAuthorization(roomId, origin)); }
      catch { /* Keep the checkpoint for a later attempt when Desktop or capacity is available. */ }
    }
  }
  return { url: `${baseUrl}/#owner=${ownerToken}`, baseUrl, rooms, restoreLanRooms,
    notifyDesktopChanged() { if (!closed) broadcast(); },
    resumeLanRoom(proof, origin) {
      return restartRoom(proof.roomId, origin, () => recovery?.getRestartAuthorization(proof, origin));
    },
    setConnection(value) { connection = value; broadcast(); for (const room of rooms.values()) room.maybeRenew(); },
    checkConnections() { for (const room of rooms.values()) { room.checkConnection(); room.maybeRenew(); } },
    revokeAll() { sharingGeneration++; recovery?.clear(); permissions.clear(); for (const room of rooms.values()) room.close(); broadcast(); },
    pauseAll() { sharingGeneration++; for (const room of rooms.values()) room.close({ preserveAdmissions: true, reason: 'paused' }); broadcast(); },
    async close({ preserveRecovery = false } = {}) {
      closed = true; sharingGeneration++;
      if (!preserveRecovery) recovery?.clear();
      recovery?.off('change', broadcast);
      for (const room of rooms.values()) room.close({ preserveAdmissions: true, ...(preserveRecovery ? { reason: 'paused' } : {}) });
      for (const ws of wss.clients) ws.terminate();
      await new Promise(r => wss.close(r)); await new Promise(r => server.close(r));
    } };
}
