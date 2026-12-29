// Agent-side Co² client. It speaks the same guest protocol as the guest page:
// join through the relay, finish the end-to-end handshake, then exchange sealed
// frames. An Agent (through the Co² MCP package) uses it instead of opening the
// invitation page, which would only return an empty shell.
//
// The invitation key `k` stays in this process. The relay sees the same
// metadata as for a browser guest. The client declares `client: 'agent'` inside
// the sealed identity, so A sees an Agent tag and every message waits for A.
// That declaration is a label for A, not an authorization boundary.
import { EventEmitter } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { e2ee } from './e2ee.mjs';
import { lanEntryHostname } from './lan-network.mjs';
import { canPage, dialogue, messageVersion, pageText, validRange } from './message-pages.mjs';

const RELAY_FRAMES = new Set(['join', 'ping', 'hello']);
const TERMINAL = new Map([
  ['denied', '分享者没有允许这次加入。'],
  ['revoked', '分享者已结束这个 Agent 的访问。'],
  ['expired', '邀请已到期，需要分享者重新分享。'],
  ['interrupted', '共享因故中断。'],
  ['paused', '共享已暂停。'],
  ['join-rejected', '邀请当前不可用。'],
  ['not-admitted', '连接已中断，需要重新申请加入。'],
  ['authentication-timeout', '连接已中断，需要重新申请加入。'],
  ['rate-limited', '请求过快，连接已停止。'],
  ['invalid-message', '连接因无效消息停止。'],
  ['e2ee-failed', '无法建立加密连接。请确认邀请完整，包括 k= 部分。'],
]);
export const PROPOSAL_STATES = Object.freeze(['sent', 'pending', 'processing', 'queued', 'accepted', 'rejected', 'failed', 'unknown']);
// Messages that still wait for A's decision or its submission to Codex.
export const OPEN_PROPOSAL_STATES = Object.freeze(['sent', 'pending', 'processing']);
export const PROPOSAL_LABELS = Object.freeze({
  sent: '已发出，等待分享者收到', pending: '等待分享者确认', processing: '分享者已确认，正在交给主机 Agent',
  queued: '分享者已确认，已进入主机 Agent 的队列', accepted: '分享者已确认，已交给主机 Agent', rejected: '分享者没有采纳',
  failed: '没有交给主机 Agent', unknown: '结果不确定，请分享者在主机 Agent 中核对',
});

// The host plugin names its product; older hosts only flag Claude Code.
export const hostAgentName = snapshot => typeof snapshot?.host?.name === 'string' && snapshot.host.name.trim() && snapshot.host.name.length <= 60
  ? snapshot.host.name : snapshot?.hostAgent === 'claude-code' ? 'Claude Code' : 'Codex';
const clip = (text, maxChars) => text.length > maxChars ? text.slice(0, maxChars) + `\n…（已截断，原文 ${text.length} 个字符）` : text;

const NOTICE_LABELS = Object.freeze({ failed: '失败', paused: '已暂停', retrying: '正在重试',
  waitingForInput: '等待分享方答复', interrupted: '已中断', tool: '工具调用失败' });
const canReadNotices = snapshot => Array.isArray(snapshot?.capabilities) && snapshot.capabilities.includes('notice-pages');
const HEX_ID = /^[a-f0-9]{64}$/;
const canContinueNotice = (snapshot, n) => canReadNotices(snapshot)
  && typeof n.ref === 'string' && HEX_ID.test(n.ref) && typeof n.version === 'string' && HEX_ID.test(n.version)
  && Number.isSafeInteger(n.totalChars) && n.totalChars > (n.text?.length ?? 0);

// Never treat a notice as an assistant message. It is scoped to the shared
// session, a turn, or a particular activity. Keep just the user-facing fields.
export function readableNotices(snapshot, items = snapshot?.items ?? []) {
  if (!Array.isArray(snapshot?.notices)) return [];
  const turnId = item => item.turn_id ?? item.turnId;
  const turns = new Set(items.map(turnId));
  const activities = new Map(items.filter(item => item.role === 'activity').map(item => [item.id, turnId(item)]));
  return snapshot.notices.flatMap(n => {
    if (!Object.hasOwn(NOTICE_LABELS, n?.kind)) return [];
    const anchor = n.empty ? n.beforeTurnId : n.turnId;
    if (anchor && !turns.has(anchor)) return [];
    if (n.kind === 'tool' && (!n.turnId || activities.get(n.itemId) !== n.turnId)) return [];
    const text = typeof n.text === 'string' ? n.text : '';
    return [{ kind: n.kind, label: NOTICE_LABELS[n.kind],
      ...(typeof n.turnId === 'string' ? { turn_id: n.turnId } : {}),
      ...(typeof n.itemId === 'string' ? { item_id: n.itemId } : {}),
      ...(n.empty === true ? { empty: true } : {}),
      ...(n.empty && typeof n.beforeTurnId === 'string' ? { before_turn_id: n.beforeTurnId } : {}),
      ...(text ? { text } : {}), ...(typeof n.retryAt === 'string' ? { retry_at: n.retryAt } : {}),
      ...(n.truncated === true ? { truncated: true } : {}),
      ...(canContinueNotice(snapshot, n) ? { ref: n.ref, version: n.version, total_chars: n.totalChars,
        next_offset: text.length, has_more: true } : {}) }];
  });
}

function messagePreview(snapshot, item, maxChars) {
  if (!canPage(snapshot) || !dialogue(item)) return { text: clip(item.text, maxChars) };
  const total = item.totalChars ?? item.text.length;
  if (total <= maxChars && total === item.text.length) return { text: item.text };
  // Keep the text verbatim so the next page can be appended directly.
  const text = pageText(item.text, 0, maxChars);
  return { text, truncated: true, total_chars: total, version: item.textVersion ?? messageVersion(item),
    next_offset: text.length, has_more: true };
}

// The same limits the guest page enforces when it receives an image or an
// original file: 8 MiB images, 32 MiB originals, 30 KiB chunks.
export const MAX_ATTACHMENT_BYTES = Object.freeze({ image: 8 * 1024 * 1024, file: 32 * 1024 * 1024 });
const CHUNK_BYTES = 30 * 1024;
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
// The host keeps up to 16 unacknowledged chunks in flight; acknowledge every 8.
// On the relay's ack lane (6,000 frames a minute) a 12 ms gap keeps within budget
// at any speed. Without it, acknowledgements share the 120-a-minute budget, so
// they wait at least 800 ms, which caps a download near 600 KiB/s.
const ACK_EVERY_CHUNKS = 8, ACK_LANE_INTERVAL_MS = 12, ACK_INTERVAL_MS = 800;
const UNAVAILABLE = {
  busy: '分享端正在发送其他附件，请稍后重试。',
  unreadable: '分享端读不到这个附件：原件可能已删除、移动，或者超过大小上限（图片 8 MiB，文件 32 MiB）。',
  'slow-connection': '网络太慢，分享端等不到接收确认，已停止发送。可以稍后重试。',
};
const originalsAvailable = snapshot => Array.isArray(snapshot?.capabilities) && snapshot.capabilities.includes('file-original');

// The images and files a snapshot item carries, as the host listed them. Only
// the host-issued ID is a handle; names are display text, never local paths.
export function attachmentsOf(item, snapshot) {
  const seen = new Set(), list = [];
  const name = value => typeof value === 'string' && value.trim() ? [...value].slice(0, 240).join('') : null;
  for (const image of Array.isArray(item?.images) ? item.images : []) {
    if (!HEX_ID.test(image?.id ?? '') || seen.has(image.id) || !name(image.name)) continue;
    seen.add(image.id);
    let url;
    if (image.url !== undefined) {
      try { url = new URL(image.url); } catch { continue; }
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.href.length > 4096) continue;
    }
    list.push({ id: image.id, name: name(image.name), type: 'image',
      ...(url ? { url: url.href, fetchable: false, reason: '外部图片链接，分享端不提供原件' } : { fetchable: true }) });
  }
  for (const file of Array.isArray(item?.files) ? item.files : []) {
    if (!HEX_ID.test(file?.id ?? '') || seen.has(file.id) || !name(file.name)) continue;
    seen.add(file.id);
    const kind = typeof file.kind === 'string' && /^[a-z]{1,20}$/.test(file.kind) ? file.kind : undefined;
    list.push({ id: file.id, name: name(file.name), type: 'file', ...(kind ? { kind } : {}),
      ...(originalsAvailable(snapshot) ? { fetchable: true } : { fetchable: false, reason: '分享端当前不支持下载原件' }) });
  }
  return list;
}

export const findAttachment = (snapshot, id) => {
  for (const item of snapshot?.items ?? []) {
    const found = attachmentsOf(item, snapshot).find(entry => entry.id === id);
    if (found) return found;
  }
  return null;
};

function lastUserIndex(items, text) {
  const needle = typeof text === 'string' ? text.trim() : '';
  if (!needle) return -1;
  let index = -1;
  items.forEach((item, i) => { if (item?.role === 'user' && typeof item.text === 'string' && item.text.includes(needle)) index = i; });
  return index;
}

// True when the host Agent answered after the last user message that carries `text`.
export function repliedAfter(snapshot, text) {
  const items = snapshot?.items ?? [], index = lastUserIndex(items, text);
  return index >= 0 && items.slice(index + 1).some(item => item?.role === 'assistant' && typeof item.text === 'string' && item.text.trim());
}

// The host Agent's replies after the message that carries `text`, in full up
// to maxChars each, so an Agent can pass them on word for word.
export function repliesAfter(snapshot, text, { maxChars = 20000, confirmed } = {}) {
  const items = snapshot?.items ?? [], index = confirmed ? items.indexOf(confirmed) : lastUserIndex(items, text);
  if (index < 0) return null;
  const following = items.slice(index + 1).filter(item => !confirmed || item.turnId === confirmed.turnId);
  return { messageId: items[index].id, lastId: following.at(-1)?.id ?? items[index].id,
    replies: following.filter(item => item?.role === 'assistant' && typeof item.text === 'string' && item.text.trim())
      .map(item => ({ id: item.id, ...messagePreview(snapshot, item, maxChars) })),
    // The shared snapshot itself keeps only the newest text; a reply can start mid-way.
    startTruncated: snapshot.historyTruncated === true && index === 0 };
}
const SCOPE = /^[A-Za-z0-9_-]{1,128}$/;
const TOKEN = /^[A-Za-z0-9_-]{16,256}$/;

// Accepts a full invitation link. Only the fragment carries the invitation,
// so the link is parsed locally and never fetched.
export function parseInvite(text) {
  if (typeof text !== 'string' || text.length > 4096 || !URL.canParse(text.trim())) throw new Error('邀请格式不正确，请粘贴完整的邀请链接。');
  const url = new URL(text.trim());
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('邀请格式不正确，请粘贴完整的邀请链接。');
  const fragment = new URLSearchParams(url.hash.slice(1));
  const roomId = fragment.get('room') ?? '', inviteToken = fragment.get('invite') ?? '', key = fragment.get('k') ?? '';
  const scope = fragment.get('scope');
  if (!SCOPE.test(roomId) || !/^[A-Za-z0-9_-]{8,256}$/.test(inviteToken)) throw new Error('邀请缺少房间或邀请参数，请粘贴完整的邀请链接。');
  if (!e2ee.validKey(key)) throw new Error('邀请缺少加密密钥（k= 部分），请粘贴完整的邀请链接。');
  return { origin: url.origin, roomId, inviteToken, key, ...(scope && SCOPE.test(scope) ? { scope } : {}) };
}

export const newSessionToken = () => randomBytes(32).toString('base64url');

// Address-specific Bonjour names are browser landing pages, not guest socket
// origins. Agents have no browser storage to preserve: use the RFC1918 address
// encoded in the exact landing-name format, without fetching a page or sending
// the invitation/key to a resolver service. The relay's LAN guards and the
// normal end-to-end handshake still apply; there is no public fallback.
export function agentGuestOrigin(origin) {
  const url = new URL(origin);
  const entry = /^v4-([0-9a-f]{8})\.(.+)$/.exec(url.hostname);
  if (url.protocol !== 'http:' || !url.port || !entry) return url.origin;
  const address = entry[1].match(/../g).map(octet => parseInt(octet, 16)).join('.');
  if (lanEntryHostname(entry[2], address) !== url.hostname) return url.origin;
  url.hostname = address;
  return url.origin;
}

export class AgentClient extends EventEmitter {
  #page = null;
  #pagesRequested = false;
  #socket = null; #session = null; #handshake = null; #heartbeat = null; #connectTimer = null; #lastActivity = 0;
  // The host streams one preview per guest at a time, so downloads run in turn.
  #transfer = null; #transfers = Promise.resolve();
  constructor({ invite, name, sessionId, WebSocketImpl = globalThis.WebSocket, connectTimeoutMs = 15000, heartbeatMs = 25000 }) {
    super();
    this.invite = typeof invite === 'string' ? parseInvite(invite) : invite;
    if (typeof name !== 'string' || !name.trim() || [...name.trim()].length > 40) throw new Error('Agent 名称需要 1–40 个字符。');
    if (sessionId !== undefined && !TOKEN.test(sessionId)) throw new Error('Invalid session token');
    if (typeof WebSocketImpl !== 'function') throw new Error('当前 Node.js 没有内置 WebSocket，请使用 Node.js 22 或更新版本。');
    this.name = name.trim();
    this.sessionId = sessionId ?? newSessionToken();
    this.WebSocketImpl = WebSocketImpl;
    this.connectTimeoutMs = connectTimeoutMs;
    this.heartbeatMs = heartbeatMs;
    this.state = 'idle';
    this.endReason = null;
    this.endMessage = null;
    this.hostOnline = false;
    this.requireApproval = true;
    this.snapshot = null;
    this.snapshotAt = 0;
    this.proposals = new Map();
    this.changes = 0;
    // When Codex was last seen running, and when A last let a message through.
    this.lastRunningAt = 0;
    this.lastDispatchAt = 0;
  }
  get guestOrigin() { return agentGuestOrigin(this.invite.origin); }
  get guestUrl() {
    const url = new URL('/guest', this.guestOrigin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return url.href;
  }
  #changed(kind) { this.changes++; this.emit('change', kind); }
  #setState(state) { if (this.state !== state) { this.state = state; this.#changed('state'); } }
  #end(reason, message) {
    this.endReason = reason;
    this.endMessage = message ?? TERMINAL.get(reason) ?? '连接已结束。';
    this.#teardown();
    this.#setState('ended');
  }
  #teardown() {
    this.#pagesRequested = false;
    // A private confirmation is evidence for this connection only.
    for (const p of this.proposals.values()) if (Object.hasOwn(p, 'confirmedItemId')) p.confirmedItemId = null;
    this.#finishPage(new Error('连接已断开，无法续读。'));
    clearInterval(this.#heartbeat); this.#heartbeat = null;
    clearTimeout(this.#connectTimer); this.#connectTimer = null;
    this.#session?.close(); this.#session = null; this.#handshake = null;
    this.#finishTransfer(new Error(this.endMessage ?? '连接已断开，附件没有取回。'));
    const socket = this.#socket; this.#socket = null;
    try { socket?.close(); } catch { /* Already closed. */ }
    this.hostOnline = false;
  }
  #send(message, lane = 'default') {
    const socket = this.#socket;
    if (!socket || socket.readyState !== 1) return false;
    let frame = message;
    if (!RELAY_FRAMES.has(message.type)) {
      if (!this.#session || this.#session.broken) return false;
      frame = this.#session.seal(message, lane);
    }
    socket.send(JSON.stringify(frame));
    return true;
  }
  // Resolves once the socket opens and the join is sent; admission follows on A's decision.
  connect() {
    if (['connecting', 'pending', 'admitted'].includes(this.state)) return Promise.resolve(this.state);
    this.endReason = null; this.endMessage = null; this.snapshot = null;
    this.#setState('connecting');
    return new Promise((resolve, reject) => {
      let socket, opened = false;
      // A browser sends the page origin; the relay only accepts guests from it.
      try { socket = new this.WebSocketImpl(this.guestUrl, { headers: { Origin: this.guestOrigin } }); }
      catch (error) { this.#end('connect-failed', '无法连接邀请所在的地址：' + error.message); reject(new Error(this.endMessage)); return; }
      this.#socket = socket;
      this.#connectTimer = setTimeout(() => {
        if (this.#socket !== socket || socket.readyState === 1) return;
        this.#end('connect-failed', '连接超时，请检查网络和邀请。'); reject(new Error(this.endMessage));
      }, this.connectTimeoutMs);
      this.#connectTimer.unref?.();
      socket.addEventListener('open', () => {
        if (this.#socket !== socket) return;
        opened = true;
        clearTimeout(this.#connectTimer);
        this.#lastActivity = Date.now();
        this.#send({ type: 'join', roomId: this.invite.roomId, inviteToken: this.invite.inviteToken, e2ee: true, sessionId: this.sessionId });
        this.#heartbeat = setInterval(() => {
          if (Date.now() - this.#lastActivity > this.heartbeatMs * 3) { socket.close(); return; }
          this.#send({ type: 'ping' });
        }, this.heartbeatMs);
        this.#heartbeat.unref?.();
        resolve(this.state);
      });
      socket.addEventListener('message', event => {
        if (this.#socket !== socket || typeof event.data !== 'string') return;
        this.#lastActivity = Date.now();
        let message;
        try { message = JSON.parse(event.data); } catch { return; }
        try { this.#receive(message); } catch { this.#end('e2ee-failed', '收到的内容未通过加密校验，已断开连接。'); }
      });
      socket.addEventListener('error', () => {
        if (this.#socket !== socket || opened) return;
        this.#end('connect-failed', '无法建立邀请地址的连接，加入请求尚未发送。请检查共享端点和网络。');
        reject(new Error(this.endMessage));
      });
      socket.addEventListener('close', () => {
        if (this.#socket !== socket) return;
        this.#socket = null;
        if (this.state !== 'ended') {
          if (opened) this.#end('disconnected', '连接已断开。可以再次连接，已获准的 Agent 会自动恢复访问。');
          else this.#end('connect-failed', '无法建立邀请地址的连接，加入请求尚未发送。请检查共享端点和网络。');
        }
        reject(new Error(this.endMessage));
      });
    });
  }
  #receive(message) {
    if (!message || typeof message !== 'object') return;
    if (TERMINAL.has(message.type)) { this.#end(message.type); return; }
    switch (message.type) {
      case 'pending':
        if (!this.#session && !this.#handshake) {
          this.#handshake = e2ee.guestHello({ key: this.invite.key, roomId: this.invite.roomId, guestId: message.guestId });
          this.#send(this.#handshake.message);
        }
        this.#setState('pending');
        return;
      case 'handshake':
        if (!this.#handshake) return;
        this.#session = this.#handshake.accept(message.payload); this.#handshake = null;
        this.#send({ type: 'identity', name: this.name, client: 'agent' });
        return;
      case 'admitted':
        if (!this.#session) { this.#end('e2ee-failed'); return; }
        this.#setState('admitted');
        this.#send({ type: 'snapshot-request' });
        return;
      case 'offline':
        this.#finishPage(new Error('分享者已离线，无法续读。'));
        this.hostOnline = false; this.#changed('host');
        return;
      case 'data':
        if (this.state !== 'admitted' || !this.#session || !message.payload) return;
        this.#payload(this.#session.open(message.payload).message);
        return;
      default:
    }
  }
  #payload(payload) {
    switch (payload.type) {
      case 'visitor-recovery':
        // Only the admitted, sealed channel can confirm a reusable scope.
        if (typeof payload.scopeId === 'string' && SCOPE.test(payload.scopeId)
          && Number.isSafeInteger(payload.expiresAt) && payload.expiresAt > Date.now() && payload.expiresAt <= Date.now() + 86400000) {
          this.emit('recovery', { scopeId: payload.scopeId, expiresAt: payload.expiresAt });
        }
        return;
      case 'snapshot':
        if (!Array.isArray(payload.items) || !['idle', 'running', 'offline'].includes(payload.status)) return;
        if (typeof payload.revision === 'number' && typeof this.snapshot?.revision === 'number' && payload.revision < this.snapshot.revision) return;
        if (Array.isArray(payload.capabilities) && payload.capabilities.includes('offer-message-pages')) {
          if (!this.#pagesRequested) this.#pagesRequested = this.#send({ type: 'snapshot-request', pages: true });
          return;
        }
        this.snapshot = payload; this.snapshotAt = Date.now();
        if (payload.status === 'running') this.lastRunningAt = this.snapshotAt;
        this.hostOnline = payload.status !== 'offline';
        if (this.#page?.type === 'notice-request' && (!this.hostOnline || !this.#currentNotice(this.#page)))
          this.#finishPage(new Error('提示已变化或不可见，请重新 co2_read。'));
        this.#changed('snapshot');
        return;
      case 'message-policy':
        if (typeof payload.requireApproval === 'boolean') { this.requireApproval = payload.requireApproval; this.#changed('policy'); }
        return;
      case 'proposal-status': {
        if (typeof payload.requestId !== 'string' || !PROPOSAL_STATES.includes(payload.status)) return;
        const known = this.proposals.get(payload.requestId);
        if (!known && (typeof payload.text !== 'string' || this.proposals.size >= 200)) return;
        if (['queued', 'accepted'].includes(payload.status) && !['queued', 'accepted'].includes(known?.status)) this.lastDispatchAt = Date.now();
        this.proposals.set(payload.requestId, { ...(known ?? { text: payload.text, createdAt: Date.now() }), status: payload.status,
          ...(Object.hasOwn(payload, 'confirmedItemId') || known?.confirmedItemId !== undefined ? {
            confirmedItemId: typeof payload.confirmedItemId === 'string' ? payload.confirmedItemId : null,
            authorId: typeof payload.authorId === 'string' ? payload.authorId : null,
          } : {}),
          message: typeof payload.message === 'string' ? payload.message.slice(0, 500) : '', updatedAt: Date.now() });
        this.#changed('proposal');
        return;
      }
      case 'share-ended':
        this.#end(['expired', 'interrupted', 'paused'].includes(payload.reason) ? payload.reason : 'revoked');
        return;
      case 'share-paused':
        this.#finishPage(new Error('共享已暂停，无法续读。'));
        this.hostOnline = false; this.#changed('host');
        return;
      case 'message-page': case 'message-unavailable': case 'notice-page': case 'notice-unavailable':
        this.#receivePage(payload);
        return;
      case 'image-chunk': case 'file-chunk': case 'image-unavailable': case 'file-unavailable':
        this.#transferPayload(payload);
        return;
      default:
    }
  }
  #finishPage(error, value) {
    const page = this.#page;
    if (!page) return;
    clearTimeout(page.timer);
    this.#page = null;
    if (error) page.reject(error); else page.resolve(value);
  }
  #receivePage(payload) {
    const p = this.#page;
    if (!p || p.requestId !== payload.requestId) return;
    const { text, totalChars, offset, messageId, ref, version } = payload;
    const notice = p.type === 'notice-request';
    const visible = notice ? payload.type === 'notice-page' && ref === p.ref && this.#currentNotice(p)
      : payload.type === 'message-page' && messageId === p.messageId && this.snapshot.items.some(item => item.id === messageId && dialogue(item)
        && (item.textVersion ?? messageVersion(item)) === version);
    if (!visible || !this.hostOnline || version !== p.version || offset !== p.offset
      || totalChars !== p.total || typeof text !== 'string' || text.length > p.limit || offset + text.length > totalChars
      || (!text.length && offset !== totalChars) || !text.isWellFormed()) {
      this.#finishPage(new Error(`${notice ? '提示' : '消息'}已变化、不可见或位置无效。请重新 co2_read，从头读取同一版本。`));
      return;
    }
    const next = offset + text.length;
    this.#finishPage(null, { ...(notice ? { ref } : { message_id: messageId }), version, offset, text, total_chars: totalChars,
      next_offset: next, has_more: next < totalChars });
  }
  #currentNotice({ ref, version }) {
    return readableNotices(this.snapshot).find(n => n.has_more && n.ref === ref && n.version === version);
  }
  async readNotice(ref, { offset = 0, limit = 4000, version } = {}) {
    if (this.state !== 'admitted' || !this.hostOnline) throw new Error('当前无法读取共享会话。');
    if (!canReadNotices(this.snapshot)) throw new Error('分享端未提供提示续读。请用 co2_read 查看可见内容。');
    const n = this.#currentNotice({ ref, version });
    if (!n || !validRange(offset, limit) || offset > n.total_chars) throw new Error('提示不可见、版本已变或范围无效。请重新 co2_read。');
    return this.#requestPage({ type: 'notice-request', requestId: randomUUID(), ref, version, offset, limit }, n.total_chars);
  }
  async readMessage(messageId, { offset = 0, limit = 4000, version } = {}) {
    if (this.state !== 'admitted' || !this.hostOnline) throw new Error('当前无法读取共享会话。');
    if (!canPage(this.snapshot)) throw new Error('分享端未提供分段读取。请用 co2_read 查看可见内容。');
    if (!validRange(offset, limit)) throw new Error('offset 必须是非负整数，limit 必须是 2–20000 的整数。');
    const item = this.snapshot.items.find(i => i.id === messageId && dialogue(i));
    if (typeof messageId !== 'string' || !item) throw new Error('请用 co2_read 获取当前可见的提问或回复 ID。');
    const total = item.totalChars ?? item.text.length;
    const current = item.textVersion ?? messageVersion(item);
    if (offset > total || ((offset > 0 || version !== undefined) && version !== current)) {
      throw new Error('位置或版本不匹配。续读请传回 version 和 next_offset，正文变化后请从头读取。');
    }
    return this.#requestPage({ type: 'message-request', requestId: randomUUID(), messageId, version: current, offset, limit }, total);
  }
  #requestPage(request, total) {
    if (this.#page) throw new Error('上一段仍在读取，请稍后重试。');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.#finishPage(new Error('读取超时，请保持位置并缩小 limit 重试。')), 15000);
      this.#page = { ...request, total, resolve, reject, timer };
      try {
        if (!this.#send(request)) this.#finishPage(new Error('连接不可用，无法续读。'));
      } catch (error) { this.#finishPage(error); }
    });
  }
  #finishTransfer(error, value) {
    const transfer = this.#transfer;
    if (!transfer) return;
    this.#transfer = null;
    clearTimeout(transfer.timer); clearTimeout(transfer.ackTimer);
    if (error) transfer.reject(error); else transfer.resolve(value);
  }
  // Mirrors the guest page's checks: exact chunk order, one MIME type, strict
  // base64, and the size limit, so a host cannot hand over more than it may.
  #transferPayload(payload) {
    const transfer = this.#transfer;
    if (!transfer || payload[`${transfer.type}Id`] !== transfer.id || !payload.type.startsWith(transfer.type + '-')) return;
    if (payload.type.endsWith('-unavailable')) {
      this.#finishTransfer(new Error(UNAVAILABLE[payload.reason] ?? (transfer.chunks.length
        ? `分享端在发送途中停止了（已收到 ${transfer.chunks.length}/${transfer.total} 块）。可以稍后重试。`
        : '分享端没有提供这个附件。原件已删除、超出大小上限，或者分享端正在发送另一个文件时都会这样；可以稍后重试。')));
      return;
    }
    const limit = MAX_ATTACHMENT_BYTES[transfer.type];
    const mimeValid = transfer.type === 'image' ? IMAGE_MIMES.has(payload.mime)
      : payload.mime === 'application/octet-stream' && payload.representation === 'original';
    const data = typeof payload.data === 'string' ? payload.data : null;
    const valid = mimeValid && Number.isInteger(payload.total) && payload.total > 0 && payload.total <= Math.ceil(limit / CHUNK_BYTES)
      && payload.index === transfer.chunks.length && payload.index < payload.total
      && (transfer.total === null || (transfer.total === payload.total && transfer.mime === payload.mime))
      && data !== null && data.length <= Math.ceil(CHUNK_BYTES / 3) * 4 && /^[A-Za-z0-9+/]*={0,2}$/.test(data)
      && (data !== '' || (transfer.type === 'file' && payload.total === 1));
    const bytes = valid ? Buffer.from(data, 'base64') : null;
    if (!valid || bytes.toString('base64') !== data) { this.#finishTransfer(new Error('分享端发来的附件数据无效，已停止接收。')); return; }
    transfer.size += bytes.length;
    if (transfer.size > limit) { this.#finishTransfer(new Error('附件超出大小上限，已停止接收。')); return; }
    transfer.total = payload.total; transfer.mime = payload.mime;
    transfer.chunks.push(bytes);
    if (transfer.chunks.length === transfer.total) {
      this.#finishTransfer(null, { id: transfer.id, name: transfer.name, type: transfer.type, mime: transfer.mime, bytes: Buffer.concat(transfer.chunks) });
      return;
    }
    this.#armTransferTimer(transfer);
    this.#acknowledge(transfer);
  }
  // The timeout measures silence, not the whole download, so a large file on a slow link can finish.
  #armTransferTimer(transfer) {
    clearTimeout(transfer.timer);
    transfer.timer = setTimeout(() => { if (this.#transfer === transfer) this.#finishTransfer(new Error(transfer.chunks.length
      ? `分享端超过 ${Math.round(transfer.idleMs / 1000)} 秒没有继续发送（已收到 ${transfer.chunks.length}/${transfer.total} 块）。`
      : '等待分享端发送附件超时。')); }, transfer.idleMs);
    transfer.timer.unref?.();
  }
  #acknowledge(transfer) {
    if (!transfer.ack || transfer.ackTimer || transfer.chunks.length - transfer.acked < ACK_EVERY_CHUNKS) return;
    const send = () => {
      transfer.ackTimer = null;
      if (this.#transfer !== transfer) return;
      transfer.acked = transfer.chunks.length; transfer.lastAck = Date.now();
      this.#send({ type: 'transfer-ack', [`${transfer.type}Id`]: transfer.id, index: transfer.chunks.length - 1 }, transfer.ackLane ? 'ack' : 'default');
    };
    const wait = transfer.lastAck + (transfer.ackLane ? ACK_LANE_INTERVAL_MS : ACK_INTERVAL_MS) - Date.now();
    if (wait <= 0) { send(); return; }
    transfer.ackTimer = setTimeout(send, wait);
    transfer.ackTimer.unref?.();
  }
  // Downloads an image or an original file that the current snapshot lists.
  // The host checks again that this guest is admitted and the ID belongs to the room.
  fetchAttachment(id, { timeoutMs } = {}) {
    const run = () => this.#fetchAttachment(id, timeoutMs);
    const result = this.#transfers.then(run, run);
    this.#transfers = result.catch(() => {});
    return result;
  }
  #fetchAttachment(id, timeoutMs) {
    if (this.state !== 'admitted') throw new Error('Agent 尚未获准加入这条会话。');
    if (!this.hostOnline) throw new Error('分享者当前离线，无法取回附件。');
    if (typeof id !== 'string' || !HEX_ID.test(id)) throw new Error('附件编号格式不正确。请使用 co2_read 列出的附件 id。');
    const ref = findAttachment(this.snapshot, id);
    if (!ref) throw new Error('当前会话里没有这个附件编号。请先用 co2_read 查看附件列表。');
    if (!ref.fetchable) throw new Error(`无法取回「${ref.name}」：${ref.reason}。${ref.url ? `原地址：${ref.url}` : ''}`);
    return new Promise((resolve, reject) => {
      const capabilities = Array.isArray(this.snapshot?.capabilities) ? this.snapshot.capabilities : [];
      const ack = capabilities.includes('transfer-ack');
      const transfer = { id, name: ref.name, type: ref.type, chunks: [], size: 0, total: null, mime: null, resolve, reject,
        ack, ackLane: ack && capabilities.includes('ack-lane'), acked: 0, lastAck: 0, ackTimer: null, idleMs: timeoutMs ?? (ref.type === 'image' ? 30000 : 60000) };
      this.#armTransferTimer(transfer);
      this.#transfer = transfer;
      const request = ref.type === 'image' ? { type: 'image-request', imageId: id } : { type: 'file-request', fileId: id, representation: 'original' };
      // Only hosts that announce `transfer-ack` accept the extra field; older hosts would ignore the request.
      if (ack) request.ack = true;
      if (!this.#send(request)) this.#finishTransfer(new Error('连接不可用，请求没有发出。'));
    });
  }
  requestSnapshot() { return this.#send({ type: 'snapshot-request' }); }
  // Returns the request ID. A's decision arrives later as a proposal status.
  propose(text) {
    if (this.state !== 'admitted') throw new Error('Agent 尚未获准加入这条会话。');
    if (!this.hostOnline) throw new Error('分享者当前离线，消息不会发送。');
    if (typeof text !== 'string' || !text.trim() || text.length > 8000) throw new Error('消息需要 1–8000 个字符。');
    const requestId = randomUUID();
    if (!this.#send({ type: 'proposal', requestId, text })) throw new Error('连接不可用，消息没有发出。');
    this.proposals.set(requestId, { text, status: 'sent', message: '', createdAt: Date.now(), updatedAt: Date.now() });
    this.#changed('proposal');
    return requestId;
  }
  // Waits until something changes after `since`, or the timeout passes.
  waitForChange(since = this.changes, timeoutMs = 30000) {
    if (this.changes > since) return Promise.resolve(true);
    return new Promise(resolve => {
      const done = value => { clearTimeout(timer); this.off('change', onChange); resolve(value); };
      const onChange = () => { if (this.changes > since) done(true); };
      const timer = setTimeout(() => done(false), timeoutMs);
      this.on('change', onChange);
    });
  }
  close() { this.#end('closed', '已断开连接。'); }
}

// Converts snapshot items into plain records an Agent can read.
export function readableItems(snapshot, { roles = ['user', 'assistant', 'activity'], after, limit = 20, maxChars = 4000 } = {}) {
  const items = (snapshot?.items ?? []).filter(item => item && typeof item.text === 'string' && roles.includes(item.role));
  const statuses = new Map((snapshot?.items ?? []).filter(item => item?.turnId && item.turnStatus).map(item => [item.turnId, item.turnStatus]));
  let start = 0;
  if (after !== undefined) {
    const index = items.findIndex(item => item.id === after);
    start = index >= 0 ? index + 1 : 0;
  }
  const slice = after === undefined ? items.slice(-limit) : items.slice(start, start + limit);
  return slice.map(item => {
    const attachments = attachmentsOf(item, snapshot);
    return {
      id: item.id, role: item.role,
      ...(item.turnId ? { turn_id: item.turnId, turn_status: statuses.get(item.turnId) } : {}),
      ...(item.role === 'activity' && item.status ? { status: item.status } : {}),
      author: typeof item.author?.name === 'string' ? item.author.name : (item.role === 'assistant' ? hostAgentName(snapshot) : undefined),
      ...messagePreview(snapshot, item, maxChars),
      ...(attachments.length ? { attachments } : {}),
    };
  });
}
