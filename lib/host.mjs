import { historyView, reconcileHistoryNotices } from './history-view.mjs';
import { visibleNotices } from './session-notices.mjs';
import { exportableOriginal, ownerExporter, selectedManifest } from './conversation-export.mjs';
import { loadWebAssets } from './web-assets.mjs';
import { createRequire } from 'node:module';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { RpcClient } from './rpc.mjs';
import { UUID } from './host-protocol.mjs';
import { HostedThread } from './hosted-thread.mjs';
import { dialogue, messageVersion } from './message-pages.mjs';
// The isolated and demo runtimes still hand rooms a Codex RPC; it is served
// through the Codex provider in-process, so the room itself never sees it.
import { openCodexRpcSession, isolatedCodexForkSource } from './codex-provider.mjs';
import { openForkShares } from './fork-shares.mjs';
import { ApiVisits } from './api-visits.mjs';
import { apiFailure, checkedProject, selectApiSession } from './share-api-access.mjs';
import { lookupFresh } from './network.mjs';
import { displayName } from './display-name.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { IMAGE_CHUNK_BYTES } from './thread-images.mjs';
import { importManifestFromGuestView, importWindowChunks } from './import-handoff.mjs';
import { e2ee } from './e2ee.mjs';
import { base64url } from './e2ee-protocol.mjs';
import { GuestPermissions, recoveryHash } from './guest-permissions.mjs';
import { attentionFor } from './attention.mjs';
import { createManagerSettings } from './manager-settings.mjs';
import { DEFAULT_EXPORT_POLICY, fileDestination } from './export-policy.mjs';
import { createMessageAuthorHistory } from './message-author-history.mjs';
import { appInfo } from './app-info.mjs';
import { privateIPv4 } from './lan-network.mjs';
import { createVisitorResolver, deviceLabel, visitorDevice } from './visitor-device.mjs';
import { GuestUploads, UploadError, uploadMessage, uploadIds, MAX_UPLOAD_BYTES, MAX_ATTACHMENTS, UPLOAD_CHUNK_BYTES } from './guest-uploads.mjs';

// Guests that announce `ack: true` acknowledge chunks as they arrive. The host
// keeps at most this many unacknowledged chunks in flight, about 680 KB sealed,
// so a slow guest link never fills the relay's 1 MiB per-guest buffer.
export const TRANSFER_WINDOW_CHUNKS = 16;
export const TRANSFER_ACK_TIMEOUT_MS = 30_000;
// Sent with `*-unavailable` so a guest can say why; older guests ignore it.
const transferFailure = reason => Object.assign(new Error(reason), { transferReason: reason });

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
  'desktop_read_failed', 'desktop_thread_mismatch', 'desktop_bridge_timeout', 'desktop_bridge_disconnected', 'unexpected_bridge_message',
  'desktop_app_incompatible', 'desktop_app_turn_too_large', 'desktop_app_disconnected',
  'author-metadata-limit', 'live-buffer-limit', 'refresh-failed',
]);
// A delivery the host Agent refused before writing is a failed submission, not
// the sharer's decision. Only fixed text is shown: provider error text stays local.
const NOT_SUBMITTED_CODES = new Set(['SUBMISSION_REVOKED', 'ATTACHMENT_INVALID']);
const SUBMISSION_FAILURES = new Map([
  ['DESKTOP_QUEUE_FILE_CONTEXT', '文字中包含 Codex 会识别为附件的文件描述。请通过附件按钮选择文件，或移除文件描述后再发送。'],
  ['DESKTOP_QUEUE_DAEMON_UNSUPPORTED', '检测到 Codex 常驻服务接口，当前提交方式无法安全使用，消息尚未提交。'],
  ['DESKTOP_QUEUE_UNAVAILABLE', '无法启动 Codex 消息提交接口，消息尚未提交。'],
  ['SUBMISSION_REVOKED', '提交前授权已失效，消息尚未提交。'],
  ['ATTACHMENT_INVALID', '附件已失效或发生变化，消息尚未提交。'],
  ['attachment_invalid', '附件已失效或发生变化，消息尚未提交。'],
  ['HOST_UPLOAD_UNAVAILABLE', '附件已失效或发生变化，消息尚未提交。'],
  ['DESKTOP_APP_UPLOAD_UNAVAILABLE', '附件已失效或发生变化，消息尚未提交。'],
]);
const SUBMISSION_FAILED = '主机 Agent 没有接收这条消息，消息尚未提交，可以重新发送。';
const uploadsRevokedInFlight = new WeakSet();
const diagnosticCode = code => typeof code === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(code) ? code : 'unclassified';
const ROOM_CONNECTION_CODES = new Set(['EACCES', 'EPERM', 'ECONNREFUSED', 'ECONNRESET',
  'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN']);
const PUBLIC_INVITE_ERRORS = new Set(['PUBLIC_HEALTH_TIMEOUT', 'PUBLIC_HEALTH_FAILED', 'PUBLIC_TUNNEL_EXITED',
  'PUBLIC_TUNNEL_UNAVAILABLE', 'PUBLIC_TUNNEL_TIMEOUT']);
const OWNER_FAILURE_CODES = new Set([...PUBLIC_INVITE_ERRORS, 'DESKTOP_BRIDGE_OPERATION_FAILED', 'DESKTOP_BRIDGE_SOURCE_CONFLICT',
  'DESKTOP_BRIDGE_UPDATE_FAILED', 'DESKTOP_BRIDGE_INSTALL_PENDING', 'DESKTOP_BRIDGE_DISABLED',
  'MARKETPLACE_CONFLICT', 'provider_timeout', 'provider_disconnected', 'provider_error', 'desktop_bridge_connect_timeout',
  'DESKTOP_APP_READ_ARGUMENTS_REJECTED', 'DESKTOP_APP_READ_CURSOR_INVALID',
  'DESKTOP_APP_READ_THREAD_UNAVAILABLE', 'DESKTOP_APP_READ_HISTORY_INCOMPLETE', 'desktop_read_failed']);
// Legacy guests have no resumable credential. Their member lifetime is one connection.
const memberIdFor = guest => guest.resumeHash ? guest.participantId : guest.id;
const PROPOSAL_PREVIEW_LIMIT = 256;
function proposalPreview(text) {
  const [firstLine, nextLine] = text.trim().split(/\r\n?|\n|\u2028|\u2029/u, 2);
  const characters = Array.from(firstLine.trimEnd());
  if (nextLine === undefined && characters.length <= PROPOSAL_PREVIEW_LIMIT) return characters.join('');
  return characters.slice(0, PROPOSAL_PREVIEW_LIMIT).join('') + '....';
}

// This is the trusted LOCAL owner controller. No browser guest can call it.
// Transports where the owner switches guest attachments on and off per room.
// The host session says whether the owner switches guest attachments per share.
const ownerUploadToggle = rpc => rpc?.capabilities?.uploadToggle === true;

export class SharedRoom extends EventEmitter {
  constructor({ relayUrl, inviteOrigin, localRegistrationUrl, apiSource, intranetOnly = false, resolveVisitorHostname = createVisitorResolver(), registrationSecret, socketPath, threadId, permissions, recovery, authorHistory, runtimeDir, inheritAdmissions = false, restart, ownerName = '分享者', requireApproval = false, getMessageApproval = () => undefined, getExportPolicy = () => DEFAULT_EXPORT_POLICY, autoAdmitVisitors = () => false, autoAdmitAgents = () => false, desktopUploads = true, ttlMs = HOUR, inviteLifetime, rpcFactory = RpcClient.connect, canRenew = () => true, onDiagnostic = () => {} }) {
    super();
    if (!displayName(ownerName)) throw new Error('请填写 1–40 个字符的显示名称');
    this.ownerName = displayName(ownerName);
    if (typeof requireApproval !== 'boolean') throw new Error('消息审批设置必须为布尔值');
    this.requireApproval = requireApproval;
    this.getMessageApproval = getMessageApproval;
    this.getExportPolicy = getExportPolicy;
    this.autoAdmitVisitors = autoAdmitVisitors;
    this.autoAdmitAgents = autoAdmitAgents;
    this.reviewRequired = new Set();
    // Older checkpoints predate queue uploads: restoring one must not expand access.
    this.desktopUploadsAllowed = restart ? restart.desktopUploads === true : desktopUploads === true;
    const url = new URL(relayUrl);
    if (!['https:', 'http:'].includes(url.protocol) || (url.protocol === 'http:' && !['127.0.0.1', 'localhost'].includes(url.hostname))) throw new Error('Relay requires HTTPS (HTTP only for loopback development)');
    const rawInvite = inviteOrigin ?? url.origin, invite = new URL(rawInvite);
    if (invite.origin !== rawInvite || invite.username || invite.password) throw new Error('Invalid invitation origin');
    if (invite.origin !== url.origin && !(intranetOnly === true && url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)
      && invite.protocol === 'http:' && privateIPv4(invite.hostname) && invite.port)) throw new Error('Separate invitation origin requires explicit private LAN transport');
    if (intranetOnly && !(invite.protocol === 'http:' && privateIPv4(invite.hostname) && invite.port)) throw new Error('LAN invitation requires an explicit private IPv4 listener');
    if (localRegistrationUrl !== undefined) {
      const registration = new URL(localRegistrationUrl);
      if (intranetOnly || url.protocol !== 'https:' || registration.origin !== localRegistrationUrl
        || registration.protocol !== 'http:' || registration.hostname !== '127.0.0.1' || !registration.port) {
        throw new Error('A public tunnel requires a local registration listener');
      }
    }
    if (!/^[A-Za-z0-9_-]{43}$/.test(registrationSecret)) throw new Error('Missing relay registration credential');
    Object.assign(this, { relayUrl: localRegistrationUrl ?? url.origin, inviteOrigin: invite.origin, intranetOnly, resolveVisitorHostname, registrationSecret, socketPath, threadId, rpcFactory, canRenew, onDiagnostic, authorHistory, runtimeDir });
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
    this.guestReceipts = new WeakMap();
    this.approvalPending = false;
    this.startedAt = now;
    if (apiSource) {
      if (!intranetOnly || permissions || recovery || restart || inheritAdmissions) throw apiFailure('INVITE_UNAVAILABLE');
      this.apiSource = apiSource;
      this.apiVisits = new ApiVisits(this);
    }
    this.permissions = permissions;
    this.publicAgentGrants = new WeakSet();
    this.recovery = recovery;
    this.admissionScope = restart ? restart.admissionScope
      : permissions?.begin(threadId, inheritAdmissions, intranetOnly ? 'lan' : invite.protocol === 'https:' ? 'public' : 'local');
    // Registration and an already waiting visitor may arrive in one WS read.
    // Queue only membership events until the restored ACL has been installed.
    this.restartJoins = restart ? new Map() : null;
    this.departedGuests = new Map();
    this.imageTransfers = new Set();
    this.transferAcks = new Map();
    // These grants belong to this room, even when both entry points share a
    // single HostedThread. Never persist or inherit them on restart.
    this.sourceEnabled = false;
    this.previewGrants = new Map();
    this.previewIds = new Map();
    this.transferAckTimeoutMs = TRANSFER_ACK_TIMEOUT_MS;
    this.importDownloads = new WeakMap();
    this.previewWaiters = new Set();
  }
  async start(selection, sibling) {
    // Two invitations share one provider session, author ledger and delivery
    // queue. Their visitors, encryption keys, proposals and lifetimes stay local.
    if (sibling) {
      if (sibling.closed || sibling.threadId !== this.threadId || sibling.intranetOnly === this.intranetOnly
        || !sibling.thread || sibling.thread.session.closed) throw new Error('共享会话已断开，请重新选择');
      this.thread = sibling.thread;
      this.threadRooms = sibling.threadRooms;
    } else {
      const session = selection?.openHostSession ? await selection.openHostSession()
        : await openCodexRpcSession({ threadId: this.threadId, runtimeDir: this.runtimeDir,
          openRpc: selection?.openScopedRpc ? () => selection.openScopedRpc() : () => this.rpcFactory(this.socketPath) });
      if (this.closed) { await session.close(); throw new Error('本次共享已取消，请重新操作'); }
      const { threadId, authorHistory } = this;
      this.thread = new HostedThread({ session, threadId, ownerName: this.ownerName,
        authorEvidence: authorHistory?.get(threadId),
        onAuthorsChanged: evidence => authorHistory?.remember(threadId, evidence) });
      this.threadRooms = new Set();
    }
    this.threadRooms.add(this);
    this.rpc = this.thread.rpcFacade;
    return this.startThread(Boolean(sibling));
  }
  async startThread(joining = false) {
    const reportReadFailure = code => {
      if (!this.closed) this.diagnostic('desktop-read-failure', { code: READ_FAILURE_CODES.has(code) ? code : 'refresh-failed' });
    };
    const onSnapshot = snapshot => {
      if (this.closed) return;
      // A lost native connection cannot leave an admitted room serving stale
      // history or accepting more proposals. Re-sharing requires a local gesture.
      if (snapshot.status === 'offline') {
        this.lastError = `本地 ${this.hostName()} 已断开，共享已停止；请重新分享会话`;
        this.close({ reason: 'interrupted' }); return;
      }
      this.latestSnapshot = snapshot;
      for (const guest of this.guests.values()) reconcileHistoryNotices(snapshot, guest.history?.snapshot);
      const sourceChanged = this.canConfigureSource !== this.thread.sourceAvailable;
      this.canConfigureSource = this.thread.sourceAvailable;
      if (!this.canConfigureSource) this.sourceEnabled = false;
      this.refreshPreviewGrants(snapshot);
      this.diagnostic('snapshot', this.snapshotMetadata(snapshot));
      this.scheduleSnapshot();
      const configurable = this.canConfigureDesktopUploads;
      const enabled = configurable && this.uploadsEnabled;
      if (this.lastDesktopUploads && !enabled) {
        this.desktopUploadsAllowed = false;
        this.discardUnsentDesktopUploads();
      }
      const uploadPolicyChanged = this.lastConfigurableUploads !== configurable || this.lastDesktopUploads !== enabled;
      this.lastConfigurableUploads = configurable; this.lastDesktopUploads = enabled;
      if (this.displayTitle !== snapshot.title || this.displayStatus !== snapshot.status || uploadPolicyChanged || sourceChanged) {
        this.displayTitle = snapshot.title; this.displayStatus = snapshot.status; this.emit('change');
      }
    };
    const onApproval = ({ pending }) => {
      if (this.closed || this.approvalPending === pending) return;
      this.approvalPending = pending;
      this.scheduleSnapshot();
      this.emit('change');
    };
    const onFault = ({ code }) => {
      if (this.closed) return;
      reportReadFailure(code);
      this.lastError = `会话读取失败，共享已停止；请检查本地 ${this.hostName()}`;
      this.close({ reason: 'interrupted' });
    };
    const listeners = { 'backend-failure': reportReadFailure, snapshot: onSnapshot, 'approval-state': onApproval, fault: onFault };
    for (const [event, handler] of Object.entries(listeners)) this.thread.on(event, handler);
    this.detachThread = () => {
      for (const [event, handler] of Object.entries(listeners)) this.thread.off(event, handler);
    };
    try {
      const snapshot = await this.thread.start();
      if (joining) {
        onSnapshot(snapshot);
        onApproval({ pending: this.thread.approvalPending });
      }
      await this.connect();
    }
    catch (error) { this.close(); throw error; }
    this.scheduleExpiry();
    return this;
  }
  scheduleSnapshot() {
    if (this.snapshotTimer) return;
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = null;
      if (!this.closed) this.deliver(this.latestSnapshot);
    }, 100);
  }
  hostName() { return this.thread?.session?.provider?.name ?? 'Desktop'; }
  // Which Desktop serves this room, as its host plugin names it.
  sourceView() {
    const provider = this.thread?.session?.provider;
    return provider ? { source: provider.id, sourceName: provider.name } : {};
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
    // MCP processes can exit between tool calls. Only an Agent approved in
    // this public room may renew offline, never an inherited or expired grant.
    const online = [...this.guests.values()].filter(g => g.status === 'admitted' && g.resumeHash && !g.automatic);
    const renewed = [];
    for (const grant of this.permissions?.grants(this.admissionScope) ?? []) {
      if (grant.expiresAt <= Date.now()) continue;
      const connections = online.filter(g => g.resumeHash === grant.hash);
      const agent = this.publicAgentGrants.has(grant);
      if (!connections.length && !agent) continue;
      const updated = this.permissions.allow(this.admissionScope, grant.hash, grant, this.expiresAt);
      if (!updated) continue;
      if (agent) this.publicAgentGrants.add(updated);
      for (const guest of connections) renewed.push({ id: guest.id, name: grant.name });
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
    this.diagnostic('room-connection', { state: 'connecting' });
    this.lastHeartbeat = Date.now();
    ws.on('ping', () => { if (this.ws === ws) this.lastHeartbeat = Date.now(); });
    clearInterval(this.heartbeatWatch);
    this.heartbeatWatch = setInterval(() => this.checkConnection(), 15000);
    this.heartbeatWatch.unref();
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (!this.closed && this.ws === ws) this.diagnostic('room-connection', { phase: 'deadline', code: 'ETIMEDOUT' });
        reject(new Error('Relay registration timed out')); ws.terminate();
      }, 12000);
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
            this.updateUploadPermission(this.desktopUploadsAllowed);
            if (this.lastDesktopUploads && !this.desktopUploadsAllowed) this.discardUnsentDesktopUploads();
            this.lastDesktopUploads = this.desktopUploadsAllowed;
          }
          this.state = 'online'; this.retry = 0;
          if (this.autoAdmitVisitors()) this.publishAdmission('visitor');
          this.diagnostic('room-connection', { state: 'online' });
          if (confirmsPending) this.confirmRenewal({ ...message, requestId: this.pendingRenewal.requestId });
          if (!this.renewalSupported) { this.pendingRenewal = null; clearTimeout(this.renewalAckTimer); }
          this.scheduleExpiry(); this.emit('change'); resolve();
        }
        else if (message.type === 'registration-rejected' && this.relayCapabilities === undefined) {
          this.diagnostic('room-connection', { state: 'offline', phase: 'connect', code: 'RELAY_REGISTRATION_REJECTED' });
          clearTimeout(timeout); reject(Object.assign(new Error('Relay rejected registration'), { code: 'RELAY_REGISTRATION_REJECTED' }));
        }
        else if (message.type === 'renewed') this.confirmRenewal(message);
        else if (message.type === 'error') {
          this.diagnostic('room-connection', { phase: 'connect', code: 'UNKNOWN_ERROR' });
          clearTimeout(timeout); reject(new Error('Relay refused registration or message'));
        }
        else this.receive(message);
      });
      ws.on('error', error => {
        if (!this.closed && this.ws === ws) this.diagnostic('room-connection', { phase: 'connect',
          code: ROOM_CONNECTION_CODES.has(error?.code) ? error.code : 'UNKNOWN_ERROR' });
        clearTimeout(timeout); reject(new Error('Relay connection failed'));
      });
      ws.on('close', code => {
        clearTimeout(timeout); reject(new Error('Relay disconnected'));
        if (this.ws === ws) {
          if (!this.closed) this.diagnostic('room-connection', { state: 'offline',
            ...(Number.isInteger(code) && code >= 1000 && code <= 4999 ? { closeCode: code } : {}) });
          this.disconnected();
        }
      });
    });
  }
  checkConnection(now = Date.now()) {
    if (!this.closed && this.expired(now)) return this.close({ reason: 'expired' });
    // Timers resume after wake. Kill only a stale transport, retaining room ID,
    // invitation and the native thread; guests must prove their own prior approval again.
    if (!this.closed && this.ws && now - this.lastHeartbeat > 75000) {
      this.diagnostic('room-connection', { phase: 'deadline', code: 'ETIMEDOUT' });
      this.ws.terminate();
    }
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
      handshake.device = visitorDevice(message.device, this.intranetOnly);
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
    // The ack lane has a larger relay budget, so it may carry nothing but acknowledgements.
    if (lane === 'ack' && payload?.type !== 'transfer-ack') { this.dropBrokenGuest(guest); return; }
    // Only preview reads may use the separate budget. The normal handlers
    // below still validate the exact fields, reference and current admission.
    if (lane === 'resource' && (guest.agent || !this.relayCapabilities?.includes('resource-lane')
      || !['image-request', 'activity-request'].includes(payload?.type))) {
      this.dropBrokenGuest(guest, 'invalid-message'); return;
    }
    if (payload?.type === 'history-request') {
      if (!guest.agent && Object.keys(payload).length === 2 && typeof payload.historyId === 'string' && /^[a-f0-9]{32}$/.test(payload.historyId))
        void this.sendHistory(guest, payload.historyId);
      return;
    }
    if (payload?.type === 'export-freeze') {
      // A live update can overtake the click while older chunks are in flight.
      // Match the exact version delivered to this connection, never newer text.
      const view = guest.recentExportViews?.find(v => v.exportVersion === payload.version);
      guest.exportView = null;
      if (view && this.getExportPolicy().formats.length && view.exportVersion === payload.version) {
        if (payload.historyId === undefined) guest.exportView = view;
        else if (guest.history?.snapshot.id === payload.historyId) {
          const expanded = historyView(view, guest.history.snapshot);
          if (expanded.historyId === payload.historyId) guest.exportView = expanded;
        }
      }
      return;
    }
    if (payload?.type === 'export-authorize') {
      if (!Number.isSafeInteger(payload.request)) return;
      const allowed = guest.exportView && guest.exportView.exportVersion === payload.version
        && fileDestination(this.getExportPolicy(), payload.format);
      this.deliver({ type: 'export-ready', request: payload.request, ...(!allowed && { error: '请刷新导出内容后重试。' }) }, guest.id);
      return;
    }
    if (payload?.type === 'export-import') {
      if (!Number.isSafeInteger(payload.request)) return;
      const view = guest.exportView;
      const policy = this.getExportPolicy();
      if (!policy.formats.includes('agent') || !view || payload.version !== view.exportVersion || !e2ee.validKey(payload.key)) {
        this.deliver({ type: 'export-ready', request: payload.request, error: '请刷新导出内容后重试。' }, guest.id);
        return;
      }
      const attempt = guest.exportAttempt = randomUUID();
      guest.importKey = guest.selectedImport = guest.importAssets = null;
      void selectedManifest(view, payload, async item => JSON.parse((await this.historySource(guest, 'activity', item.detailId).readActivity(item.detailId)).bytes), policy)
        .then(manifest => {
          if (guest.exportAttempt !== attempt || guest.status !== 'admitted' || policy !== this.getExportPolicy()) return;
          guest.importKey = payload.key;
          guest.selectedImport = manifest;
          this.deliver({ type: 'export-ready', request: payload.request }, guest.id);
        }, error => {
          if (guest.exportAttempt === attempt) this.deliver({ type: 'export-ready', request: payload.request,
            error: error.code === 'IMPORT_TOO_LARGE' || error.message.startsWith('导入清单超过')
              ? '导入清单超过 64 KiB，请减少勾选或改为导出文件。' : '请刷新并重新确认勾选内容。' }, guest.id);
        });
      return;
    }
    if (payload?.type === 'import-key') {
      if (this.getExportPolicy().formats.includes('agent') && Object.keys(payload).length === 2 && e2ee.validKey(payload.key)) {
        guest.exportAttempt = guest.selectedImport = guest.importAssets = null;
        guest.importKey = payload.key;
      }
      return;
    }
    if (payload?.type === 'snapshot-request' && Object.keys(payload).length === 1) return this.deliver(this.thread.snapshot, guest.id);
    if (guest.agent && payload?.type === 'snapshot-request' && payload.pages === true && Object.keys(payload).length === 2) {
      guest.pages = true;
      return this.deliver(this.thread.snapshot, guest.id);
    }
    if (payload?.type === 'notice-request' && typeof payload.requestId === 'string'
      && /^[a-f0-9-]{36}$/.test(payload.requestId) && typeof payload.ref === 'string' && /^[a-f0-9]{64}$/.test(payload.ref)
      && typeof payload.version === 'string' && /^[a-f0-9]{64}$/.test(payload.version)
      && Object.keys(payload).every(k => ['type', 'requestId', 'ref', 'version', 'offset', 'limit'].includes(k))) {
      const page = this.readNotice(guest, payload);
      return this.deliver(page ? { type: 'notice-page', requestId: payload.requestId, ...page }
        : { type: 'notice-unavailable', requestId: payload.requestId }, guest.id);
    }
    if (guest.pages && payload?.type === 'message-request' && typeof payload.requestId === 'string'
      && /^[a-f0-9-]{36}$/.test(payload.requestId) && typeof payload.version === 'string'
      && Object.keys(payload).every(k => ['type', 'requestId', 'messageId', 'version', 'offset', 'limit'].includes(k))) {
      // Never use a guessed ID to reach other history, tool results or another
      // room. Require visibility both at delivery and at the time of the read.
      const page = this.receiptState(guest).messages?.get(payload.messageId) === payload.version
        && this.latestSnapshot?.items.some(i => i.id === payload.messageId && dialogue(i))
        && this.thread.messagePage(payload);
      return this.deliver(page ? { type: 'message-page', requestId: payload.requestId, ...page }
        : { type: 'message-unavailable', requestId: payload.requestId }, guest.id);
    }
    const ack = payload?.ack === true, ackOk = payload?.ack === undefined || ack;
    if (payload?.type === 'image-request' && /^[a-f0-9]{64}$/.test(payload.imageId ?? '') && ackOk
      && Object.keys(payload).every(k => ['type', 'imageId', 'ack', 'export'].includes(k))) {
      void this.sendPreview(guest, payload.imageId, 'image', undefined, undefined, { ack, exportRequest: payload.export });
      return;
    }
    if (payload?.type === 'file-request' && /^[a-f0-9]{64}$/.test(payload.fileId ?? '') && ackOk
      && (payload.representation === undefined || payload.representation === 'original')
      && Object.keys(payload).every(k => ['type', 'fileId', 'representation', 'ack', 'export'].includes(k))) {
      void this.sendPreview(guest, payload.fileId, 'file', payload.representation, undefined, { ack, exportRequest: payload.export }); return;
    }
    if (payload?.type === 'activity-request' && /^[a-f0-9]{64}$/.test(payload.activityId ?? '') && ackOk
      && Object.keys(payload).every(k => ['type', 'activityId', 'ack'].includes(k))) {
      void this.sendPreview(guest, payload.activityId, 'activity', undefined, undefined, { ack }); return;
    }
    if (payload?.type === 'transfer-ack') return this.receiveTransferAck(guest, payload);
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
    const proposal = { id: key, requestId: payload.requestId, executionId: randomUUID(), memberId, guestId: guest.id, author: { id: guest.participantId, name: guest.name, kind: 'guest' }, name: guest.name,
      text: payload.text, preview: proposalPreview(payload.text), attachments, status: 'pending', createdAt: Date.now(), ...(guest.agent ? { agent: true } : {}) };
    this.proposals.set(key, proposal);
    if (this.requiresMessageApproval(guest)) { this.proposalStatus(proposal); this.emit('change'); }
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
      // Client roles are self-declared inside the authenticated channel.
      const keys = Object.keys(identity), agent = identity.client === 'agent';
      if (lane !== 'default' || identity.type !== 'identity' || !displayName(identity.name)) throw new Error('Invalid identity');
      if (this.apiVisits) {
        if (!agent && keys.length === 4 && keys.every(k => ['type', 'name', 'visit', 'proof'].includes(k))) {
          handshake.visit = identity.visit;
          handshake.proof = identity.proof;
        }
      } else if (keys.length !== (agent ? 3 : 2) || keys.some(k => !['type', 'name', 'client'].includes(k))) {
        throw new Error('Invalid identity');
      }
      handshake.name = displayName(identity.name);
      handshake.agent = agent;
    } catch { this.failHandshake(handshake.guestId); return; }
    clearTimeout(handshake.timer); this.handshakes.delete(handshake.guestId);
    // Recovery persistence failures propagate to receive(), which stops the room.
    this.join(handshake);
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
  join({ guestId, name, resumeHash, session, agent = false, device, visit, proof }) {
    if (this.closed || this.state !== 'online' || this.guests.size >= 20) { session.close(); send(this.ws, { type: 'deny', guestId }); return; }
    // A room token or an ordinary saved identity never grants API admission.
    // Claim only after the E2EE handshake, with capacity for this connection.
    const access = this.apiVisits && !agent && this.apiVisits.claim(visit, proof);
    if (this.apiVisits && !access) { session.close(); send(this.ws, { type: 'deny', guestId }); return; }
    const hash = access?.hash ?? resumeHash;
    const recovered = hash && this.recoveryAuthorization(() => this.recovery?.consumeGrant(this.roomId, hash));
    if (this.closed || this.state !== 'online') return;
    const grant = access || recovered || (hash && this.permissions?.get(this.admissionScope, hash));
    const automatic = !grant && hash && (agent ? this.autoAdmitAgents() : this.autoAdmitVisitors()) === true
      && !this.recovery?.requiresVisitorReview?.(this.threadId, hash)
      && !this.reviewRequired.has(hash) && this.reviewRequired.size < 256
      && ![...this.guests.values()].some(g => g.status === 'pending' && g.resumeHash === hash && Boolean(g.agent) === agent);
    // Scope temporary identities by role so a browser and an Agent using
    // the same credential never share proposal receipts or author IDs.
    const participantId = automatic ? createHmac('sha256', this.registrationSecret)
      .update('codex-co2/' + (agent ? 'agent' : 'browser') + '/v1/' + (this.admissionScope ?? this.roomId) + '/' + hash).digest('hex')
      : grant?.participantId ?? randomUUID();
    const guest = { id: guestId, participantId,
      name: grant?.name ?? (automatic && !agent && name === '访客' ? deviceLabel(device) : name), status: 'pending', session,
      ...(!agent && device ? { device } : {}), ...(hash ? { resumeHash: hash } : {}), ...(agent === true ? { agent: true } : {}) };
    this.guests.set(guestId, guest);
    // The manager alone gets LAN details. Never put them in the author's
    // name, admission grant, or encrypted messages to other participants.
    if (guest.device?.address) this.resolveVisitorHostname(guest.device.address).then(hostname => {
      if (!hostname || this.closed || this.guests.get(guestId) !== guest) return;
      guest.device = { ...guest.device, hostname };
      this.emit('change');
    });
    if (grant) { this.admit(guestId, true, { resumed: !recovered }); return; }
    if (automatic) { this.admit(guestId, true, { automatic: true }); return; }
    if (this.relayCapabilities?.includes('join-review')) send(this.ws, { type: 'join-review', guestId });
    this.emit('change');
  }
  // History is available only on an admitted browser's sealed connection.
  readNotice(guest, request) {
    const issued = guest.lastExportView, latest = this.latestSnapshot;
    if (!latest || !issued?.capabilities.includes('notice-pages') || this.closed || this.expired()
      || guest.status !== 'admitted' || this.guests.get(guest.id) !== guest) return null;
    const visible = view => view.notices?.some(n => n.ref === request.ref && n.version === request.version);
    if (visible(issued) && visible(latest)) return this.thread.noticePage(request);
    // History handles are scoped to the last completed transfer on this
    // browser. A more recent view may have removed or changed the notice.
    if (!guest.agent && guest.history && visible(guest.history.snapshot)
      && visible(historyView(issued, guest.history.snapshot)) && visible(historyView(latest, guest.history.snapshot))) {
      return guest.history.projection.noticePage(request);
    }
    return null;
  }

  // Each request addresses this room's open session. No thread id, paths or
  // replacement items are accepted from the browser.
  async sendHistory(guest, id) {
    const connection = this.ws;
    const active = () => !this.closed && this.state === 'online' && this.ws === connection && !this.expired()
      && this.guests.get(guest.id) === guest && guest.status === 'admitted' && !guest.agent;
    const unavailable = () => active() && this.deliver({ type: 'history-unavailable', historyId: id }, guest.id);
    if (!active() || !guest.lastExportView?.historyAvailable || guest.historyTransfer
        || Date.now() - (guest.lastHistoryRead ?? 0) < 2000) return unavailable();
    guest.lastHistoryRead = Date.now();
    const state = guest.historyTransfer = { type: 'history', id, acked: -1, sent: 0 };
    try {
      const projection = await this.thread.sharedHistory();
      if (!active()) return;
      const view = projection.historyItems;
      const items = guest.lastExportView.capabilities.includes('activity-details')
        ? view.items : view.items.filter(item => item.role !== 'activity');
      const notices = visibleNotices(view.notices, items);
      const snapshot = { id, items, ...(notices.length && { notices }), historyTruncated: view.historyTruncated, historyDetailsOmitted: view.historyDetailsOmitted };
      const bytes = Buffer.from(JSON.stringify(snapshot));
      if (bytes.length > 64 * 1024 * 1024) return unavailable();
      const total = Math.ceil(bytes.length / IMAGE_CHUNK_BYTES);
      for (let index = 0; index < total; index++) {
        if (!await this.waitForTransferAck(state, index, active)) return unavailable();
        const deadline = Date.now() + this.transferAckTimeoutMs;
        while (active() && connection.bufferedAmount > 128 * 1024) {
          if (Date.now() >= deadline) return unavailable();
          await delay(10);
        }
        if (!active()) return;
        const data = bytes.subarray(index * IMAGE_CHUNK_BYTES, (index + 1) * IMAGE_CHUNK_BYTES).toString('base64');
        if (!this.deliver({ type: 'history-chunk', historyId: id, index, total, data }, guest.id)) return;
        state.sent = index + 1;
      }
      if (active()) {
        reconcileHistoryNotices(this.latestSnapshot, snapshot);
        guest.history = { projection, snapshot };
      }
    } catch { unavailable(); }
    finally { guest.historyTransfer = null; }
  }
  // A cursor and its attachment handles belong to the same browser and room.
  // Live source/visual previews always require the current per-share grant.
  historySource(guest, type, id) {
    const history = guest.history?.projection;
    if (!history || guest.agent) return this.thread;
    if (type === 'activity' ? history.hasActivity(id)
      : type === 'image' ? history.hasImage(id) : history.hasFile(id)) return history;
    return this.thread;
  }
  publishExportPolicy() {
    for (const guest of this.guests.values()) {
      guest.exportView = guest.recentExportViews = guest.exportAttempt = null;
      guest.importKey = guest.importAssets = guest.selectedImport = null;
      const transfer = this.importDownloads.get(guest);
      if (transfer) { transfer.cancelled = true; transfer.resume?.(false); }
    }
    if (this.thread?.snapshot) this.deliver(this.thread.snapshot);
  }
  receiveImportRequest(message) {
    const guest = this.guests.get(message.guestId);
    if (!guest || guest.status !== 'admitted' || typeof message.importRequestId !== 'string' || !/^[0-9a-f-]{36}$/i.test(message.importRequestId)) return;
    const { importRequestId } = message;
    if (message.kind === 'manifest' && Object.keys(message).length === 4) return this.sendImportManifest(guest, importRequestId);
    if (!/^[a-f0-9]{64}$/.test(message.id ?? '') || Object.keys(message).length !== 5) return;
    // Legacy whole-conversation handoffs and selected imports both need a
    // grant from the exact sealed manifest, not merely a visible resource ID.
    if (!this.getExportPolicy().formats.includes('agent') || guest.importAssets?.get(message.id) !== message.kind) return;
    if (message.kind === 'image') return void this.sendImage(guest, message.id, importRequestId);
    if (message.kind === 'file') return void this.sendPreview(guest, message.id, 'file', 'original', importRequestId);
  }
  sendImportManifest(guest, importRequestId) {
    let payload = { type: 'import-unavailable' };
    try {
      const policy = this.getExportPolicy();
      if (!guest.importKey || !policy.formats.includes('agent')) throw new Error('No import key');
      // The recipient validates this manifest after decrypting it with the
      // guest's one-time key; the relay sees only opaque attachment ids.
      const manifest = guest.selectedImport ?? importManifestFromGuestView(this.guestSnapshot(this.thread.snapshot, guest.id), { policy });
      const assets = new Map();
      for (const item of manifest.messages) for (const ref of item.attachments) {
        if (!ref.unavailable && !ref.remoteUrl && /^[a-f0-9]{64}$/.test(ref.id)) assets.set(ref.id, ref.kind);
      }
      const sealed = { type: 'import-manifest', sealed: base64url(e2ee.importSeal(guest.importKey, ['manifest'], e2ee.encodeJSON(manifest))),
        assets: [...assets].map(([id, kind]) => ({ id, kind })) };
      if (Buffer.byteLength(JSON.stringify(sealed)) <= FRAME_LIMIT) {
        guest.importAssets = assets;
        payload = sealed;
      }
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
  receiveTransferAck(guest, payload) {
    const state = payload.historyId ? guest.historyTransfer : this.transferAcks.get(guest.id), key = state && `${state.type}Id`;
    if (!state || Object.keys(payload).length !== 3 || payload[key] !== state.id || !Number.isInteger(payload.index)
      || payload.index <= state.acked || payload.index >= state.sent) return;
    state.acked = payload.index;
    state.wake?.();
  }
  // Resolves once the guest has acknowledged enough chunks to send `index` (or the
  // transfer is no longer allowed), and false if the guest stays silent too long.
  waitForTransferAck(state, index, allowed) {
    const ready = () => !allowed() || index - (state.acked + 1) < TRANSFER_WINDOW_CHUNKS;
    if (ready()) return Promise.resolve(true);
    return new Promise(resolve => {
      const deadline = Date.now() + this.transferAckTimeoutMs;
      const check = () => {
        if (!ready() && Date.now() < deadline) return;
        clearInterval(timer); state.wake = null; resolve(ready());
      };
      // Polling also notices removal, pause and reconnects, which send no ack.
      const timer = setInterval(check, 250);
      timer.unref?.();
      state.wake = check;
    });
  }
  async sendPreview(guest, id, type, representation, importRequestId, { ack = false, exportRequest } = {}) {
    const download = importRequestId ? { requestId: importRequestId } : null;
    const thread = this.historySource(guest, type, id);
    const identity = { [`${type}Id`]: id, ...(representation ? { representation } : {}) };
    const policy = exportRequest !== undefined ? this.getExportPolicy() : null;
    if (policy && (!exportRequest || Object.keys(exportRequest).length !== 2 || !guest.exportView
      || guest.exportView.exportVersion !== exportRequest.version || !fileDestination(policy, exportRequest.format)
      || type === 'file' && representation !== 'original'
      || !exportableOriginal(guest.exportView, policy, id, type === 'image'))) {
      this.deliver({ type: `${type}-unavailable`, ...identity }, guest.id);
      return;
    }
    const grant = type === 'file' && this.previewGrants.get(id);
    const has = () => grant ? !guest.agent && !download && representation === undefined
      && this.previewGrants.get(id) === grant && thread.hasPreview(grant.ref)
      : type === 'image' ? thread.hasImage(id)
      : type === 'activity' ? thread.hasActivity(id) : thread.hasFile(id);
    const connection = this.ws;
    const allowed = () => !download?.cancelled && (!policy || policy === this.getExportPolicy())
      && !this.closed && this.state === 'online' && this.ws === connection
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
      this.deliver({ type: `${type}-unavailable`, ...identity, ...(busy() ? { reason: 'busy' } : {}) }, guest.id, importRequestId); return;
    }
    const importKey = importRequestId ? guest.importKey : null;
    // Acknowledgements pace ordinary guest transfers only; imports have their own relay window.
    const acks = ack && !importRequestId ? { type, id, acked: -1, sent: 0, wake: null } : null;
    if (acks) this.transferAcks.set(guest.id, acks);
    this.imageTransfers.add(guest.id);
    if (download) this.importDownloads.set(guest, download);
    try {
      let bytes, mime;
      try {
        ({ bytes, mime } = type === 'image' ? await thread.readImage(id)
          : type === 'activity' ? await thread.readActivity(id)
          : grant ? await thread.readPreview(grant.ref, allowed)
          : await thread.readFile(id, { representation: representation ?? 'preview' }));
      } catch (error) {
        throw transferFailure(grant && error?.code === 'preview_too_large' ? 'preview-too-large' : 'unreadable');
      }
      const total = Math.max(1, Math.ceil(bytes.length / IMAGE_CHUNK_BYTES));
      for (let index = 0; index < total; index++) {
        if (acks && !await this.waitForTransferAck(acks, index, allowed)) throw transferFailure('slow-connection');
        // With acknowledgements the window bounds the backlog, so a slow host link may take longer.
        const deadline = Date.now() + (acks ? this.transferAckTimeoutMs : 3000);
        while (allowed() && connection.bufferedAmount > 128 * 1024) {
          if (Date.now() > deadline) throw transferFailure('slow-connection');
          await delay(10);
        }
        if (!allowed()) return;
        const chunk = bytes.subarray(index * IMAGE_CHUNK_BYTES, (index + 1) * IMAGE_CHUNK_BYTES);
        // Originals for the recipient's Co² go through the relay sealed with the
        // guest's import key; ordinary previews are sealed per session in deliver().
        const data = importKey ? Buffer.from(e2ee.importSeal(importKey, ['asset', type, id, index, total], chunk)).toString('base64')
          : chunk.toString('base64');
        if (!this.deliver({ type: `${type}-chunk`, ...identity, mime, index, total, data, ...(importKey ? { sealed: true } : {}) }, guest.id, importRequestId)) return;
        if (acks) acks.sent = index + 1;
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
    } catch (error) {
      if (allowed()) this.deliver({ type: `${type}-unavailable`, ...identity,
        ...(error?.transferReason ? { reason: error.transferReason } : {}) }, guest.id, importRequestId);
    } finally {
      if (policy && policy !== this.getExportPolicy() && this.guests.get(guest.id) === guest && guest.status === 'admitted')
        this.deliver({ type: `${type}-unavailable`, ...identity }, guest.id);
      if (acks && this.transferAcks.get(guest.id) === acks) this.transferAcks.delete(guest.id);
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
    return ownerUploadToggle(this.rpc) ? this.desktopUploadsAllowed && this.canConfigureDesktopUploads && allowed === true : allowed !== false;
  }
  get canConfigureDesktopUploads() {
    return Boolean(this.uploads && this.relayCapabilities?.includes('guest-upload') && ownerUploadToggle(this.rpc)
      && typeof this.rpc.setLocalUploadPermission === 'function' && this.rpc.canConfigureLocalUploads?.() === true);
  }
  refreshPreviewGrants(snapshot) {
    // Work from the same bounded suffix that guests see. Losing a reference
    // invalidates in-flight reads, even if an identical reference returns.
    const grants = new Map(), ids = new Map();
    for (const item of snapshot.items.slice(-500)) {
      if (item.role !== 'assistant') continue;
      for (const file of item.files ?? []) {
        if (file.preview !== 'visual' && !(file.preview === 'source' && this.sourceEnabled)) continue;
        const id = this.previewIds.get(file.id) ?? randomBytes(32).toString('hex');
        ids.set(file.id, id);
        grants.set(id, this.previewGrants.get(id) ?? { ref: file.id });
      }
    }
    this.previewGrants = grants;
    this.previewIds = ids;
    for (const transfer of this.transferAcks.values()) transfer.wake?.();
  }
  guestSnapshot(payload, guestId) {
    const items = payload.items.map(item => {
      if (!item.files?.some(file => file.preview)) return item;
      const { files, ...out } = item;
      const regular = files.filter(file => !file.preview);
      if (regular.length) out.files = regular;
      out.previews = files.filter(file => file.preview).map(({ id, ...file }) => ({
        ...file, ...(this.previewIds.has(id) && { id: this.previewIds.get(id) }),
      }));
      return out;
    });
    const exportPolicy = this.getExportPolicy();
    // The browser echoes this token on uncached image reads. With ack and HTML
    // export metadata, a 22-character token keeps the sealed request at 254 of
    // the resource lane's 256 characters, including the authentication tag.
    const exportVersion = randomBytes(16).toString('base64url');
    return { ...payload, items, exportVersion, exportPolicy,
      ...(this.thread?.session?.exportPages && (payload.historyTruncated || payload.items.length > 500)
        && this.relayCapabilities?.includes('ack-lane') ? { historyAvailable: true } : {}),
      approvalPending: this.approvalPending, ...(guestId && exportPolicy.formats.includes('agent') ? { importVersion: 2 } : {}),
      ...(payload.desktopBridge ? { desktopUploads: this.uploadsEnabled } : {}),
      // `transfer-ack` is end to end between host and guest, so it does not depend on the relay;
      // `ack-lane` tells guests the relay gives acknowledgements their own budget.
      capabilities: [...(payload.capabilities ?? []).filter(capability => this.relayCapabilities?.includes(capability)), 'transfer-ack',
        ...(this.thread?.session?.supports?.('read.notices') ? ['notice-pages'] : []),
        ...(this.relayCapabilities?.includes('ack-lane') ? ['ack-lane'] : []),
        ...(this.relayCapabilities?.includes('resource-lane') ? ['resource-lane'] : [])] };
  }
  sendSealed(payload, guestId) {
    // Each admitted connection has its own session, so broadcasts are sealed per guest.
    const targets = guestId ? [this.guests.get(guestId)] : [...this.guests.values()];
    const snapshotAuthors = payload.type === 'snapshot'
      ? new Map(payload.items.filter(item => item.role === 'user' && item.author?.kind === 'guest').map(item => [item.id, item.author.id]))
      : null;
    let sent = false, agentBase, agentView, messageVersions;
    for (const guest of targets) {
      if (guest?.status !== 'admitted' || !guest.session || guest.session.broken) continue;
      let envelope, view = payload;
      if (snapshotAuthors && guest.agent) {
        agentBase ??= { ...payload, items: payload.items.map(({ previews, ...item }) => item) };
        // Old Agents keep receiving the original suffix until they opt in.
        view = guest.pages && this.thread?.agentSnapshot ? (agentView ??= this.thread.agentSnapshot(agentBase)) : agentBase;
        if (this.thread?.agentSnapshot) view = { ...view, capabilities: [...view.capabilities, guest.pages ? 'message-pages' : 'offer-message-pages'] };
      }
      const visible = snapshotAuthors && view.items.filter(item => item.role !== 'activity' || view.capabilities.includes('activity-details'));
      if (snapshotAuthors && view.notices) {
        view = { ...view, notices: visibleNotices(view.notices, guest.agent ? view.items : visible.slice(-500), guest.agent) };
      }
      try { envelope = guest.session.seal(view); } catch { continue; }
      if (!send(this.ws, { type: 'deliver', guestId: guest.id, payload: envelope })) continue;
      sent = true;
      if (!snapshotAuthors) continue;
      guest.lastExportView = { ...view, items: visible.slice(-500),
        historyTruncated: !!(payload.historyTruncated || payload.historyDetailsOmitted || visible.length > 500) };
      guest.recentExportViews = [guest.lastExportView, ...(guest.recentExportViews ?? []).slice(0, 2)];
      // Keep each receipt behind the snapshot that made its formal message
      // visible on this connection. A later snapshot can revoke that binding.
      this.receiptState(guest).visibleAuthors = snapshotAuthors;
      if (guest.pages) {
        messageVersions ??= new Map(view.items.filter(dialogue).map(i => [i.id, i.textVersion ?? messageVersion(i)]));
        this.receiptState(guest).messages = messageVersions;
      }
      for (const p of this.proposals.values()) {
        if (p.memberId === memberIdFor(guest)) this.proposalStatus(p, [guest], { refresh: true });
      }
    }
    return sent;
  }
  deliver(payload, guestId, importRequestId) {
    if (!payload) return;
    if (this.expired()) { this.close({ reason: 'expired' }); return false; }
    if (payload.type === 'snapshot') payload = this.guestSnapshot(payload, guestId);
    // Import replies go to the relay's HTTP handoff and are sealed by their callers.
    const sent = importRequestId ? send(this.ws, { type: 'deliver', guestId, importRequestId, payload }) : this.sendSealed(payload, guestId);
    if (payload.type === 'snapshot') {
      for (const target of guestId ? [guestId] : [...this.guests.keys()]) {
        this.deliver({ type: 'message-policy', requireApproval: this.requiresMessageApproval(this.guests.get(target)) }, target);
      }
    }
    if (payload.type === 'snapshot' && this.uploads && this.relayCapabilities?.includes('guest-upload')) this.deliver({ type: 'upload-policy', enabled: this.uploadsEnabled,
      maxFileBytes: MAX_UPLOAD_BYTES, maxAttachments: MAX_ATTACHMENTS, chunkBytes: UPLOAD_CHUNK_BYTES }, guestId);
    if (payload.type === 'snapshot') this.diagnostic('relay-send', { ...this.snapshotMetadata(payload), sent,
      target: guestId ? 'single' : 'all', admittedGuests: [...this.guests.values()].filter(g => g.status === 'admitted').length });
    return sent;
  }
  admittedConnections(memberId) {
    return [...this.guests.values()].filter(g => g.status === 'admitted' && memberIdFor(g) === memberId);
  }
  receiptState(guest) {
    let state = this.guestReceipts.get(guest);
    if (!state) {
      state = { visibleAuthors: new Map(), sentConfirmations: new Map() };
      this.guestReceipts.set(guest, state);
    }
    return state;
  }
  proposalStatus(p, targets = this.admittedConnections(p.memberId), { refresh = false } = {}) {
    const sentToHost = p.status === 'queued' || p.status === 'accepted';
    if (refresh && !sentToHost) return;
    const payload = { type: 'proposal-status', requestId: p.requestId, status: p.status, authorName: p.author.name, authorId: p.author.id };
    if (p.message) payload.message = p.message;
    if (p.status === 'pending' || p.status === 'processing') {
      payload.confirmedItemId = null;
      payload.text = [p.text, ...p.attachments.map(a => '📎 ' + a.name)].filter(Boolean).join('\n');
    }
    const itemId = sentToHost ? this.thread?.confirmedItemId?.(p.executionId, p.author.id) : null;
    const current = itemId != null && this.latestSnapshot?.items.some(item => item.id === itemId
      && item.role === 'user' && item.author?.kind === 'guest' && item.author.id === p.author.id);
    for (const guest of targets) {
      if (this.guests.get(guest.id) !== guest || guest.status !== 'admitted' || memberIdFor(guest) !== p.memberId) continue;
      if (!sentToHost) { this.deliver(payload, guest.id); continue; }
      const state = this.receiptState(guest);
      // A bounded window may evict a message already confirmed on this
      // connection. Keep the receipt while the underlying binding is valid.
      const previouslyConfirmed = itemId != null && (current || this.latestSnapshot?.historyTruncated === true)
        && state.sentConfirmations.get(p.id) === itemId;
      const confirmedItemId = previouslyConfirmed || (current && state.visibleAuthors.get(itemId) === p.author.id) ? itemId : null;
      if (refresh && (!state.sentConfirmations.has(p.id) || state.sentConfirmations.get(p.id) === confirmedItemId)) continue;
      if (this.deliver({ ...payload, confirmedItemId }, guest.id)) state.sentConfirmations.set(p.id, confirmedItemId);
    }
  }
  checkpointMembers() {
    if (this.intranetOnly && this.recovery) this.recoveryAuthorization(() =>
      this.recovery.checkpointMembers(this.roomId, this.admissionScope, this.permissions.grants(this.admissionScope)));
  }
  admit(id, allow, { resumed = false, automatic = false } = {}) {
    if (this.expired()) { this.close({ reason: 'expired' }); throw new Error('邀请已到期'); }
    const g = this.guests.get(id); if (!g || g.status !== 'pending' || this.state !== 'online') throw new Error('加入请求已失效');
    // Link-only admission is transient. It must never create a recovery
    // grant, extend the saved ACL or admit pending peers sharing the token.
    if (g.resumeHash && !resumed && !automatic) {
      if (allow) this.reviewRequired.delete(g.resumeHash);
      else this.requireReview(g.resumeHash);
      this.recoveryAuthorization(() => {
        if (allow) {
          const grant = this.permissions?.allow(this.admissionScope, g.resumeHash, g, this.expiresAt);
          if (grant && g.agent && !this.intranetOnly) this.publicAgentGrants.add(grant);
        } else { this.recovery?.revokeVisitor(this.threadId, g.resumeHash); this.permissions?.forget(this.admissionScope, g.resumeHash); }
      });
    }
    if (allow && g.resumeHash && !automatic) this.checkpointMembers();
    if (this.closed || this.state !== 'online' || this.guests.get(id) !== g) throw new Error('加入请求已失效');
    const grant = allow && g.resumeHash && this.permissions?.get(this.admissionScope, g.resumeHash);
    const connections = !automatic && g.resumeHash ? [...this.guests.values()].filter(other =>
      other.status === 'pending' && other.resumeHash === g.resumeHash) : [g];
    for (const connection of connections) {
      connection.status = allow ? 'admitted' : 'denied';
      connection.participantId = g.participantId;
      connection.name = g.name;
      send(this.ws, { type: allow ? 'admit' : 'deny', guestId: connection.id });
      if (!allow) { this.guests.delete(connection.id); continue; }
      if (automatic) {
        connection.automatic = true;
        if (!connection.agent) this.deliver({ type: 'visitor-label', name: connection.name }, connection.id);
      }
      if (grant) this.deliver({ type: 'visitor-recovery', scopeId: this.admissionScope, expiresAt: grant.expiresAt, name: g.name, resumed }, connection.id);
      this.deliver(this.thread.snapshot, connection.id);
      for (const p of this.proposals.values()) {
        if (p.memberId === memberIdFor(connection)) this.proposalStatus(p, [connection]);
      }
    }
    this.emit('change');
  }
  requireReview(hash) {
    // The recovery broker already checkpoints removals. Standalone relays
    // use an in-memory list and require review for everyone at capacity.
    if (!this.recovery?.requiresVisitorReview && this.reviewRequired.size < 256) this.reviewRequired.add(hash);
  }
  publishAdmission(role) {
    if (this.apiVisits) return;
    const agent = role === 'agent';
    const enabled = (agent ? this.autoAdmitAgents() : this.autoAdmitVisitors()) === true;
    if (!agent && this.state === 'online' && this.relayCapabilities?.includes('visitor-admission')) {
      send(this.ws, { type: 'visitor-admission', enabled });
    }
    if (!enabled) for (const guest of this.guests.values()) {
      if (guest.automatic && Boolean(guest.agent) === agent) this.removeGuest(guest.id, true, { forget: false });
    }
  }
  requiresMessageApproval(guest) {
    const policy = this.getMessageApproval();
    return guest?.agent === true ? (policy?.agent ?? true) : (policy?.visitor ?? this.requireApproval);
  }
  publishMessageApproval() {
    // Pending proposals keep their explicit decisions.
    for (const guest of this.guests.values()) {
      this.deliver({ type: 'message-policy', requireApproval: this.requiresMessageApproval(guest) }, guest.id);
    }
  }
  setRequireApproval(requireApproval) {
    if (typeof requireApproval !== 'boolean') throw new Error('消息审批设置必须为布尔值');
    if (this.closed || this.state !== 'online') throw new Error('共享当前不可用');
    if (this.getMessageApproval()) throw new Error('请在「消息与审批」中调整全局设置。');
    this.requireApproval = requireApproval;
    this.publishMessageApproval();
    this.emit('change');
  }
  // The host capability is shared. The room still checks its own switch at
  // upload, approval and dispatch, including when the other room allows files.
  updateUploadPermission(enabled) {
    const otherAllows = this.threadRooms && [...this.threadRooms].some(other => other !== this
      && !other.closed && other.desktopUploadsAllowed && other.canConfigureDesktopUploads);
    this.rpc?.setLocalUploadPermission?.(enabled || Boolean(otherAllows));
  }
  setSourceAccess(enabled) {
    if (typeof enabled !== 'boolean') throw new Error('源码访问设置必须为布尔值');
    if (this.closed || this.expired() || enabled && (this.state !== 'online' || !this.canConfigureSource)) throw new Error('当前共享不支持查看源码');
    this.sourceEnabled = enabled;
    this.refreshPreviewGrants(this.latestSnapshot);
    this.deliver(this.thread.snapshot);
    this.emit('change');
  }
  setDesktopUploads(enabled) {
    if (typeof enabled !== 'boolean') throw new Error('附件上传设置必须为布尔值');
    if (this.closed || this.state !== 'online' || this.expired() || !this.canConfigureDesktopUploads) throw new Error('当前共享不支持更改附件上传设置');
    this.updateUploadPermission(enabled);
    this.desktopUploadsAllowed = enabled;
    if (!enabled) this.discardUnsentDesktopUploads();
    this.lastDesktopUploads = enabled;
    this.deliver(this.thread.snapshot);
    this.emit('change');
  }
  discardUnsentDesktopUploads() {
    for (const p of this.proposals.values()) {
      if (!p.attachments?.length || !['pending', 'processing'].includes(p.status)) continue;
      // Already handed to the Desktop: it refuses the files itself. If it does,
      // that refusal is this switch, not a failed submission.
      if (p.attachments.some(a => a.retained)) { uploadsRevokedInFlight.add(p); continue; }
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
    let failure;
    try {
      // Authorized by the local message policy or an explicit owner decision.
      // Never forward guest RPC/options or answer native tool approvals.
      const result = await this.thread.submitApproved(p.text, p.executionId, { author: p.author, authorRole: p.agent ? 'agent' : 'guest', attachments: p.attachments,
        canDispatch: () => p.status === 'processing' && canDispatch() });
      p.status = result?.kind === 'queued' ? 'queued' : 'accepted'; p.turnId = result?.turnId;
    } catch (error) {
      failure = diagnosticCode(error?.code);
      const notSubmitted = ['notSubmitted', 'rejected'].includes(error?.outcome) || NOT_SUBMITTED_CODES.has(error?.code);
      if (p.status === 'rejected') {
        // The owner turned attachments off during dispatch; keep that reason.
      } else if (notSubmitted && uploadsRevokedInFlight.has(p)) {
        p.status = 'rejected'; p.message = '附件上传已关闭，这条消息尚未提交。';
      } else if (error?.code === 'DESKTOP_STALE_USER_MESSAGE') {
        p.status = 'failed';
        p.message = `这条消息尚未发送。请分享者在 ${this.hostName()} 中重新加载这条会话，待重复的临时消息清除后再发送。`;
      } else if (notSubmitted) {
        // Not written to the host Agent. "rejected" stays reserved for the owner's 不采纳.
        p.status = 'failed';
        p.message = SUBMISSION_FAILURES.get(error.code) ?? SUBMISSION_FAILED;
      } else p.status = 'unknown';
    }
    this.uploads?.release(p.attachments);
    p.text = '';
    this.diagnostic('submission', { status: p.status, ...(failure ? { code: failure } : {}) });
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
      this.apiVisits?.forget(hash);
      this.requireReview(hash);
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
  invitation() {
    return this.inviteOrigin + '/#room=' + this.roomId + '&invite=' + this.inviteToken
      + (this.admissionScope ? '&scope=' + this.admissionScope : '') + '&k=' + this.e2eeKey;
  }
  view() {
    const members = new Map();
    for (const guest of this.guests.values()) {
      const key = guest.status === 'pending' ? guest.resumeHash ?? guest.id : memberIdFor(guest);
      if (!members.has(key)) members.set(key, guest);
    }
    return { roomId: this.roomId, threadId: this.threadId, ...this.sourceView(), ownerName: this.ownerName, requireApproval: this.requiresMessageApproval(), title: this.thread?.snapshot?.title ?? '共享会话', state: this.state, endReason: this.endReason, startedAt: this.startedAt, expiresAt: this.expiresAt, renewalSupported: this.renewalSupported,
      ...(this.canConfigureSource && { canConfigureSource: true, sourceEnabled: this.sourceEnabled }),
      ...(this.thread?.snapshot?.historyTruncated === true ? { historyTruncated: true } : {}),
      ...(ownerUploadToggle(this.rpc) && typeof this.rpc.setLocalUploadPermission === 'function'
        ? { canConfigureDesktopUploads: this.canConfigureDesktopUploads, desktopUploads: this.uploadsEnabled } : {}),
      ...(this.intranetOnly ? { intranetOnly: true, inviteLifetime: this.inviteLifetime, inviteExpiresAt: this.inviteExpiresAt } : {}),
      ...(this.apiVisits ? { apiShare: true, inviteUrl: null } : { inviteUrl: this.invitation() }),
      guests: [...members.values()].map(({ id, name, status, agent, device, automatic }) =>
        ({ id, name, status, ...(agent && { agent }), ...(device && { device }), ...(automatic && { automatic }) })),
      proposals: [...this.proposals.values()].filter(p => ['pending', 'processing'].includes(p.status)).concat([...this.proposals.values()].filter(p => !['pending', 'processing'].includes(p.status)).slice(-20)).map(({executionId, attachments, ...p}) => ({...p, attachments: attachments?.map(a => ({ name: a.name, size: a.size })), text: ['pending','processing'].includes(p.status) ? p.text : ''})), approvalPending: Boolean(this.approvalPending), lastError: this.lastError ?? null };
  }
  close({ preserveAdmissions = false, reason } = {}) {
    if (this.closed) return; this.closed = true; this.state = 'revoked';
    this.endReason = reason;
    if (!preserveAdmissions) this.permissions?.revoke(this.admissionScope);
    else this.deliver({ type: 'share-paused' });
    this.sourceEnabled = false;
    this.previewIds.clear(); this.previewGrants.clear();
    for (const transfer of this.transferAcks.values()) transfer.wake?.();
    clearTimeout(this.expiry); clearTimeout(this.reconnect); clearTimeout(this.snapshotTimer);
    clearTimeout(this.renewalTimer); clearTimeout(this.renewalAckTimer); this.pendingRenewal = null;
    clearInterval(this.heartbeatWatch);
    clearInterval(this.uploadPruner); this.uploads?.close();
    for (const p of this.proposals.values()) {
      if (p.status === 'pending') p.status = 'rejected';
      else if (p.status === 'processing') p.status = 'unknown';
      p.text = '';
      p.preview = '';
    }
    this.approvalPending = false;
    send(this.ws, { type: 'revoke', ...(this.recovery && ['expired', 'interrupted', 'paused'].includes(reason) ? { reason } : {}) });
    this.ws?.close();
    if (this.onRpcEvent) this.rpc?.off('notification', this.onRpcEvent);
    this.detachThread?.();
    this.detachThread = null;
    this.threadRooms?.delete(this);
    if (this.threadRooms?.size) {
      if (!this.thread.session.closed) this.updateUploadPermission(false);
    } else {
      this.thread?.close();
      this.rpc?.close();
    }
    this.threadRooms = null;
    for (const guest of this.guests.values()) { this.rememberDeparture(guest); guest.session?.close(); }
    this.guests.clear(); this.clearHandshakes(); this.emit('change');
  }
}

export async function startOwner({ socketPath, relayUrl, ensureRelay, registrationSecret, ownerDir, runtimeDir, port = 0, rpcFactory = RpcClient.connect,
  resolveVisitorHostname = createVisitorResolver(), getLocalRegistrationUrl,
  listThreads, selectThread, forkSource, shareApi, getThreadSources = () => [{ id: 'codex', name: 'Codex' }], attached = false, history, recovery, lanRecovery = recovery, lanConnection, authorHistory = createMessageAuthorHistory(), managerSettings = createManagerSettings(), permissions = new GuestPermissions(), connection = { state: 'not-started' }, checkConnection, rebuildRelay,
  reconnectDesktop, getDesktopConnection = () => null, getNetwork = () => ({ intranetOnly: false, lanAddress: null, interfaces: [], configurable: false }), setNetwork, getInviteOrigin, collectDiagnostics, onDiagnostic, onState = () => {} }) {
  const ownerToken = secret(); const connections = new Set(); const rooms = new Map();
  // Both transports share the thread lock and share limit. Only operations
  // affecting the same transport invalidate an in-flight share.
  const pendingThreads = new Map(), exportingThreads = new Set();
  const rebuilding = new Set();
  if (!attached && !selectThread && socketPath && !forkSource) forkSource = isolatedCodexForkSource(() => rpcFactory(socketPath));
  // An unsafe branch file must never be treated as an empty association
  // table. Direct sharing and stopping old invitations remain available.
  const forks = forkSource && await openForkShares(runtimeDir, forkSource).catch(() => null);
  const apiForks = forkSource && await openForkShares(runtimeDir, forkSource, { api: true }).catch(() => null);
  const networks = {
    public: { connection, recovery, generation: 0, busy: false },
    lan: { connection: lanConnection ?? connection, recovery: lanRecovery, generation: 0, busy: false },
  };
  const endpoint = intranetOnly => intranetOnly ? networks.lan : networks.public;
  const brokers = [...new Set([recovery, lanRecovery].filter(Boolean))];
  let reconnecting = false;
  const busy = lan => reconnecting || endpoint(lan).busy || [...pendingThreads.values()].some(pending => pending.lan === lan);
  const liveRoom = (threadId, lan) => [...rooms.values()].find(room =>
    !room.closed && room.threadId === threadId && Boolean(room.intranetOnly) === lan);
  const resolveScope = (input, network = getNetwork()) => {
    if (input !== undefined && typeof input !== 'boolean') throw new Error('无效的访问范围');
    if (!network.perShare && input !== undefined && input !== network.intranetOnly) throw new Error('当前启动参数管理分享地址，无法在此切换');
    return input ?? network.intranetOnly;
  };
  const forRooms = (lan, action) => {
    for (const room of rooms.values()) if (lan === undefined || Boolean(room.intranetOnly) === lan) action(room);
  };
  const invalidate = lan => {
    if (lan !== true) networks.public.generation++;
    if (lan !== false) networks.lan.generation++;
  };
  let closed = false;
  let baseUrl;
  const getMessageApproval = () => managerSettings.get().messageApproval;
  const getExportPolicy = () => managerSettings.get().exportPolicy ?? DEFAULT_EXPORT_POLICY;
  const autoAdmitVisitors = () => managerSettings.get().autoAdmitVisitors === true;
  const autoAdmitAgents = () => managerSettings.get().autoAdmitAgents === true;
  const types = { '/': ['index.html', 'text/html; charset=utf-8'], '/owner.js': ['owner.js', 'text/javascript; charset=utf-8'], '/owner.css': ['owner.css', 'text/css; charset=utf-8'],
    '/i18n.js': ['i18n.js', 'text/javascript; charset=utf-8'], '/locales.json': ['locales.json', 'application/json; charset=utf-8'],
    '/app-icon.png': ['app-icon.png', 'image/png'] };
  const publicRoot = path.join(path.dirname(ownerDir ?? '.'), 'public');
  let assets;
  async function managerResource(url) {
    if (Object.hasOwn(types, url)) return [path.join(ownerDir, types[url][0]), types[url][1]];
    if (url === '/export.css') return [path.join(publicRoot, 'export.css'), 'text/css'];
    if (url === '/markdown.js') return [path.join(publicRoot, 'markdown.js'), 'text/javascript'];
    if (url === '/vendor/markdown-it.min.js') return [createRequire(import.meta.url).resolve('markdown-it/browser'), 'text/javascript'];
    if (!url.startsWith('/vendor/') && url !== '/rich-render.html') return;
    assets ??= loadWebAssets(publicRoot).catch(() => ({}));
    return (await assets)[url];
  }
  const localHost = req => req.headers.host === `127.0.0.1:${server.address().port}` || req.headers.host === `localhost:${server.address().port}`;
  const server = http.createServer(async (req, res) => {
    if (!localHost(req)) { res.writeHead(403).end(); return; }
    const resource = await managerResource(req.url);
    if (req.method !== 'GET' || !resource) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': resource[1], 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': req.url === '/vendor/rich-render.js' ? 'cross-origin' : 'same-origin',
      'content-security-policy': req.url === '/rich-render.html'
        ? "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; base-uri 'none'; frame-ancestors 'self'"
        : `default-src 'self'; img-src 'self' data: blob:; script-src 'self'; style-src 'self'; connect-src 'self' ws://127.0.0.1:${server.address().port} ws://localhost:${server.address().port}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` });
    try {
      let bytes;
      try { bytes = await fs.readFile(resource[0]); }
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
        if (network.guestOrigin !== room.inviteOrigin || networks.lan.connection.state !== 'local' || room.state !== 'online' || room.expired()
          || room.inviteOrigin !== getInviteOrigin?.(true) || !network.interfaces?.some(item => item.address === network.lanAddress)) {
          view.inviteUrl = null;
        }
      }
      return view;
    };
    const current = { type: 'state', attached, threadSources: getThreadSources(), appInfo, network,
      ...(shareApi && { shareApi: shareApi.view(), apiForks: apiForks?.list() ?? [] }),
      ...(forkSource && { forks: forks?.list() ?? [], forkStoreFailed: !forks }),
      connection: endpoint(network.intranetOnly).connection,
      connections: { public: networks.public.connection, lan: networks.lan.connection },
      desktop: getDesktopConnection(), networkBusy: busy(false) || busy(true),
      networkBusyByScope: { public: busy(false), lan: busy(true) }, settings: managerSettings.get(), history: history?.list() ?? [], historyFailed: history?.failed ?? false, authorHistoryFailed: authorHistory.failed,
      recoveryRequests: brokers.flatMap(broker => broker.list().map(request => ({
        ...request, intranetOnly: broker === lanRecovery && (broker !== recovery || network.intranetOnly),
      }))),
      waitingLanRooms: lanRecovery?.waitingLanRooms?.() ?? [],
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
    onState({ rooms: new Set(active.map(room => room.threadId ?? room.roomId)).size, attention: current.attention,
      pending: active.reduce((n, r) => n + r.guests.filter(g => g.status === 'pending').length + r.proposals.filter(p => p.status === 'pending').length, 0)
        + current.recoveryRequests.filter(r => ['pending', 'failed'].includes(r.status)).length });
  };
  for (const broker of brokers) broker.on('change', broadcast);
  function checkCapacity() {
    const { shareLimit } = managerSettings.get();
    const count = new Set([...pendingThreads.keys(), ...[...rooms.values()].filter(r => !r.closed).map(r => r.threadId)]).size;
    if (shareLimit !== null && count >= shareLimit) throw Object.assign(new Error('已达到同时共享上限（{limit} 条）'),
      { code: 'SHARE_LIMIT_REACHED', values: { limit: shareLimit } });
  }
  // A restart takes the thread and policy exclusively from the verified local checkpoint.
  const createShare = async (options, canContinue, restart, verifyFork, api) => {
    const { threadId } = options;
    // Only the authenticated HTTPS handler supplies this private context.
    const apiSource = api?.source;
    const intranetOnly = resolveScope(restart ? true : options.intranetOnly);
    const transport = endpoint(intranetOnly), recovery = apiSource ? null : transport.recovery;
    if (!apiSource && apiForks?.owns(threadId)) throw new Error('接口专属分支只能通过原会话 ID 申请邀请。');
    const inviteLifetime = validateInviteLifetime(intranetOnly, options.inviteLifetime);
    if (reconnecting || transport.busy) throw new Error('正在检查或重建连接，请等待完成');
    if (options.requireApproval !== undefined && typeof options.requireApproval !== 'boolean') throw new Error('消息审批设置必须为布尔值');
    if (!displayName(options.ownerName ?? '分享者')) throw new Error('请填写 1–40 个字符的显示名称');
    if (typeof threadId !== 'string') throw new Error('请选择尚未共享的会话');
    const generation = transport.generation;
    const current = () => !closed && generation === transport.generation && canContinue();
    // A second manager can request the other entrance during the first open.
    // Wait for its provider session to settle before deciding whether to reuse it.
    const pending = pendingThreads.get(threadId);
    if (pending && pending.lan !== intranetOnly) {
      await pending.done;
      if (!current() || reconnecting || transport.busy) throw new Error('本次共享已取消，请重新操作');
    }
    if (rebuilding.has(threadId)) throw new Error('正在重建共享分支，请稍后重试。');
    if (!verifyFork && forks?.list().some(entry => entry.pending?.threadId === threadId)) throw new Error('分支创建结果待核对。');
    if (exportingThreads.has(threadId) || pendingThreads.has(threadId) || liveRoom(threadId, intranetOnly)) throw new Error('会话仍在共享，请复制当前邀请');
    const sibling = liveRoom(threadId, !intranetOnly);
    if (verifyFork && sibling) throw new Error('分支创建结果待核对。');
    if (!sibling) checkCapacity();
    const { promise: done, resolve: finish } = Promise.withResolvers();
    pendingThreads.set(threadId, { lan: intranetOnly, done });
    const shareOperation = restart || options.inheritAdmissions === true ? 'reshare' : 'share';
    const shareDiagnostic = phase => {
      try { onDiagnostic?.({ event: 'share-lifecycle', operation: shareOperation, phase }); } catch {}
    };
    shareDiagnostic('starting');
    let room, providerSession;
    broadcast();
    try {
      let selection;
      // Sharing stays in the manager. An explicit new share may load a missing
      // native session, but does not ask a healthy Desktop to change pages.
      if (!sibling && selectThread) {
        // A new ID may reach the native catalog or the child plugin a little
        // later. Retry only discovery/open, never the native mutation.
        for (let attempt = 0; ; attempt++) {
          try {
            selection = await selectThread(threadId, { activate: false,
              ...(options.type === 'share-fork' && { forkTarget: true }),
              ...(api && { checkApiProject: api.checkProject }),
              loadIfNeeded: !restart && options.inheritAdmissions !== true, canContinue: current });
            if (selection?.openHostSession && current()) providerSession = await selection.openHostSession();
            break;
          } catch (error) {
            if (!verifyFork || !current() || attempt >= 12 || !['session_not_loaded', 'session_not_found',
              'CLAUDE_CODE_DISCONNECTED', 'CLAUDE_CODE_UNSUPPORTED', 'DESKTOP_APP_SCOPE', 'DESKTOP_APP_READ_THREAD_UNAVAILABLE'].includes(error.code)) throw error;
            await delay(250);
          }
        }
      } else if (!sibling && listThreads && !(await threadPage()).threads.some(t => t.id === threadId)) throw new Error('请选择列表中的会话');
      if (!current()) throw new Error('本次共享已取消，请重新操作');
      // Provider-backed selection is lazy for the picker. A share must finish
      // the provider's own selection before acquiring public resources.
      if (verifyFork) {
        if (!providerSession && !attached && !selectThread) {
          providerSession = await openCodexRpcSession({ threadId, runtimeDir, openRpc: () => rpcFactory(socketPath) });
        }
        await verifyFork(providerSession);
        broadcast();
      }
      if (providerSession) selection = { openHostSession: () => providerSession };
      if (!current()) throw new Error('本次共享已取消，请重新操作');
      if (providerSession?.closed) throw new Error('共享会话已断开，请重新选择');
      const activeRelay = ensureRelay ? await ensureRelay(intranetOnly, options.lanAddress) : relayUrl;
      if (!current()) throw new Error('本次共享已取消，请重新操作');
      if (providerSession?.closed) throw new Error('共享会话已断开，请重新选择');
      room = new SharedRoom({ socketPath, threadId, apiSource, permissions: apiSource ? null : permissions, recovery, authorHistory, runtimeDir, restart, getExportPolicy,
        inheritAdmissions: options.inheritAdmissions === true, ownerName: sibling?.ownerName ?? options.ownerName, requireApproval: options.requireApproval, getMessageApproval, autoAdmitVisitors, autoAdmitAgents, desktopUploads: options.desktopUploads,
        relayUrl: activeRelay, inviteOrigin: getInviteOrigin?.(intranetOnly), localRegistrationUrl: getLocalRegistrationUrl?.(intranetOnly),
        intranetOnly, inviteLifetime, resolveVisitorHostname,
        registrationSecret, rpcFactory, onDiagnostic, canRenew: () => !closed && ['online', 'local'].includes(transport.connection.state) });
      let historyKey;
      const remember = (explicit = false) => {
        if (!room.historyStarted) return;
        const title = (room.thread?.snapshot?.title ?? '共享会话').slice(0, 300);
        try {
          recovery?.updateRoom(room.roomId, { state: room.state, endReason: room.endReason,
            expiresAt: room.expiresAt, title, requireApproval: room.requiresMessageApproval(), desktopUploads: room.desktopUploadsAllowed });
        } catch (error) {
          if (!recovery?.persistenceError) throw error;
          room.lastError = '恢复记录无法安全保存，共享已暂停。请检查运行目录权限。';
          room.close({ reason: 'interrupted' }); return;
        }
        const key = JSON.stringify([title, room.requiresMessageApproval()]);
        if (key !== historyKey) {
          historyKey = key;
          history?.remember({ threadId: room.threadId, title, ownerName: room.ownerName,
            requireApproval: room.requiresMessageApproval(), lastSharedAt: room.startedAt, intranetOnly,
            localOnly: !intranetOnly && getNetwork().localOnly }, { explicit });
        }
      };
      room.on('change', () => {
        if (apiSource && room.closed) rooms.delete(room.roomId);
        else remember();
        broadcast();
      });
      rooms.set(room.roomId, room);
      try { await room.start(selection, sibling); } catch (error) {
        if (['DESKTOP_IPC_TIMEOUT', 'DESKTOP_NO_OWNER'].includes(error.code)) throw error;
        // Name the real cause: retrying cannot help until the relay is upgraded.
        if (error.code === 'RELAY_NO_E2EE') throw new Error(RELAY_E2EE_REQUIRED);
        if (error.code === 'RELAY_REGISTRATION_REJECTED') throw new Error(RELAY_REGISTRATION_REFUSED);
        throw new Error(intranetOnly ? '共享失败：请确认会话已有首轮记录，且内网入口可用' : '共享失败：请确认会话已有首轮记录，且公网中继可连接');
      }
      const authorized = current();
      if (!authorized || room.closed) throw new Error('本次共享已取消，请重新操作');
      if (apiSource) {
        shareDiagnostic('ready');
        return room;
      }
      if (restart) {
        permissions.restore(threadId, restart.admissionScope, authorized.members);
        recovery.markRestarted(room.roomId, room.expiresAt, room.inviteToken);
        room.historyStarted = true;
        const waiting = room.restartJoins;
        room.restartJoins = null;
        for (const queued of waiting.values()) for (const message of queued) room.receive(message);
        remember();
        shareDiagnostic('ready');
        return room;
      }
      room.historyStarted = true;
      recovery?.registerRoom({ roomId: room.roomId, inviteToken: room.inviteToken, admissionScope: room.admissionScope, threadId: room.threadId,
        title: (room.thread?.snapshot?.title ?? '共享会话').slice(0, 300), ownerName: room.ownerName,
        requireApproval: room.requiresMessageApproval(), desktopUploads: room.desktopUploadsAllowed, inviteLifetime: room.inviteLifetime, intranetOnly: room.intranetOnly,
        origin: room.inviteOrigin, state: room.state, expiresAt: room.expiresAt, inviteExpiresAt: room.inviteExpiresAt });
      room.checkpointMembers();
      remember(options.explicit === true); await history?.flush();
      if (!current() || room.closed) throw new Error('本次共享已取消，请重新操作');
      shareDiagnostic('ready');
      return room;
    } catch (error) {
      shareDiagnostic('failed');
      if (room) { room.close(); rooms.delete(room.roomId); }
      await providerSession?.close();
      throw error;
    } finally { pendingThreads.delete(threadId); finish(); broadcast(); }
  };
  const requireForks = () => {
    if (!forks) throw new Error(forkSource ? '无法安全读取或保存分支记录，请检查本机运行目录。' : '当前无法使用原生 Fork，请检查宿主和插件。');
    return forks;
  };
  function publicForkFailure(error) {
    // Preserve the structured cause without copying network errors, guest
    // addresses or provider details into the fork result.
    const message = error.reason === 'dns'
      ? '公网域名解析失败，邀请未生成。分支已保留，检查连接后可直接重试。'
      : '公网入口暂不可用，邀请未生成。分支已保留，检查连接后可直接重试。';
    return Object.assign(new Error(message), { code: error.code });
  }
  function shareFork(options, canContinue) {
    const { threadId: source, intranetOnly: lan, rebuildFrom, expectedBranch, resumeOperation } = options;
    const transport = endpoint(lan), generation = transport.generation;
    const current = () => !closed && generation === transport.generation && canContinue();
    if (apiForks?.owns(source)) throw new Error('接口专属分支只能通过原会话 ID 申请邀请。');
    return requireForks().run(source, async record => {
      if (!current() || reconnecting || transport.busy) throw new Error('本次共享已取消，请重新操作');
      const old = record?.threadId;
      if (expectedBranch !== undefined && expectedBranch !== old
        || resumeOperation !== undefined && (!record?.pending || record.pending.operationId !== resumeOperation)
        || rebuildFrom !== undefined && (!old || old !== rebuildFrom || record.pending)) throw new Error('分支状态已改变，请刷新后重试。');
      if (old && !resumeOperation && !rebuildFrom) {
        try { return await createShare({ ...options, threadId: old }, current); }
        catch (error) {
          if (!lan && PUBLIC_INVITE_ERRORS.has(error.code)) throw publicForkFailure(error);
          if (['session_not_loaded', 'session_not_found', 'CLAUDE_CODE_DISCONNECTED', 'DESKTOP_APP_SCOPE', 'DESKTOP_APP_READ_THREAD_UNAVAILABLE'].includes(error.code)) {
            throw new Error('请在宿主中重新打开已有分支后再分享，或手动重建分支。');
          }
          throw error;
        }
      }
      if (old && (liveRoom(old, true) || liveRoom(old, false) || pendingThreads.has(old)
        || lanRecovery?.waitingLanRooms?.().some(room => room.threadId === old))) throw new Error('请先停止旧分支的全部共享，再重建分支。');
      checkCapacity();
      if (old) rebuilding.add(old);
      const reservation = Symbol(), { promise: done, resolve: finish } = Promise.withResolvers();
      pendingThreads.set(reservation, { lan, done });
      broadcast();
      try {
        const candidate = await forks.resolve(source, current, { conflicts: id => apiForks?.owns(id) || apiForks?.get(id) });
        // Transfer the reservation to the verified target without a yield.
        pendingThreads.delete(reservation);
        if (!current()) throw new Error('本次共享已取消，请重新操作');
        try {
          return await createShare({ ...options, threadId: candidate.threadId }, current, undefined, candidate.verify);
        } catch (error) {
          if (error.code === 'SHARE_LIMIT_REACHED' || error.code === 'fork_store') throw error;
          if (forks.get(source)?.threadId === candidate.threadId) {
            if (!lan && PUBLIC_INVITE_ERRORS.has(error.code)) throw publicForkFailure(error);
            throw new Error('分支已创建，邀请未生成。请检查连接后重试，将复用当前分支。');
          }
          throw new Error('分支尚未通过验证。请在宿主中打开新会话后重试，不会重复创建。');
        }
      } finally {
        pendingThreads.delete(reservation); finish();
        if (old) rebuilding.delete(old);
        broadcast();
      }
    });
  }
  // Only the private HTTPS listener calls this entry. Neither manager JSON
  // nor a guest frame can opt a regular share into the API admission path.
  async function issueApiInvite({ input, key, address, current: authorized }) {
    if (!shareApi || !forks || !apiForks) throw apiFailure('FORK_UNCONFIRMED');
    const { source, handle, cwd } = await selectApiSession(input, key, forkSource);
    const transport = networks.lan, generation = transport.generation;
    const current = () => !closed && !reconnecting && !transport.busy && generation === transport.generation && authorized();
    const check = () => {
      if (!authorized()) throw apiFailure('INVALID_KEY');
      if (!current()) throw apiFailure('INVITE_UNAVAILABLE');
      if (forks.owns(source) || apiForks.owns(source)) throw apiFailure('SOURCE_REQUIRED');
    };
    const recheck = async () => {
      check();
      await checkedProject(handle, key, cwd);
      check();
    };
    return apiForks.run(source, async record => {
      await recheck();
      const conflict = id => forks.owns(id) || forks.get(id) || liveRoom(id, false);
      const checkTarget = async (threadId, wait) => {
        if (conflict(threadId)) throw apiFailure('FORK_UNCONFIRMED');
        for (let attempt = 0; ; attempt++) {
          check();
          try {
            const target = await forkSource(threadId, { byId: true });
            await checkedProject(target, key, cwd);
            check();
            return target;
          } catch (error) {
            if (!wait || attempt >= 12 || !current() || !['SESSION_UNAVAILABLE', 'project_unavailable'].includes(error.code)) throw error;
            await delay(250);
          }
        }
      };
      let threadId = record?.threadId;
      let room = threadId && liveRoom(threadId, true);
      if (!room) {
        checkCapacity();
        const reservation = Symbol(), { promise: done, resolve: finish } = Promise.withResolvers();
        pendingThreads.set(reservation, { lan: true, done });
        broadcast();
        try {
          const candidate = !threadId && await apiForks.resolve(source, current, { handle, beforeCreate: recheck, conflicts: conflict });
          threadId ??= candidate.threadId;
          const target = await checkTarget(threadId, Boolean(candidate));
          await recheck();
          const verify = async session => {
            if (!session || session.closed || !session.supports('deliver.text') || target.accepts && !target.accepts(session)) {
              throw apiFailure('SESSION_NOT_OPEN');
            }
            await checkedProject(target, key, cwd);
            check();
            if (candidate) await candidate.verify(session);
          };
          const checkProject = async (session, selected) => {
            if (!target.accepts?.(session)) throw apiFailure('SESSION_NOT_OPEN');
            await checkedProject(selected, key, cwd);
            check();
          };
          // Transfer capacity to the actual branch without yielding.
          pendingThreads.delete(reservation);
          room = await createShare({ threadId, type: 'share-fork', intranetOnly: true,
            lanAddress: address, inviteLifetime: 'permanent' }, current, undefined, verify, { source, checkProject });
        } finally { pendingThreads.delete(reservation); finish(); broadcast(); }
      }
      try {
        const target = await checkTarget(threadId, false);
        await recheck();
        if (room.apiSource !== source || room.closed || room.thread?.session?.closed
          || target.accepts && !target.accepts(room.thread.session)
          || new URL(room.inviteOrigin).hostname !== address
          || getInviteOrigin && getInviteOrigin(true) !== room.inviteOrigin) throw apiFailure('INVITE_UNAVAILABLE');
        // A saved ID can outlive its readable history. Do not issue an
        // empty share if a branch was removed or cleared between visits.
        const view = room.latestSnapshot ?? room.thread.snapshot;
        if (!view.historyTruncated && !view.items.some(item =>
          ['user', 'assistant'].includes(item.role) && (item.text?.trim() || item.images?.length || item.files?.length))) {
          throw apiFailure('SESSION_NOT_OPEN');
        }
        const ticket = room.apiVisits.issue({ keyId: key.id, cwd });
        return { inviteUrl: room.invitation() + '&visit=' + ticket };
      } catch (error) {
        if (room.apiVisits?.grants.size === 0 && !room.guests.size) room.close();
        throw error;
      }
    });
  }

  function syncApiAccess() {
    for (const room of rooms.values()) {
      if (!room.apiVisits) continue;
      if (!shareApi?.enabled) room.close();
      else room.apiVisits.revokeUnless(access => shareApi.allows(access));
    }
    broadcast();
  }

  async function acquireExport(threadId, canContinue) {
    if (typeof threadId !== 'string' || !threadId || threadId.length > 512 || pendingThreads.has(threadId)
        || exportingThreads.has(threadId)) throw new Error('Unavailable session');
    const room = [...rooms.values()].find(r => r.threadId === threadId && !r.closed);
    if (room?.thread?.session) return { session: room.thread.session, release() {} };
    exportingThreads.add(threadId);
    try {
      const selection = await selectThread?.(threadId, { activate: false, loadIfNeeded: true, canContinue });
      if (!canContinue()) throw new Error('Cancelled');
      const session = selection?.openHostSession ? await selection.openHostSession()
        : await openCodexRpcSession({ threadId, runtimeDir,
          openRpc: selection?.openScopedRpc ? () => selection.openScopedRpc() : () => rpcFactory(socketPath) });
      return { session, release() { exportingThreads.delete(threadId); void session.close(); } };
    } catch (error) { exportingThreads.delete(threadId); throw error; }
  }
  wss.on('connection', ws => {
    const exporter = ownerExporter({ runtimeDir, getExportPolicy,
      acquire: id => acquireExport(id, () => !closed && ws.readyState === WebSocket.OPEN),
      send: data => new Promise(resolve => {
        if (ws.readyState !== WebSocket.OPEN) return resolve();
        ws.send(JSON.stringify(data), resolve);
      }) });
    ws.once('close', () => exporter.close());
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
      if (typeof m.type === 'string' && m.type.startsWith('export-') && Number.isSafeInteger(m.request))
        return exporter.handle(m);
      const requestId = ['threads', 'collect-diagnostics', 'fork-status'].includes(m.type) && Number.isSafeInteger(m.requestId) && m.requestId > 0 ? m.requestId : undefined;
      try {
        if (m.type === 'collect-diagnostics') {
          if (!collectDiagnostics || !requestId || requestId > 1e9
            || Object.keys(m).some(key => !['type', 'requestId'].includes(key))) {
            throw Object.assign(new Error('日志收集暂不可用，请重试。'), { code: 'DIAGNOSTICS_EXPORT_FAILED' });
          }
          try {
            const result = await collectDiagnostics();
            send(ws, { type: 'diagnostics-result', requestId, fileName: result.fileName, eventCount: result.eventCount, revealed: result.revealed === true });
          } catch {
            throw Object.assign(new Error('日志收集失败，请检查运行目录权限后重试。'), { code: 'DIAGNOSTICS_EXPORT_FAILED' });
          }
        } else if (m.type === 'share-api' && shareApi) {
          if (Object.keys(m).some(k => !['type', 'action', 'data'].includes(k))) throw new Error('开放 API 设置无效。');
          const result = await shareApi.manage(m.action, m.data);
          send(ws, { type: 'share-api-result', action: m.action, ...result });
        } else if (m.type === 'set-fork-default') {
          if (Object.keys(m).some(key => !['type', 'enabled'].includes(key))) throw new Error('默认分享方式无效');
          await managerSettings.setForkByDefault(m.enabled);
          broadcast(); send(ws, { type: 'fork-default-result', enabled: m.enabled });
        } else if (m.type === 'fork-status') {
          if (!requestId || Object.keys(m).some(key => !['type', 'threadId', 'requestId'].includes(key))) throw new Error('请选择有效的原会话。');
          const status = await requireForks().status(m.threadId);
          send(ws, { type: 'fork-status', threadId: m.threadId, requestId, ...status });
        } else if (m.type === 'discard-fork-check') {
          if (m.confirmed !== true || m.api !== undefined && (m.api !== true || !shareApi || !apiForks)
            || Object.keys(m).some(key => !['type', 'threadId', 'operationId', 'confirmed', 'api'].includes(key))) throw new Error('分支状态已改变，请刷新后重试。');
          const store = m.api ? apiForks : requireForks();
          await store.run(m.threadId, () => store.discard(m.threadId, m.operationId));
          broadcast(); send(ws, { type: 'fork-check-cleared' });
        } else if (m.type === 'set-export-option') {
          if (Object.keys(m).some(key => !['type', 'group', 'option', 'enabled'].includes(key))) throw new Error('导出设置无效');
          const updated = await managerSettings.setExportOption(m.group, m.option, m.enabled);
          if (updated) {
            for (const room of rooms.values()) if (!room.closed) room.publishExportPolicy();
            broadcast();
          }
          send(ws, { type: 'export-settings-result' });
        } else if (m.type === 'set-share-limit') {
          await managerSettings.setShareLimit(m.shareLimit);
          broadcast(); send(ws, { type: 'settings-result', settings: managerSettings.get() });
        } else if (m.type === 'set-auto-admit-visitors' || m.type === 'set-auto-admit-agents') {
          const agent = m.type === 'set-auto-admit-agents';
          if (Object.keys(m).some(key => !['type', 'enabled'].includes(key))) throw new Error(agent ? 'Agent 加入设置无效' : '访客加入设置无效');
          if (agent) await managerSettings.setAutoAdmitAgents(m.enabled);
          else await managerSettings.setAutoAdmitVisitors(m.enabled);
          for (const room of rooms.values()) if (!room.closed) room.publishAdmission(agent ? 'agent' : 'visitor');
          broadcast(); send(ws, { type: agent ? 'agent-admission-result' : 'visitor-admission-result', enabled: agent ? autoAdmitAgents() : autoAdmitVisitors() });
        } else if (m.type === 'set-message-approval') {
          if (Object.keys(m).some(key => !['type', 'role', 'required'].includes(key))) throw new Error('消息审批设置无效');
          await managerSettings.setMessageApproval(m.role, m.required);
          for (const room of rooms.values()) if (!room.closed) room.publishMessageApproval();
          broadcast(); send(ws, { type: 'message-approval-result', messageApproval: getMessageApproval() });
        } else if (m.type === 'set-network-mode') {
          if (!setNetwork || !getNetwork().configurable) throw new Error('当前启动参数管理分享地址，无法在此切换');
          if (Object.keys(m).some(key => !['type', 'intranetOnly', 'lanAddress'].includes(key)) || typeof m.intranetOnly !== 'boolean'
            || (m.lanAddress !== undefined && !privateIPv4(m.lanAddress))) throw new Error('无效的内网共享设置');
          const network = getNetwork();
          if (!m.intranetOnly) throw new Error('请选择当前可用的内网地址。');
          const move = m.lanAddress && network.lanAddress && network.lanAddress !== m.lanAddress;
          if (busy(true)) throw new Error('正在处理网络连接，请等待完成');
          networks.lan.busy = true; broadcast();
          try { await setNetwork({ intranetOnly: true, lanAddress: m.lanAddress ?? null }); }
          finally { networks.lan.busy = false; broadcast(); }
          if (move && getInviteOrigin?.(true)) await restoreLanRooms(getInviteOrigin(true));
          send(ws, { type: 'network-result', network: getNetwork(), ...(move ? { moved: true } : {}) });
        } else if (m.type === 'stop-waiting-lan-room') {
          const scope = lanRecovery?.stopWaitingLanRoom(m.roomId);
          if (!scope) throw new Error('共享不存在');
          permissions.revoke(scope);
        } else if (m.type === 'reconnect-desktop') {
          if (!reconnectDesktop || Object.keys(m).some(key => !['type', 'openBridge', 'returnThreadId'].includes(key))
            || (Object.hasOwn(m, 'returnThreadId') && (m.openBridge !== true || typeof m.returnThreadId !== 'string' || !UUID.test(m.returnThreadId)))
            || (Object.hasOwn(m, 'openBridge') && (m.openBridge !== true || getDesktopConnection()?.state !== 'connect-required'))
            || busy(false) || busy(true)) throw new Error('暂时无法重新连接 Codex，请等待当前操作完成');
          reconnecting = true; broadcast();
          try {
            const connected = await reconnectDesktop({ openBridge: m.openBridge === true,
              ...(m.returnThreadId && { returnThreadId: m.returnThreadId }) });
            broadcast(); send(ws, { type: 'desktop-result', connected: connected !== false });
          }
          finally { reconnecting = false; broadcast(); }
        } else if ((m.type === 'check-connection' && checkConnection) || (m.type === 'rebuild-relay' && rebuildRelay)) {
          if (Object.keys(m).some(key => !['type', 'intranetOnly'].includes(key))) throw new Error('无效的访问范围');
          const lan = resolveScope(m.intranetOnly), transport = endpoint(lan);
          if (busy(lan)) throw new Error('正在处理网络连接，请等待完成');
          transport.busy = true; broadcast();
          try {
            if (m.type === 'check-connection') await checkConnection(lan); else await rebuildRelay(lan);
            send(ws, { type: 'connection-result', intranetOnly: lan, ...(m.type === 'rebuild-relay' ? { rebuilt: true } : {}) });
          } finally { transport.busy = false; broadcast(); }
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
          const cursor = m.cursor ?? 0, search = m.search ?? '', source = m.source ?? 'codex';
          if (!Number.isSafeInteger(cursor) || cursor < 0 || typeof search !== 'string' || search.length > 200
            || !getThreadSources().some(item => item.id === source)) throw new Error('无效的会话列表查询');
          const query = source === 'codex' ? { cursor, search } : { cursor, search, source };
          send(ws, { type: 'threads', attached, cursor, search, source, ...await threadPage(query, m.verifyInstallation === true), requestId });
        } else if (m.type === 'threads') {
          const rpc = await rpcFactory(socketPath);
          try { const data = await rpc.request('thread/list', { limit: 50 }); send(ws, { type: 'threads', requestId, threads: data.data.map(t => ({ id: t.id, name: t.name || t.preview?.slice(0, 80) || '未命名会话' })) }); }
          finally { rpc.close(); }
        } else if (m.type === 'share' || m.type === 'reshare' || m.type === 'share-fork') {
          const network = getNetwork();
          const explicitScope = m.intranetOnly !== undefined;
          const forking = m.type === 'share-fork';
          if (forking && (Object.keys(m).some(key => !['type', 'threadId', 'ownerName', 'intranetOnly', 'lanAddress', 'inviteLifetime', 'rebuildFrom', 'expectedBranch', 'resumeOperation'].includes(key))
            || network.perShare && !explicitScope || !displayName(m.ownerName ?? '分享者'))) throw new Error('请重新选择会话和访问范围。');
          let intranetOnly = resolveScope(m.intranetOnly, network), saved;
          if (m.type === 'reshare') {
            const records = history?.list().filter(entry => entry.threadId === m.threadId) ?? [];
            if (!records.length) throw new Error('没有找到分享历史，请从会话列表重新选择');
            if (network.perShare && !explicitScope) {
              if (records.length !== 1 || records[0].intranetOnly === undefined) throw new Error('请为这条历史会话选择访问范围。');
              intranetOnly = records[0].intranetOnly;
            }
            saved = records.find(entry => entry.intranetOnly === intranetOnly) ?? records.find(entry => entry.intranetOnly === undefined);
            if (!saved || (saved.localOnly && !network.localOnly)) throw new Error('访问范围已变更，请重新生成邀请。');
          } else if (network.perShare && !explicitScope && (liveRoom(m.threadId, !intranetOnly)
            || pendingThreads.get(m.threadId)?.lan === !intranetOnly)) {
            // A legacy manager must never add public access by inheriting a
            // default which another window changed after the LAN share began.
            throw new Error('访问范围已变更，请重新生成邀请。');
          }
          if (m.lanAddress !== undefined && (!intranetOnly || !privateIPv4(m.lanAddress)
            || (network.lanAddress && network.lanAddress !== m.lanAddress)
            || !network.interfaces?.some(item => item.address === m.lanAddress))) throw new Error('请选择当前可用的内网地址。');
          if (reconnecting || endpoint(intranetOnly).busy) throw new Error('正在检查或重建连接，请等待完成');
          validateInviteLifetime(intranetOnly, m.inviteLifetime);
          if (saved) {
            if (pendingThreads.get(m.threadId)?.lan === intranetOnly) throw new Error('此会话正在重新分享，请等待完成');
            const room = liveRoom(saved.threadId, intranetOnly);
            if (room) {
              if (room.state === 'online') throw new Error('会话仍在共享，请复制当前邀请');
              room.close({ preserveAdmissions: true });
            }
            m.ownerName = saved.ownerName; m.requireApproval = saved.requireApproval;
          }
          const room = await (forking ? shareFork : createShare)({ ...m, intranetOnly, explicit: network.perShare === true,
            inheritAdmissions: Boolean(saved && (!network.perShare || saved.intranetOnly === intranetOnly)) }, () => ws.readyState === WebSocket.OPEN);
          send(ws, { type: 'share-result', threadId: room.threadId, ...(forking && { sourceId: m.threadId }), roomId: room.roomId, restored: m.type === 'reshare' });
        } else if (m.type === 'approve-recovery' || m.type === 'reject-recovery') {
          if (typeof m.requestId !== 'string' || m.requestId.length > 100
            || Object.keys(m).some(key => !['type', 'requestId', 'intranetOnly'].includes(key))) throw new Error('恢复申请不可用');
          // Visitor-generated request IDs are unique only within one broker.
          const matches = m.intranetOnly === undefined
            ? brokers.filter(broker => broker.list().some(request => request.requestId === m.requestId))
            : [endpoint(resolveScope(m.intranetOnly)).recovery];
          const recovery = matches.length === 1 && matches[0];
          if (!recovery) throw new Error('恢复申请不可用');
          if (m.type === 'reject-recovery') {
            recovery.reject(m.requestId);
          } else {
            const request = recovery.beginApproval(m.requestId);
            if (request) {
              let created;
              try {
                const transport = endpoint(resolveScope(request.intranetOnly)), generation = transport.generation;
                if (reconnecting || transport.busy) throw new Error('正在处理网络连接，请等待完成');
                const current = () => !closed && generation === transport.generation && ws.readyState === WebSocket.OPEN
                  && recovery.approvalCurrent(m.requestId);
                if (transport.recovery !== recovery || request.origin !== (getInviteOrigin?.(request.intranetOnly) ?? relayUrl)) throw new Error('恢复入口已改变，请重新发送邀请');
                if (pendingThreads.get(request.threadId)?.lan === request.intranetOnly) throw new Error('此会话正在重新分享，请等待完成');
                let target = liveRoom(request.threadId, request.intranetOnly);
                if (target && (target.state !== 'online' || target.expired() || target.inviteOrigin !== request.origin)) {
                  throw new Error('共享正在重连，请连接恢复后重试');
                }
                if (!target) {
                  target = created = await createShare({ threadId: request.threadId, ownerName: request.ownerName, intranetOnly: request.intranetOnly,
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
          broadcast(); send(ws, { type: 'recovery-result', requestId: m.requestId,
            ...(m.intranetOnly !== undefined && { intranetOnly: m.intranetOnly }) });
        } else {
          const room = rooms.get(m.roomId); if (!room) throw new Error('共享不存在');
          if (m.type === 'set-message-policy') room.setRequireApproval(m.requireApproval);
          else if (m.type === 'set-source-access') {
            if (Object.keys(m).some(key => !['type', 'roomId', 'enabled'].includes(key))) throw new Error('源码访问设置无效');
            room.setSourceAccess(m.enabled);
          }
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
          else if (m.type === 'revoke' && !room.closed) { room.recovery?.revokeThread(room.threadId); room.close(); }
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
        } else try { onDiagnostic?.({ event: 'operation-failure', operation: m.type, code: error.code }); } catch {}
        send(ws, { type: 'error', operation: m.type, message: error.message, requestId,
          ...(['approve-recovery', 'reject-recovery'].includes(m.type) && typeof m.requestId === 'string' && m.requestId.length <= 100
            && typeof m.intranetOnly === 'boolean' && { requestId: m.requestId, intranetOnly: m.intranetOnly }),
          ...(error.code === 'SHARE_LIMIT_REACHED' ? { code: error.code, values: error.values }
            : OWNER_FAILURE_CODES.has(error.code) ? { code: error.code } : {}) });
      }
    });
    ws.on('error', () => {}); ws.on('close', () => { clearTimeout(timer); connections.delete(ws); });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const restarting = new Map();
  const restartRoom = async (roomId, origin, authorize) => {
    const eligible = () => !closed && !reconnecting && !networks.lan.busy && (getNetwork().perShare || getNetwork().intranetOnly)
      && origin === getInviteOrigin?.(true) && authorize();
    const saved = eligible();
    if (!saved) return false;
    if (!restarting.has(roomId)) {
      const attempt = createShare(saved, eligible, saved).then(() => true).finally(() => restarting.delete(roomId));
      restarting.set(roomId, attempt);
    }
    return restarting.get(roomId);
  };
  async function restoreLanRooms(origin) {
    for (const roomId of lanRecovery?.restartRoomIds(origin) ?? []) {
      if (closed) break;
      try { await restartRoom(roomId, origin, () => lanRecovery.hostRestartAuthorization(roomId, origin)); }
      catch { /* Keep the checkpoint for a later attempt when Desktop or capacity is available. */ }
    }
  }
  return { issueApiInvite, syncApiAccess, url: `${baseUrl}/#owner=${ownerToken}`, baseUrl, rooms, restoreLanRooms,
    notifyDesktopChanged() { if (!closed) broadcast(); },
    resumeLanRoom(proof, origin) {
      return restartRoom(proof.roomId, origin, () => lanRecovery?.getRestartAuthorization(proof, origin));
    },
    setConnection(value, lan = getNetwork().intranetOnly) {
      endpoint(lan).connection = value; broadcast();
      forRooms(lan, room => room.maybeRenew());
    },
    checkConnections(lan) { forRooms(lan, room => { room.checkConnection(); room.maybeRenew(); }); },
    revokeAll(lan) {
      invalidate(lan);
      if (lan === undefined) {
        for (const broker of brokers) broker.clear();
        permissions.clear();
      } else endpoint(lan).recovery?.clear();
      forRooms(lan, room => room.close()); broadcast();
    },
    pauseAll(lan) {
      invalidate(lan);
      forRooms(lan, room => room.close({ preserveAdmissions: true, reason: 'paused' })); broadcast();
    },
    async close({ preserveRecovery = false } = {}) {
      closed = true; invalidate();
      for (const broker of brokers) {
        if (!preserveRecovery || broker !== lanRecovery) broker.clear();
        broker.off('change', broadcast);
      }
      for (const room of rooms.values()) room.close({ preserveAdmissions: true, ...(preserveRecovery ? { reason: 'paused' } : {}) });
      for (const ws of wss.clients) ws.terminate();
      await Promise.all([forks?.close(), apiForks?.close()]);
      await new Promise(r => wss.close(r)); await new Promise(r => server.close(r));
    } };
}
