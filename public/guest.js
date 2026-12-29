// Keep the invitation in the fragment so a reload or bookmark can reopen it.
// The visitor's personal credential is never part of the URL. The end-to-end
// key `k` is read here and never sent to the relay.
const fragment = new URLSearchParams(window.location.hash.slice(1));
// The numeric fallback is a one-time landing route, not a different invitation.
// Keep the IP fallback for a one-time visit. A reload must stay on this
// origin and navigation entry, even if Bonjour availability changes.
if (window.location.pathname === '/lan-ip' && !fragment.has('visit')) window.history.replaceState(null, '', '/' + window.location.hash);
let roomId = fragment.get('room') || '';
let inviteToken = fragment.get('invite') || '';
let e2eeKey = fragment.get('k') || '';
const visit = fragment.get('visit');
const e2ee = window.Co2E2EE;
let session = null, handshake = null;
const validScope = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
let scopeId = validScope(fragment.get('scope')) ? fragment.get('scope') : '';

const byId = (id) => document.getElementById(id);
const ui = Object.fromEntries([
  'connection-status', 'connection-label', 'notice', 'thread-title', 'agent-status',
  'history-note', 'history-status', 'conversation', 'new-replies-button', 'empty-state', 'empty-title', 'empty-description',
  'messages', 'sync-label', 'join-panel', 'join-form', 'display-name', 'join-button',
  'join-feedback', 'member-panel', 'member-title', 'member-name', 'member-avatar',
  'member-description', 'reconnect-button', 'proposal-form', 'proposal-text',
  'character-count', 'send-button', 'proposal-feedback', 'proposals-panel',
  'proposal-count', 'proposals', 'proposal-help',
  'recovery-input', 'recovery-panel', 'recovery-note', 'recovery-code', 'copy-recovery',
  'identity-notice', 'download-recovery', 'import-recovery',
  'collaboration-toggle', 'collaboration-panel', 'collaboration-navigation',
  'collaboration-menu', 'collaboration-proposals', 'collaboration-backup', 'collaboration-help',
  'collaboration-back', 'collaboration-close', 'open-proposals', 'open-backup', 'open-help',
  'submission-summary', 'proposals-empty', 'backup-summary', 'backup-name', 'backup-unavailable',
  'identity-warning', 'open-backup-warning', 'manual-recovery', 'recovery-feedback', 'send-mode',
  'attach-button', 'attachment-input', 'compose-attachments',
  'import-to-agent', 'agent-import-dialog', 'close-agent-import', 'agent-import-actions', 'retry-agent-import',
  'agent-import-status', 'agent-import-scope',
].map((id) => [id, byId(id)]));
const desktopBoundary = document.createElement('p');
desktopBoundary.className = 'field-help';
desktopBoundary.hidden = true;
ui['proposal-form'].append(desktopBoundary);

const proposals = new Map();
// Snapshot user items seen so far, and the pending message nodes. A sent
// message is shown at the end of the conversation until the host's own
// history contains it, so the visitor never wonders whether it was sent.
let knownUserIds = new Set(), pendingNodes = [], hostAgentName = 'Codex';
let desktopReceiptRows = [];
const selectedUploads = [], uploadWaiters = new Map();
let uploadEnabled = false, uploadPolicyKnown = false, uploadGeneration = 0, uploadRunning = false;
let desktopBridge = false, desktopUploads = false;
const uploadLimit = 32 * 1024 * 1024, uploadChunkBytes = 30 * 1024;
let documentThumbnailCount = 0;
function isValidInvitation(room, token, key) {
  return /^[A-Za-z0-9_-]{1,128}$/.test(room || '')
    && /^[A-Za-z0-9_-]{32,128}$/.test(token || '') && Boolean(e2ee?.validKey(key));
}
let validInvitation = isValidInvitation(roomId, inviteToken, e2eeKey);
let invitationRecovery = null;
let invitationReloadPending = false;
let recoveredInvitationPending = false;
let socket = null;
let connectTimer = null;
let admitted = false;
let hostOnline = false;
let terminal = false;
let connecting = false;
let reconnectTimer = null, reconnectAttempts = 0, heartbeatTimer = null, lastActivity = 0;
const draftKey = 'co2.unsent-draft';
const visitorKey = 'co2.visitor-identity';
const identitiesKey = 'co2.visitor-identities';
const validRecovery = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const newVisitorToken = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
// A one-time visit uses a separate, sealed tab proof. The generic visitor
// ID in the relay join frame cannot be used to claim or resume this visit.
let visitProof, visitProofKey;
if (visit !== null) {
  validInvitation &&= validRecovery(visit) && fragment.getAll('visit').length === 1;
  if (validInvitation) {
    visitProof = newVisitorToken();
    try {
      // Reload can be reported as a new navigation. Use a non-secret entry
      // marker, so a fresh link (even with a copy of opener storage) has no
      // way to select a previously issued proof. Never put the proof in history.
      let entry = window.history.state?.co2Visit;
      if (!validRecovery(entry)) {
        entry = newVisitorToken();
        window.history.replaceState({ co2Visit: entry }, '', window.location.href);
      }
      visitProofKey = 'co2.visit.' + roomId + '.' + entry;
      const saved = window.sessionStorage?.getItem(visitProofKey);
      if (validRecovery(saved)) visitProof = saved;
      else window.sessionStorage?.setItem(visitProofKey, visitProof);
    } catch { /* A storage-disabled tab can reconnect until it reloads. */ }
  }
}
let visitorToken = newVisitorToken(), savedVisitor = false, joiningByLink = false;
let recoveryRecord = null;
let displayName = '';
let lastRevision = null;
let receivedSnapshot = false;
let exportSnapshot, exportPolicy, preparedKey, preparingExport;
let exportSerial = 0;
let hasImportableContent = false, truncatedImport = false, activeImportTicket = null;
let policyKnown = false;
let requireApproval = true; // Until the host reports its policy (compatible with older hosts).
let assistantTexts = new Map();
let contentCapabilities = [], markdownDisposers = [];
const messageFolds = new Map(), workFolds = new Map();
let noticeViews = new Map();
let fitMessageFolds = [], presentationSerial = 0;
let selectionDrag = null;
const images = window.createThreadImages?.({ send, canRead: () => canPropose(), capabilities: () => contentCapabilities });
function clearRichText() {
  selectionDrag = null;
  for (const dispose of markdownDisposers) dispose?.();
  markdownDisposers = []; fitMessageFolds = [];
}
function enhanceRichText(node) {
  if (!node.querySelector?.('[data-math], [data-mermaid], code[class]')) return;
  let live = true, cleanup; markdownDisposers.push(() => { live = false; cleanup?.(); });
  const load = window.co2PreviewLoader || (() => import('/vendor/previews.mjs'));
  Promise.resolve().then(load).then(api => live && api.enhanceMarkdown(node, { isCurrent: () => live && canPropose() }))
    .then(result => { cleanup = typeof result === 'function' ? result : result?.dispose; if (!live) cleanup?.(); }).catch(() => {});
}
const taskNotifications = window.createTaskNotifications?.({
  canReceive: () => canPropose(),
  onView: () => { closeCollaboration(false); viewLatestReply(); ui.conversation.focus(); },
  onSettings: () => showCollaboration('help'),
});
// The collaboration panel only changes presentation, never admission or policy.
function showCollaboration(view = 'menu') {
  const panel = ui['collaboration-panel'];
  panel.hidden = false;
  panel.dataset.view = view;
  panel.scrollTop = 0;
  if (view !== 'backup') {
    ui['manual-recovery'].open = false;
    ui['recovery-code'].type = 'password';
  }
  ui['collaboration-toggle'].setAttribute('aria-expanded', 'true');
  ui['collaboration-navigation'].hidden = view === 'menu';
  for (const name of ['menu', 'proposals', 'backup', 'help']) {
    ui[`collaboration-${name}`].hidden = name !== view;
  }
  (view === 'menu' ? ui['open-proposals'] : ui['collaboration-back']).focus();
}
function closeCollaboration(restoreFocus = true) {
  if (ui['collaboration-panel'].hidden) return;
  ui['collaboration-panel'].hidden = true;
  ui['collaboration-toggle'].setAttribute('aria-expanded', 'false');
  // Never leave a revealed fallback credential around on the next visit.
  ui['manual-recovery'].open = false;
  ui['recovery-code'].type = 'password';
  if (restoreFocus) ui['collaboration-toggle'].focus();
}
function refreshCollaboration() {
  const available = Boolean(validIdentity(recoveryRecord));
  ui['open-backup'].disabled = !available;
  ui['backup-unavailable'].hidden = available;
  ui['recovery-panel'].hidden = !available;
  ui['backup-name'].textContent = displayName || '尚未加入';
  ui['backup-summary'].textContent = available
    ? (ui['identity-warning'].hidden ? '此浏览器已保存你的身份' : '请下载恢复文件，避免身份丢失')
    : '当前没有可用的身份备份';
  ui['send-mode'].textContent = policyKnown ? (requireApproval ? '需确认' : '直接发送') : '同步中';
}
function resizeComposer() {
  const input = ui['proposal-text'];
  input.style.height = 'auto';
  input.style.height = `${Math.min(160, Math.max(48, input.scrollHeight))}px`;
  input.style.overflowY = input.scrollHeight > 160 ? 'auto' : 'hidden';
  ui['character-count'].hidden = input.value.length < 7200;
}
function proposalFeedback(message, warning = false) {
  ui['proposal-feedback'].textContent = message;
  ui['proposal-feedback'].dataset.kind = warning ? 'warning' : 'info';
}

function validIdentity(saved) {
  return saved && validRecovery(saved.token) && typeof saved.name === 'string'
    && saved.name.trim() && [...saved.name].length <= 40 && !/[\u0000-\u001f\u007f-\u009f]/u.test(saved.name)
    && saved.approved === true && Number.isSafeInteger(saved.expiresAt) && saved.expiresAt > Date.now()
    && saved.expiresAt <= Date.now() + 86400000 && validScope(saved.roomId)
    && (saved.scopeId === '' || validScope(saved.scopeId));
}
function sameIdentity(saved) {
  return scopeId ? saved.scopeId === scopeId : saved.roomId === roomId;
}
// A room-local browser identifier, separate from approved recovery records.
// It cannot initiate a join by itself and is never used as a display label.
function joinByLink() {
  if (!validInvitation || terminal || invitationReloadPending || displayName || connecting || admitted
    || ui['recovery-input'].value || ui['display-name'].value.trim()) return;
  try {
    const key = 'co2.link-visitors', now = Date.now();
    const stored = JSON.parse(window.localStorage?.getItem(key) || '[]');
    const records = Array.isArray(stored) ? stored.filter(r => validScope(r?.roomId) && validRecovery(r.token)
      && Number.isSafeInteger(r.until) && r.until > now && r.until <= now + 86400000).slice(0, 50) : [];
    visitorToken = records.find(r => r.roomId === roomId)?.token ?? visitorToken;
    window.localStorage?.setItem(key, JSON.stringify([{ roomId, token: visitorToken, until: now + 86400000 },
      ...records.filter(r => r.roomId !== roomId).slice(0, 49)]));
  } catch { /* With storage disabled the identity lasts for this page only. */ }
  joiningByLink = true;
  displayName = '访客';
  connect();
}
function storedIdentities() {
  try {
    const records = JSON.parse(window.localStorage?.getItem(identitiesKey) || '[]');
    return Array.isArray(records) ? records.filter(validIdentity).slice(0, 50) : [];
  } catch { return []; }
}
function rememberIdentity(record) {
  let persistent = false;
  try {
    const records = [record, ...storedIdentities().filter(old => record.scopeId
      ? old.scopeId !== record.scopeId : old.roomId !== record.roomId)].slice(0, 50);
    window.localStorage?.setItem(identitiesKey, JSON.stringify(records));
    persistent = storedIdentities().some(old => old.token === record.token && old.roomId === record.roomId);
  } catch { /* Private browsing and full storage must not block admission. */ }
  try { window.sessionStorage?.setItem(visitorKey, JSON.stringify(record)); } catch { /* Keep the in-memory backup available. */ }
  return persistent;
}
function forgetIdentity() {
  const matches = record => sameIdentity(record) && record.token === visitorToken;
  try {
    const stored = storedIdentities();
    if (stored.some(matches)) window.localStorage?.setItem(identitiesKey, JSON.stringify(stored.filter(old => !matches(old))));
  } catch {}
  try {
    const saved = JSON.parse(window.sessionStorage?.getItem(visitorKey) || 'null');
    if (saved && matches(saved)) window.sessionStorage.removeItem(visitorKey);
  } catch {}
  recoveryRecord = null;
  ui['recovery-code'].value = '';
  ui['recovery-panel'].hidden = true;
  ui['identity-notice'].hidden = true;
  ui['identity-warning'].hidden = true;
  ui['recovery-feedback'].textContent = '';
  ui['manual-recovery'].open = false;
  ui['recovery-code'].type = 'password';
}
if (visit === null) try {
  let tab;
  try { tab = JSON.parse(window.sessionStorage?.getItem(visitorKey) || 'null'); } catch {}
  const saved = storedIdentities().find(sameIdentity)
    || (tab?.roomId === roomId && validRecovery(tab.token) && typeof tab.name === 'string'
      && tab.name.trim() && [...tab.name].length <= 40 && !/[\u0000-\u001f\u007f-\u009f]/u.test(tab.name)
      && tab.approved === true && (tab.expiresAt === undefined || validIdentity(tab)) ? tab : null);
  if (validInvitation && saved) {
    visitorToken = saved.token; displayName = saved.name; savedVisitor = true;
    ui['display-name'].value = displayName;
    ui['recovery-input'].value = visitorToken;
    ui['join-feedback'].textContent = '已找到此会话的身份记录，正在自动恢复连接…';
  }
} catch { /* Missing storage leaves joining and backup-file recovery available. */ }
// Only the author's unsent text, scoped to this tab and room. Never store an
// invitation credential, received transcript or a submitted message for replay.
try {
  const saved = JSON.parse(window.sessionStorage?.getItem(draftKey) || 'null');
  if (saved?.roomId === roomId && validInvitation && typeof saved.text === 'string' && saved.text.length <= 8000) {
    ui['proposal-text'].value = saved.text;
    ui['character-count'].textContent = `${saved.text.length.toLocaleString('en-US')} / 8,000`;
  }
} catch { /* Private mode or invalid tab storage must not block joining. */ }
function saveDraft() {
  try {
    const text = ui['proposal-text'].value;
    if (text && text.length <= 8000 && roomId) window.sessionStorage?.setItem(draftKey, JSON.stringify({ roomId, text }));
    else window.sessionStorage?.removeItem(draftKey);
  } catch { /* The in-memory composer still retains the unsent draft. */ }
}
function cancelReconnect() {
  if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
  reconnectTimer = null;
}
function scheduleReconnect() {
  if (terminal || invitationReloadPending || !displayName || reconnectTimer !== null) return;
  if (reconnectAttempts >= 8) {
    notice('自动重连未成功。请检查网络，或让分享者确认邀请是否仍有效。草稿已保留。', 'warning'); return;
  }
  const wait = Math.min(1000 * 2 ** reconnectAttempts++, 30000);
  setStatus('连接中断，等待重连', 'warning');
  reconnectTimer = window.setTimeout(() => { reconnectTimer = null; connect(); }, wait);
}
function stopHeartbeat() {
  if (heartbeatTimer !== null) window.clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}
function checkHeartbeat() {
  if (terminal || socket?.readyState !== WebSocket.OPEN) return;
  if (Date.now() - lastActivity > 75000) { detachSocket(); disconnect(); return; }
  send({ type: 'ping' });
}

function nearConversationBottom(distance = 100) {
  return ui.conversation.scrollHeight - ui.conversation.scrollTop
    - ui.conversation.clientHeight < distance;
}

function viewLatestReply() {
  ui.conversation.scrollTop = ui.conversation.scrollHeight;
  ui['new-replies-button'].hidden = true;
}

function setStatus(label, state = 'neutral') {
  ui['connection-label'].textContent = label;
  ui['connection-status'].dataset.state = state;
}

function notice(message, kind = 'info') {
  ui.notice.textContent = message;
  ui.notice.dataset.kind = kind;
  ui.notice.hidden = !message;
}

function emptyState(title, description) {
  ui['empty-title'].textContent = title;
  ui['empty-description'].textContent = description;
}

function canPropose() {
  return admitted && hostOnline && !terminal && socket?.readyState === WebSocket.OPEN;
}

function updateControls() {
  refreshCollaboration();
  desktopBoundary.hidden = !desktopBridge || !canPropose();
  if (!desktopBoundary.hidden) {
    const input = uploadEnabled ? '可粘贴截图或添加文件，附件会上传到分享者的电脑。'
      : desktopUploads && !uploadPolicyKnown ? '正在同步附件设置。' : '当前共享仅开放文字消息。';
    desktopBoundary.textContent = input + `会话定时同步，${hostAgentName} 忙时消息会排队。历史附件和消息署名可能不完整。`;
  }
  if (!canPropose()) hasImportableContent = false;
  ui['import-to-agent'].hidden = !admitted || exportPolicy?.formats.length === 0;
  ui['import-to-agent'].disabled = ui['import-to-agent'].hidden || !hasImportableContent;
  if (!hasImportableContent && ui['agent-import-dialog'].open) ui['agent-import-dialog'].close();
  ui['proposal-text'].disabled = !canPropose();
  ui['send-button'].disabled = !canPropose() || (!ui['proposal-text'].value.trim() && !selectedUploads.length)
    || selectedUploads.some(a => a.status !== 'ready');
  ui['attach-button'].disabled = !canPropose() || !uploadEnabled || selectedUploads.length >= 8;
  ui['attach-button'].title = !canPropose() ? '连接共享会话后可查看附件设置' : uploadEnabled ? '可粘贴截图、选择或拖入文件，单个最大 32 MiB'
    : desktopUploads && !uploadPolicyKnown ? '正在同步附件设置' : '当前共享暂不支持发送附件';
  ui['join-button'].disabled = !validInvitation || terminal || connecting || admitted;
  ui['display-name'].disabled = connecting || admitted || terminal;
  ui['recovery-input'].disabled = connecting || admitted || terminal;
  ui['reconnect-button'].hidden = terminal || connecting || !displayName
    || socket?.readyState === WebSocket.OPEN;
}

// Only these frames stay readable by the relay. Everything else is sealed.
const relayFrames = new Set(['join', 'ping', 'hello', 'import-offer']);
function send(message) {
  if (socket?.readyState !== WebSocket.OPEN) return false;
  try {
    let frame = message;
    if (!relayFrames.has(message.type)) {
      if (!session || session.broken) return false;
      // Use dedicated budgets only when negotiated by both the host and relay.
      const lane = message.type === 'upload-chunk' ? 'upload'
        : message.type === 'transfer-ack' && contentCapabilities.includes('ack-lane') ? 'ack'
        : ['activity-request', 'image-request'].includes(message.type) && contentCapabilities.includes('resource-lane') ? 'resource'
        : 'default';
      frame = session.seal(message, lane);
    }
    socket.send(JSON.stringify(frame));
    return true;
  } catch {
    return false;
  }
}
function endSession() {
  session?.close(); session = null; handshake = null;
  pauseNotices();
  noticeViews.clear();
  finishHistory('连接已断开。');
  historyFailure = ''; latestHistoryFrame = loadedHistory = null;
  exportSnapshot = preparedKey = null;
  exportPolicy = undefined;
  preparingExport?.finish('连接已断开。');
  window.Co2Export?.close();
}
function e2eeFailed() {
  setTerminal('无法建立加密连接。请确认打开的是完整邀请链接（包括 k= 部分），或请分享者发送新邀请。', '加密连接失败', { preserveIdentity: true });
}

function clearConnectionTimer() {
  if (connectTimer !== null) window.clearTimeout(connectTimer);
  connectTimer = null;
}

function markPendingUnknown() {
  pauseUploads();
  for (const proposal of proposals.values()) {
    if (['pending', 'processing'].includes(proposal.status)) {
      proposal.status = 'unknown';
      proposal.message = '连接已中断，尚未确认提交结果。不会自动重发。';
    }
  }
  renderProposals();
}

function detachSocket() {
  pauseUploads();
  clearConnectionTimer();
  stopHeartbeat();
  endSession();
  const previous = socket;
  socket = null;
  if (previous) previous.close();
}

function disconnect(message) {
  taskNotifications?.reset();
  connecting = false;
  admitted = false;
  hostOnline = false;
  pauseNotices();
  images?.pause(); clearRichText();
  ui['agent-status'].hidden = true;
  ui['sync-label'].textContent = receivedSnapshot ? '已暂停 · 显示上次同步内容' : '尚未同步';
  setStatus('连接已断开', 'warning');
  ui['member-title'].textContent = '连接已断开';
  notice(message || '连接已断开，正在尝试恢复原准入；凭据失效时需分享者确认。已有消息不会自动重发。', 'warning');
  ui['member-description'].textContent = '重连时核对个人恢复凭据，未获准的访问仍需分享者确认。';
  markPendingUnknown();
  updateControls();
  scheduleReconnect();
}

function renderUploads() {
  const list = ui['compose-attachments'];
  list.hidden = selectedUploads.length === 0;
  const rows = [];
  for (const item of selectedUploads) {
    if (!item.row) createUploadCard(item);
    const { row, statusNode: status } = item;
    row.dataset.status = item.status;
    status.textContent = item.status === 'ready' ? '已上传' : item.status === 'failed' ? '上传失败，请重新添加'
      : item.status === 'queued' ? '等待上传' : `上传中 ${Math.floor(item.received / (item.file.size || 1) * 100)}%`;
    rows.push(row);
  }
  if (list.children.length !== rows.length || rows.some((row, index) => list.children[index] !== row)) list.replaceChildren(...rows);
}
function createUploadCard(item) {
  const dot = item.file.name.lastIndexOf('.');
  const ext = dot > 0 ? item.file.name.slice(dot + 1).toLowerCase() : '';
  const family = ['doc', 'docx'].includes(ext) ? 'word' : ['xls', 'xlsx', 'csv', 'tsv'].includes(ext) ? 'spreadsheet'
    : ['ppt', 'pptx'].includes(ext) ? 'presentation' : ext === 'pdf' ? 'pdf'
      : ['mp4', 'mov', 'webm', 'mp3', 'wav', 'm4a', 'ogg', 'flac'].includes(ext) ? 'media' : 'text';
  const row = document.createElement('div'); row.className = 'compose-attachment'; row.title = item.file.name;
  row.dataset.preview = 'none'; row.dataset.family = family;
  const preview = document.createElement('div'); preview.className = 'compose-attachment-preview'; preview.setAttribute('aria-hidden', 'true');
  const footer = document.createElement('div'); footer.className = 'compose-attachment-footer';
  const icon = document.createElement('span'); icon.className = 'compose-file-icon'; icon.setAttribute('aria-hidden', 'true');
  icon.textContent = /^[a-z0-9]{1,5}$/.test(ext) ? ext.toUpperCase() : 'FILE';
  const name = document.createElement('span'); name.className = 'compose-attachment-name'; name.textContent = item.file.name;
  const status = document.createElement('span'); status.className = 'compose-attachment-status';
  const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'compose-attachment-remove';
  remove.textContent = '×'; remove.setAttribute('aria-label', `移除 ${item.file.name}`);
  remove.addEventListener('click', () => {
    const index = selectedUploads.indexOf(item); if (index < 0) return;
    selectedUploads.splice(index, 1); disposeUploadPreview(item);
    if (canPropose()) send({ type: 'upload-cancel', uploadId: item.id });
    uploadWaiters.get(item.id)?.reject(new Error('已移除'));
    renderUploads(); updateControls();
  });
  footer.append(icon, name); row.append(preview, footer, status, remove);
  Object.assign(item, { row, statusNode: status, preview, previewCleanups: [] });
  void prepareUploadPreview(item, ext);
}
function disposeUploadPreview(item) {
  item.previewDisposed = true;
  for (const cleanup of item.previewCleanups ?? []) { try { cleanup(); } catch { /* Thumbnail cleanup cannot change upload authorization. */ } }
  item.previewCleanups = [];
  item.preview?.replaceChildren();
  if (item.row) item.row.dataset.preview = 'none';
}
async function prepareUploadPreview(item, ext) {
  const current = () => !item.previewDisposed && selectedUploads.includes(item);
  const fallback = () => { if (current()) { item.preview.replaceChildren(); item.row.dataset.preview = 'none'; } };
  try {
    if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif', 'heic', 'heif', 'mp4', 'mov', 'webm'].includes(ext)) {
      const video = ['mp4', 'mov', 'webm'].includes(ext), media = document.createElement(video ? 'video' : 'img');
      const url = URL.createObjectURL(item.file); item.previewCleanups.push(() => { if (video) { media.pause(); media.removeAttribute('src'); media.load(); } URL.revokeObjectURL(url); });
      media.addEventListener('error', fallback);
      media.addEventListener(video ? 'loadeddata' : 'load', () => { if (current()) item.row.dataset.preview = video ? 'video' : 'image'; });
      if (video) { media.muted = true; media.playsInline = true; media.preload = 'metadata'; }
      else media.alt = item.file.name;
      item.preview.append(media); media.src = url;
      // Keep the preview in layout while the browser decodes its first frame.
      item.row.dataset.preview = video ? 'video' : 'image';
      return;
    }
    if (['pdf', 'docx', 'pptx', 'xlsx'].includes(ext) && item.file.size <= 4*1024*1024 && documentThumbnailCount < 2) {
      documentThumbnailCount++;
      item.previewCleanups.push(() => { documentThumbnailCount--; });
      const bytes = new Uint8Array(await item.file.arrayBuffer()); if (!current()) return;
      const load = window.co2PreviewLoader || (() => import('/vendor/previews.mjs')), api = await load(); if (!current()) return;
      const box = document.createElement('div'); box.className = 'file-rich-preview compose-attachment-document'; item.preview.append(box);
      const result = await api.mountPreview({ container: box, bytes, name: item.file.name, kind: ext, isCurrent: current });
      if (!current()) { result?.dispose?.(); return; }
      item.previewCleanups.push(() => result?.dispose?.()); item.row.dataset.preview = 'document'; return;
    }
    if (['txt', 'md', 'markdown', 'log', 'json', 'jsonl', 'ndjson', 'csv', 'tsv', 'yaml', 'yml', 'xml', 'html', 'css', 'js', 'mjs', 'ts', 'tsx', 'jsx', 'py', 'go', 'rs', 'swift', 'dart', 'java', 'c', 'h', 'cpp', 'sh', 'sql', 'toml', 'diff', 'patch'].includes(ext)) {
      const bytes = await item.file.slice(0, 4096).arrayBuffer(); if (!current()) return;
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (!text.trim() || /[\u0000-\u0008\u000b\u000e-\u001f]/.test(text)) return;
      const pre = document.createElement('pre'); pre.className = 'compose-attachment-text'; pre.textContent = text;
      item.preview.append(pre); item.row.dataset.preview = 'text';
    }
  } catch { fallback(); disposeUploadPreview(item); }
}
function pauseUploads() {
  uploadEnabled = false; uploadPolicyKnown = false; uploadGeneration++;
  for (const waiter of uploadWaiters.values()) waiter.reject(new Error('连接已中断'));
  for (const item of selectedUploads) { item.status = 'failed'; disposeUploadPreview(item); }
  renderUploads();
}
function uploadRequest(item, message, expected) {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => finish(new Error('上传超时')), 30000);
    function finish(error, payload) {
      window.clearTimeout(timer); uploadWaiters.delete(item.id);
      error ? reject(error) : resolve(payload);
    }
    uploadWaiters.set(item.id, { expected, resolve: payload => finish(null, payload), reject: error => finish(error) });
    if (!send(message)) finish(new Error('无法上传'));
  });
}
async function drainUploads() {
  if (uploadRunning) return;
  uploadRunning = true;
  try {
    for (;;) {
      const item = selectedUploads.find(a => a.status === 'queued');
      if (!item || !canPropose() || !uploadEnabled) break;
      const generation = uploadGeneration;
      const current = () => generation === uploadGeneration && selectedUploads.includes(item) && canPropose() && uploadEnabled;
      item.status = 'uploading'; renderUploads(); updateControls();
      try {
        await uploadRequest(item, { type: 'upload-start', uploadId: item.id, name: item.file.name, size: item.file.size }, { status: 'uploading', index: 0 });
        let index = 0;
        for (let offset = 0; offset < item.file.size; offset += uploadChunkBytes) {
          if (!current()) throw new Error('上传已中止');
          const bytes = new Uint8Array(await item.file.slice(offset, offset + uploadChunkBytes).arrayBuffer());
          if (!current()) throw new Error('上传已中止');
          const data = btoa(String.fromCharCode(...bytes));
          await uploadRequest(item, { type: 'upload-chunk', uploadId: item.id, index, data }, { status: 'uploading', index: ++index });
          item.received = offset + bytes.length; renderUploads();
        }
        if (!current()) throw new Error('上传已中止');
        await uploadRequest(item, { type: 'upload-finish', uploadId: item.id }, { status: 'ready', index });
        if (current()) item.status = 'ready';
      } catch (error) {
        item.status = 'failed';
        if (current()) { send({ type: 'upload-cancel', uploadId: item.id }); proposalFeedback(`附件上传未完成：${error.message || '请移除后重新添加。'}`, true); }
      }
      renderUploads(); updateControls();
    }
  } finally { uploadRunning = false; }
}
function addUploadFiles(files) {
  if (!canPropose() || !uploadEnabled) return;
  for (const file of Array.from(files ?? [])) {
    if (selectedUploads.length >= 8 || file.size > uploadLimit
      || selectedUploads.reduce((n,a) => n+a.file.size, 0)+file.size > 64*1024*1024
      || file.name.length > 240 || /[\x00-\x1f\x7f-\x9f/\\]/.test(file.name)) {
      proposalFeedback('每条消息最多 8 个文件，单个文件最多 32 MiB，合计最多 64 MiB。', true); continue;
    }
    selectedUploads.push({ id: requestId(), file, status: 'queued', received: 0 });
  }
  renderUploads(); updateControls(); void drainUploads();
}

function setTerminal(message, label, { preserveIdentity = false } = {}) {
  taskNotifications?.reset();
  if (!preserveIdentity) forgetIdentity();
  terminal = true;
  cancelReconnect(); stopHeartbeat();
  connecting = false;
  admitted = false;
  hostOnline = false;
  if (visitProofKey) {
    try { window.sessionStorage?.removeItem(visitProofKey); } catch {}
    visitProofKey = visitProof = undefined;
  }
  inviteToken = '';
  roomId = '';
  e2eeKey = '';
  detachSocket();
  ui.messages.replaceChildren();
  pendingNodes = [];
  images?.clear(); clearRichText(); contentCapabilities = [];
  assistantTexts.clear();
  messageFolds.clear(); workFolds.clear();
  ui['new-replies-button'].hidden = true;
  ui['empty-state'].hidden = false;
  ui['thread-title'].textContent = '会话访问已结束';
  ui['agent-status'].hidden = true;
  ui['history-note'].hidden = true;
  ui['history-status'].hidden = true;
  ui['history-status'].textContent = '';
  ui['sync-label'].textContent = '访问已结束';
  emptyState(label, message);
  setStatus(label, 'warning');
  ui['member-title'].textContent = label;
  notice(message, 'warning');
  ui['member-description'].textContent = message;
  markPendingUnknown();
  proposalFeedback('访问已结束，旧建议不会自动重发。', true);
  updateControls();
}

function useRecoveredInvitation(next, request) {
  if (invitationReloadPending) return;
  cancelReconnect(); detachSocket(); taskNotifications?.reset();
  forgetIdentity();
  roomId = next.roomId; inviteToken = next.inviteToken; scopeId = next.scopeId; e2eeKey = next.key;
  recoveredInvitationPending = true;
  validInvitation = isValidInvitation(roomId, inviteToken, e2eeKey);
  terminal = false; connecting = false; admitted = false; hostOnline = false;
  savedVisitor = false; joiningByLink = false; visitorToken = request.visitorToken; displayName = request.name;
  lastRevision = null; receivedSnapshot = false; policyKnown = false; requireApproval = true; desktopBridge = false;
  reconnectAttempts = 0;
  // A new grant starts a fresh conversation connection, never a replay queue.
  knownUserIds.clear(); pendingNodes = []; desktopReceiptRows = [];
  proposals.clear(); selectedUploads.length = 0; renderUploads(); renderProposals(); ui.messages.replaceChildren(); images?.clear(); clearRichText(); contentCapabilities = []; assistantTexts.clear(); messageFolds.clear(); workFolds.clear();
  ui['proposal-text'].value = ''; saveDraft(); resizeComposer();
  ui['proposal-feedback'].textContent = ''; ui['history-note'].hidden = true; ui['new-replies-button'].hidden = true;
  ui['history-status'].hidden = true; ui['history-status'].textContent = '';
  ui['empty-state'].hidden = false; ui['thread-title'].textContent = '共享会话';
  ui['display-name'].value = displayName; ui['recovery-input'].value = '';
  emptyState('邀请已更新', '正在连接，完成准入和同步后即可协作。');
  connect();
}

function userMessageBody(text, item) {
  let body;
  if (item.presentation?.kind === 'question_reply' && Array.isArray(item.presentation.replies)) {
    body = document.createElement('div'); body.className = 'message-body question-replies';
    for (const reply of item.presentation.replies.slice(0, 64)) {
      if (typeof reply?.question !== 'string' || typeof reply?.answer !== 'string') continue;
      const pair = document.createElement('div'); pair.className = 'question-reply';
      const question = document.createElement('div'); question.className = 'question-reply-question';
      question.textContent = reply.question; question.title = reply.question;
      const answer = document.createElement('div'); answer.className = 'question-reply-answer'; answer.textContent = reply.answer;
      pair.append(question, answer); body.append(pair);
    }
    if (!body.children.length) body = null;
  }
  if (!body) {
    body = document.createElement('div'); body.className = 'message-body';
    if (window.renderMarkdown) {
      body.className += ' markdown';
      // Structured attachments already appear above the bubble. Suppress only
      // duplicate Markdown placeholders; user text never grants a file read.
      window.renderMarkdown(body, item.text, { renderImage: (_parent, index) => item.attachmentImageIndices?.includes(index) === true });
    } else body.textContent = item.text;
  }
  body.id = `message-body-${++presentationSerial}`;
  text.append(body);
  if (item.text.length < 300 && item.text.split('\n').length <= 20) return;
  const ellipsis = document.createElement('div'); ellipsis.className = 'message-ellipsis'; ellipsis.textContent = '…';
  const toggle = document.createElement('button'); toggle.type = 'button'; toggle.className = 'message-fold-toggle';
  toggle.setAttribute('aria-controls', body.id);
  text.append(ellipsis, toggle);
  let collapsible = false;
  const draw = () => {
    const expanded = messageFolds.get(item.id) === true;
    text.dataset.collapsed = String(collapsible && !expanded);
    ellipsis.hidden = !collapsible || expanded; toggle.hidden = !collapsible;
    toggle.textContent = expanded ? '收起 ⌃' : '显示更多 ⌄';
    toggle.setAttribute('aria-expanded', String(expanded || !collapsible));
  };
  const fit = () => {
    const lineHeight = parseFloat(window.getComputedStyle?.(body).lineHeight) || 27.2;
    let height = lineHeight * 20;
    collapsible = typeof body.getBoundingClientRect === 'function'
      ? body.scrollHeight > height + 1 : item.text.split('\n').length > 20 || item.text.length > 1600;
    if (collapsible && body.getBoundingClientRect) {
      const top = body.getBoundingClientRect().top;
      // Keep a code block crossing the fold boundary intact.
      for (const code of body.querySelectorAll('pre')) {
        const box = code.getBoundingClientRect(), start = box.top - top, end = box.bottom - top;
        if (start < height && end > height) { height = end; break; }
      }
      // End at a complete visible line rather than slicing a glyph or list row.
      if (document.createTreeWalker && document.createRange) {
        const walker = document.createTreeWalker(body, 4), range = document.createRange();
        let node, bottom = 0, count = 0;
        while ((node = walker.nextNode()) && count++ < 1000) {
          range.selectNodeContents(node);
          for (const box of range.getClientRects()) if (box.height && box.bottom - top <= height + .5) bottom = Math.max(bottom, box.bottom - top);
        }
        if (bottom > 0) height = Math.ceil(bottom);
      }
    }
    body.style.setProperty('--message-fold-height', `${height}px`); draw();
  };
  toggle.addEventListener('click', () => { messageFolds.set(item.id, messageFolds.get(item.id) !== true); draw(); });
  fitMessageFolds.push(fit); fit();
}

function planExecutionPreview(item, parent) {
  const plan = item.presentation?.kind === 'plan_execution' && item.presentation.plan;
  if (typeof plan !== 'string' || !plan.trim()) return;
  const card = document.createElement('section'); card.className = 'plan-execution-card';
  card.dataset.planFor = item.id;
  card.setAttribute('aria-label', '执行的计划');
  const caption = document.createElement('div'); caption.className = 'plan-card-caption'; caption.textContent = '☼  计划';
  const body = document.createElement('div'); body.className = 'plan-card-body markdown'; body.id = `plan-body-${++presentationSerial}`;
  if (window.renderMarkdown) window.renderMarkdown(body, plan); else body.textContent = plan;
  const toggle = document.createElement('button'); toggle.type = 'button'; toggle.className = 'plan-card-toggle';
  toggle.setAttribute('aria-controls', body.id);
  const key = `plan:${item.id}`;
  const draw = () => { const expanded = messageFolds.get(key) === true; card.dataset.expanded = String(expanded);
    toggle.setAttribute('aria-expanded', String(expanded)); toggle.textContent = expanded ? '收起计划 ⌃' : '展开计划 ⌄'; };
  toggle.addEventListener('click', () => { messageFolds.set(key, messageFolds.get(key) !== true); draw(); });
  draw(); card.append(caption, body, toggle); parent.append(card);
}

function messageTime(item) {
  return Number.isFinite(item.createdAt) && item.createdAt >= 946684800000 && item.createdAt <= Date.now() + 86400000
    ? new Date(item.createdAt) : null;
}

function appendDaySeparator(item, parent, previousDay) {
  const time = messageTime(item);
  if (!time) return previousDay;
  const day = `${time.getFullYear()}-${time.getMonth()}-${time.getDate()}`;
  if (day === previousDay) return day;
  const today = new Date(), yesterday = new Date(); yesterday.setDate(today.getDate() - 1);
  const sameDay = value => value.getFullYear() === time.getFullYear() && value.getMonth() === time.getMonth() && value.getDate() === time.getDate();
  const date = sameDay(today) ? '今天' : sameDay(yesterday) ? '昨天' : `${time.getFullYear()}/${time.getMonth() + 1}/${time.getDate()}`;
  const label = document.createElement('div'); label.className = 'conversation-day';
  label.textContent = `${date} ${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`;
  parent.append(label); return day;
}

function renderMessage(item, parent) {
  const article = document.createElement('article');
  article.dataset.messageId = item.id;
  if (item.role === 'activity') {
    article.className = 'message message-activity'; article.dataset.kind = item.kind;
    if (contentCapabilities.includes('activity-details')) images?.render([{ id: item.detailId, name: item.text, kind: 'activity', activityKind: item.kind,
      status: item.status, summary: item.summary, invalidChanges: item.invalidChanges, preview: item.preview }], article);
    parent.append(article); return;
  }
  const author = item.author;
  if (item.role === 'user') planExecutionPreview(item, parent);
  const kind = item.role === 'user' && ['host', 'guest'].includes(author?.kind) ? author.kind : 'unknown';
  article.className = `message message-${item.role} message-${kind}`;
  if (item.phase === 'commentary' || item.phase === 'final_answer') article.dataset.phase = item.phase;
  const label = document.createElement('div'); label.className = 'message-author';
  if (item.role === 'user' && kind === 'unknown') label.className += ' message-author-unknown';
  const name = typeof author?.name === 'string' ? [...author.name].slice(0, 40).join('') : '';
  if (item.role === 'user' && kind === 'unknown' && name !== '作者待确认') label.className += ' message-author-historical';
  label.textContent = item.role === 'assistant' ? hostAgentName
    : name && kind !== 'unknown' ? `${name} · ${kind === 'host' ? '分享者' : '协作者'}`
    : name === '作者待确认' ? (desktopBridge ? `${hostAgentName} 未提供作者信息` : name) : '历史消息 · 作者未知';
  const text = document.createElement('div'); text.className = 'message-text';
  if (item.role === 'user') userMessageBody(text, item);
  else if (window.renderMarkdown) {
    text.className += ' markdown';
    let sourceUnavailable = false;
    window.renderMarkdown(text, item.text, { renderImage(parent, index) {
      const ref = item.images?.find(image => image.syntax !== 'link' && image.index === index);
      if (!images || !ref) return false;
      return images.render([ref], parent, { inline: true }) > 0;
    }, renderFile(parent, index, syntax, context) {
      const image = syntax === 'link' && item.images?.find(image => image.syntax === 'link' && image.linkIndex === index);
      if (image) return !!images?.render([image], parent, { inline: true, link: true });
      const preview = item.previews?.find(file => file.index === index && file.syntax === syntax);
      if (preview && window.Co2Previews) {
        if (!preview.id && preview.preview === 'source') {
          const label = document.createElement('span');
          label.className = 'source-disabled';
          label.textContent = (preview.label || preview.name) + (preview.line ? '（第 ' + preview.line + ' 行）' : '');
          label.title = '本次共享未开放源码';
          sourceUnavailable = true;
          parent.append(label); return true;
        }
        return !!images?.render([preview], parent, { inline: true });
      }
      const ref = item.files?.find(file => file.index === index && file.syntax === syntax);
      const card = syntax === 'link' && context?.standalone === true
        && (ref?.kind === 'download' || /\.(?:pdf|docx?|xlsx?|pptx?|csv|tsv|md|markdown|txt|json)$/i.test(ref?.name ?? ''));
      return !!(images && ref && images.render([ref], parent, { inline: true, card }));
    } });
    if (sourceUnavailable) {
      const note = document.createElement('div'); note.className = 'source-access-note';
      note.textContent = '本次共享未开放源码'; text.append(note);
    }
    enhanceRichText(text);
  } else text.textContent = item.text;
  article.append(label, text);
  if (item.role === 'user' && ['chatgpt', 'cross_chat'].includes(item.source?.kind)) {
    const source = document.createElement('div'); source.className = 'message-source';
    source.textContent = item.source.kind === 'chatgpt' ? '由 ChatGPT 从另一个聊天发送' : '从另一个聊天发送'; article.append(source);
  }
  const time = item.role === 'user' && messageTime(item);
  if (time) { const timestamp = document.createElement('div'); timestamp.className = 'message-timestamp';
    timestamp.textContent = `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`; article.append(timestamp); }
  images?.render([...(item.role === 'assistant' && window.renderMarkdown ? [] : item.images ?? []), ...(item.files ?? []).filter(file => item.role !== 'assistant' || !window.renderMarkdown || file.syntax === undefined)], article, { attachment: item.role === 'user' });
  parent.append(article);
}

const nativeStatus = {
  failed: '失败', interrupted: '已中断', paused: '已暂停 · 待核查',
  retrying: '正在重试', waitingForInput: '等待分享方答复',
};
function finishedTurnLabel({ turnDurationMs, turnStatus }, fallback = '') {
  let label = fallback;
  if (Number.isFinite(turnDurationMs) && turnDurationMs >= 0) {
    const seconds = Math.floor(turnDurationMs / 1000);
    const time = seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
    label = `用时 ${time}`;
  }
  if (Object.hasOwn(nativeStatus, turnStatus)) return [label, nativeStatus[turnStatus]].filter(Boolean).join(' · ');
  return label;
}

// Pages belong to one sealed snapshot reference and version. Keep only views
// still present in the transcript. Never splice a late page into a new notice.
function cancelNoticeRead(view) {
  window.clearTimeout(view.timer);
  view.request = null;
}
function pauseNotices() {
  for (const [key, view] of noticeViews) {
    if (view.request) view.unavailable = true;
    cancelNoticeRead(view);
    if (view.live) {
      view.heading?.remove(); view.body?.remove(); noticeViews.delete(key);
    } else view.draw?.();
  }
}
function readNoticePage(view) {
  const { ref, version } = view.notice;
  view.request = requestId();
  if (noticeViews.get(view.notice.turnId) === view && canPropose()
      && send({ type: 'notice-request', requestId: view.request, ref, version, offset: view.text.length, limit: 20000 })) {
    view.timer = window.setTimeout(() => {
      cancelNoticeRead(view); view.unavailable = true; view.draw();
    }, 15000);
  } else {
    cancelNoticeRead(view); view.unavailable = true;
  }
}
function receiveNoticePage(page) {
  if (!page.requestId || !canPropose()) return;
  const view = [...noticeViews.values()].find(candidate => candidate.request === page.requestId);
  if (!view) return;
  cancelNoticeRead(view);
  const { ref, version, totalChars } = view.notice;
  if (page.type !== 'notice-page' || page.ref !== ref || page.version !== version || page.totalChars !== totalChars
      || page.offset !== view.text.length || typeof page.text !== 'string' || !page.text.length
      || page.text.length > 20000 || page.offset + page.text.length > totalChars) {
    view.unavailable = true;
  } else {
    view.text += page.text;
    if (view.text.length < totalChars) readNoticePage(view);
  }
  view.draw();
}

function noticePreview(text) {
  if (text.length <= 80 && text.split('\n', 4).length <= 3) return text;
  const prefix = text.slice(0, 80).replace(/[\ud800-\udbff]$/, '');
  const sentence = prefix.match(/^.*?(?:[。！？]|[.!?](?=\s)|\n)/s);
  return sentence?.[0].trim() || prefix + '…';
}
function renderNoticeBody(view) {
  const { text, retryAt, ref, version, totalChars, truncated } = view.notice;
  const preview = noticePreview(text);
  const paged = Number.isSafeInteger(totalChars) && totalChars > text.length && totalChars <= 65536
    && /^[a-f0-9]{64}$/.test(ref) && /^[a-f0-9]{64}$/.test(version) && contentCapabilities.includes('notice-pages');
  const body = document.createElement('div'); body.className = 'turn-reason'; body.dataset.kind = view.notice.kind;
  const message = document.createElement('div'); message.id = `turn-reason-${++presentationSerial}`;
  const detail = document.createElement('div'); detail.className = 'turn-reason-detail'; detail.setAttribute('role', 'status');
  const toggle = document.createElement('button'); toggle.type = 'button'; toggle.className = 'turn-reason-toggle';
  toggle.setAttribute('aria-controls', message.id);
  view.draw = () => {
    message.textContent = view.expanded ? view.text : preview;
    if (retryAt && !message.textContent.includes(retryAt)) message.textContent += (message.textContent ? '\n' : '') + '重试时间 · ' + retryAt;
    const missing = paged && view.text.length < totalChars;
    detail.textContent = view.request ? '正在加载…' : view.unavailable || (missing && !canPropose()) ? '暂时无法加载完整提示'
      : truncated || !paged && totalChars > text.length ? '提示已截断' : '';
    toggle.disabled = !view.expanded && missing && !canPropose() && preview === text;
    toggle.setAttribute('aria-expanded', String(!!view.expanded));
    toggle.textContent = view.expanded ? '收起提示' : '展开完整提示';
  };
  toggle.addEventListener('click', () => {
    view.expanded = !view.expanded;
    view.unavailable = false;
    if (!view.expanded) cancelNoticeRead(view);
    else if (paged && view.text.length < totalChars) readNoticePage(view);
    view.draw();
  });
  body.append(message, detail);
  if (paged || preview !== text) { view.toggle = toggle; body.append(toggle); }
  view.draw();
  return body;
}

function prepareNotices(notices, turnMetadata) {
  const before = new Map(), views = new Map();
  let current;
  for (const signal of notices) {
    if (!signal || signal.itemId || !Object.hasOwn(nativeStatus, signal.kind)) continue;
    const { kind, turnId, beforeTurnId, ref, version, totalChars, truncated } = signal;
    if (views.has(turnId) || turnId !== undefined && !/^[a-f0-9]{64}$/.test(turnId)) continue;
    const metadata = turnMetadata.get(turnId);
    if (turnId && !metadata && !signal.empty) continue;
    if (beforeTurnId !== undefined && !turnMetadata.has(beforeTurnId)) continue;
    const live = !turnId || ['waitingForInput', 'retrying'].includes(signal.kind)
      || signal.kind === 'paused' && metadata?.turnStatus === 'running';
    if (!hostOnline && live) continue;
    if (live) current = signal.kind;
    const notice = { kind, turnId, ref, version, totalChars, truncated, text: typeof signal.text === 'string' ? signal.text : '',
      retryAt: typeof signal.retryAt === 'string' ? signal.retryAt : '' };
    const previous = noticeViews.get(turnId);
    const identity = JSON.stringify([notice, contentCapabilities.includes('notice-pages')]);
    const view = previous?.identity === identity ? previous : { identity, notice, text: notice.text };
    view.live = live;
    views.set(turnId, view);
    if (metadata) metadata.view = view;
    else {
      if (!before.has(beforeTurnId)) before.set(beforeTurnId, []);
      before.get(beforeTurnId).push(view);
    }
  }
  for (const [key, view] of noticeViews) if (views.get(key) !== view) cancelNoticeRead(view);
  noticeViews = views;
  return { current, before };
}

function renderTranscript(items, parent, notices, status) {
  const turnMetadata = new Map(), seenWork = new Set(), pendingReplies = new Set(), responses = new Set();
  for (const item of items) {
    if (!/^[a-f0-9]{64}$/.test(item.turnId ?? '')) continue;
    const metadata = turnMetadata.get(item.turnId) ?? {};
    if (item.turnStatus) metadata.turnStatus = item.turnStatus;
    if (Number.isFinite(item.turnDurationMs)) metadata.turnDurationMs = item.turnDurationMs;
    metadata.lastItem = item;
    turnMetadata.set(item.turnId, metadata);
    if (item.role === 'user' && (seenWork.has(item.turnId) || item.presentation?.kind === 'question_reply'
        || ['chatgpt', 'cross_chat'].includes(item.source?.kind))) pendingReplies.add(item.turnId);
    if (item.role === 'assistant') {
      // A response to an explicit mid-turn answer belongs beside that answer,
      // even when the earlier execution history was collapsed.
      if (pendingReplies.delete(item.turnId)) responses.add(item);
      seenWork.add(item.turnId);
    } else if (item.role === 'activity') seenWork.add(item.turnId);
  }
  const foldable = item => /^[a-f0-9]{64}$/.test(item.turnId ?? '') && (item.role === 'activity' && !['diff', 'plan'].includes(item.kind)
    || item.role === 'assistant' && item.phase === 'commentary' && !responses.has(item) && !item.images?.length && !item.files?.length && !item.previews?.length);
  const groups = new Map();
  for (const item of items) if (foldable(item)) {
    let group = groups.get(item.turnId);
    if (!group) { group = { items: [], segments: [], toggle: null }; groups.set(item.turnId, group); }
    group.items.push(item);
  }
  const { current, before } = prepareNotices(notices, turnMetadata);
  function renderStatus(metadata, view) {
    const label = finishedTurnLabel({ turnDurationMs: metadata?.turnDurationMs, turnStatus: view?.notice.kind ?? metadata?.turnStatus });
    if (!label) return;
    const heading = document.createElement('div'); heading.className = 'turn-duration';
    heading.textContent = label; parent.append(heading);
    if (!view) return;
    view.heading = heading;
    const { text, retryAt, ref } = view.notice;
    if (text || retryAt || ref) {
      view.body = renderNoticeBody(view); parent.append(view.body);
    }
  }
  function renderTurnEnd(item) {
    const metadata = turnMetadata.get(item.turnId);
    if (metadata?.lastItem === item && (metadata.view || metadata.turnStatus !== 'running' && !groups.has(item.turnId))) {
      renderStatus(metadata, metadata.view);
    }
  }
  let previousDay = null;
  for (let index = 0; index < items.length;) {
    const first = items[index];
    if (first.turnId && before.has(first.turnId)) {
      for (const view of before.get(first.turnId)) renderStatus(null, view);
      before.delete(first.turnId);
    }
    previousDay = appendDaySeparator(first, parent, previousDay);
    if (!foldable(first)) {
      renderMessage(first, parent);
      renderTurnEnd(first);
      index++;
      continue;
    }
    const group = groups.get(first.turnId), key = first.turnId;
    const segment = [];
    while (index < items.length && items[index].turnId === key && foldable(items[index])) segment.push(items[index++]);
    const body = document.createElement('div'); body.className = 'work-content'; body.id = `work-content-${++presentationSerial}`;
    group.segments.push({ body, items: segment, rendered: false });
    if (!group.toggle) {
      const metadata = turnMetadata.get(key) ?? {};
      const running = metadata.turnStatus === 'running';
      group.expanded = workFolds.has(key) ? workFolds.get(key) : running;
      const section = document.createElement('section'); section.className = 'work-group'; section.dataset.running = String(running);
      const toggle = document.createElement('button'); toggle.type = 'button'; toggle.className = 'work-summary'; group.toggle = toggle;
      toggle.textContent = running ? '活动' : metadata.view ? '执行过程' : finishedTurnLabel(metadata, '执行过程');
      const chevron = document.createElement('span'); chevron.className = 'work-chevron'; chevron.textContent = '›'; chevron.setAttribute('aria-hidden', 'true'); toggle.append(chevron);
      group.draw = () => {
        toggle.setAttribute('aria-expanded', String(!!group.expanded));
        toggle.setAttribute('aria-controls', group.segments.map(part => part.body.id).join(' '));
        for (const part of group.segments) {
          part.body.hidden = !group.expanded;
          if (group.expanded && !part.rendered) { part.rendered = true; for (const item of part.items) renderMessage(item, part.body); }
        }
      };
      toggle.addEventListener('click', () => { group.expanded = !group.expanded; workFolds.set(key, group.expanded); group.draw(); images?.mounted(); });
      section.append(toggle, body); parent.append(section);
    } else { body.className += ' work-continuation'; parent.append(body); }
    group.draw();
    renderTurnEnd(segment.at(-1));
  }
  // A session-level signal is not a new turn. Its bare status is already
  // in the header, while an explanation still belongs below the transcript.
  let last = turnMetadata.get(items.at(-1)?.turnId)?.view;
  for (const view of before.get(undefined) ?? []) {
    const { turnId, text, retryAt, ref } = view.notice;
    if (turnId) last = view;
    if (turnId || text || retryAt || ref || !items.length && !last) renderStatus(null, view);
  }
  for (const key of workFolds.keys()) if (!groups.has(key)) workFolds.delete(key);
  const messageIds = new Set(items.filter(item => item.role === 'user').map(item => item.id));
  for (const id of messageFolds.keys()) if (!messageIds.has(id.startsWith('plan:') ? id.slice(5) : id)) messageFolds.delete(id);
  return current ?? (status === 'idle' && last?.notice.kind === 'paused' ? 'paused' : undefined);
}

function transcriptBlocks(root) {
  const blocks = new Map();
  for (const row of root.querySelectorAll('[data-message-id], [data-plan-for]')) {
    const id = row.dataset.messageId ?? row.dataset.planFor;
    row.querySelectorAll('.code-block').forEach((block, index) => {
      blocks.set(JSON.stringify([id, row.className, index]), block);
    });
  }
  return blocks;
}

// Resolve each end independently so backward and cross-message selections
// survive both streamed appends and rows moving in the history window.
function captureTranscriptSelection() {
  const selection = document.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return;
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  if (!ui.messages.contains(anchorNode) || !ui.messages.contains(focusNode)) return;
  function endpoint(node, offset) {
    let row = node;
    const path = [];
    while (row !== ui.messages && !row.dataset?.messageId && !row.dataset?.planFor) {
      path.push([...row.parentNode.childNodes].indexOf(row));
      row = row.parentNode;
    }
    if (row === ui.messages) return;
    return rows => {
      if (ui.messages.contains(node)) return node;
      let target = rows.find(next => next.dataset.messageId === row.dataset.messageId
        && next.dataset.planFor === row.dataset.planFor && next.className === row.className);
      for (let i = path.length - 1; i >= 0; i--) target = target?.childNodes[path[i]];
      if (!target || target.nodeName !== node.nodeName || target.nodeType !== node.nodeType) return;
      if (node.nodeType === 3) return target.textContent.startsWith(node.textContent) ? target : null;
      if (target.childNodes.length >= offset && target.textContent === node.textContent) return target;
    };
  }
  const anchor = endpoint(anchorNode, anchorOffset), focus = endpoint(focusNode, focusOffset);
  if (!anchor || !focus) return;
  const selectedText = selection.toString();
  return () => {
    const rows = [...ui.messages.querySelectorAll('[data-message-id], [data-plan-for]')];
    const start = anchor(rows), end = focus(rows);
    if (start && end) selection.setBaseAndExtent(start, anchorOffset, end, focusOffset);
    // A rewrite between unchanged endpoints must not silently change a copy.
    if (!start || !end || selection.toString() !== selectedText) selection.removeAllRanges();
  };
}

function replaceTranscript(content) {
  pendingNodes = [];
  const previous = transcriptBlocks(ui.messages);
  const visuals = window.Co2Previews?.retained(ui.messages, content) ?? [];
  if (!previous.size && !visuals.length) { ui.messages.replaceChildren(content); return; }
  const next = transcriptBlocks(content);
  const active = document.activeElement;
  const { anchorNode, focusNode } = document.getSelection();
  const retained = [];
  for (const [key, block] of previous) {
    const target = next.get(key);
    if (!target) continue;
    const pre = block.firstElementChild, code = pre.firstElementChild;
    const { scrollLeft, scrollTop } = pre;
    const focused = block.contains(active);
    const selected = pre.contains(anchorNode) || pre.contains(focusNode);
    if (!scrollLeft && !scrollTop && !focused && !selected) continue;
    const nextCode = target.firstElementChild.firstElementChild;
    const before = code.textContent, after = nextCode.textContent;
    if (code.className !== nextCode.className || !after.startsWith(before)) continue;
    retained.push({ block, target, pre, code, suffix: after.slice(before.length), focused, scrollLeft, scrollTop });
  }
  if (!retained.length && !visuals.length) { ui.messages.replaceChildren(content); return; }
  // Both trees must be connected for moveBefore to preserve native gestures.
  const pinned = visuals.length ? window.Co2Previews.keepFrames(ui.messages, content, visuals) : null;
  const rows = pinned?.obsolete ?? [...ui.messages.children];
  if (!pinned) ui.messages.append(content);
  for (const { block, target, code, suffix } of pinned ? retained : [...retained, ...visuals]) {
    if (suffix) {
      // Append without replacing the text nodes at the ends of a selection.
      code.append(document.createTextNode(suffix));
      delete code.dataset.enhanced;
    }
    if (target.parentNode.moveBefore) target.parentNode.moveBefore(block, target);
    else target.parentNode.insertBefore(block, target);
    target.remove();
  }
  for (const row of rows) row.remove();
  for (const body of pinned?.markdown ?? []) enhanceRichText(body);
  for (const { pre, focused, scrollLeft, scrollTop } of retained) {
    if (focused && document.activeElement !== active) active.focus({ preventScroll: true });
    pre.scrollLeft = scrollLeft;
    pre.scrollTop = scrollTop;
  }
}

let latestHistoryFrame, loadedHistory, historyDownload, historyFailure = '';
function finishHistory(error) {
  const pending = historyDownload;
  if (!pending) return;
  clearTimeout(pending.timer);
  historyDownload = null;
  historyFailure = error || '';
  if (error) pending.reject(Error(error));
  else pending.resolve();
}
function historyNotice() {
  if (!exportSnapshot?.canLoadHistory || !canPropose()) return;
  const bar = ui['history-status'];
  bar.hidden = false;
  bar.textContent = historyFailure || '当前只显示部分共享历史。';
  const button = document.createElement('button');
  button.type = 'button'; button.disabled = !!historyDownload;
  button.textContent = historyDownload ? '正在加载…' : '加载更早消息';
  button.onclick = () => loadEarlier().catch(() => historyNotice());
  bar.append(button);
}
function loadEarlier() {
  if (historyDownload) return historyDownload.promise;
  if (!canPropose() || !exportSnapshot?.canLoadHistory) return Promise.reject(Error('请刷新会话后重试。'));
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  historyDownload = { id, parts: [], promise, resolve, reject };
  historyFailure = '';
  historyNotice();
  armHistoryTimeout();
  if (!send({ type: 'history-request', historyId: id })) finishHistory('连接不可用，请重试。');
  return promise;
}
function armHistoryTimeout() {
  clearTimeout(historyDownload.timer);
  historyDownload.timer = window.setTimeout(() => {
    finishHistory('加载较早消息超时，当前仍为最近的共享内容。');
    historyNotice();
  }, 35000);
}
function receiveHistory(frame) {
  const pending = historyDownload;
  if (!pending || frame.historyId !== pending.id || !canPropose()) return;
  try {
    if (frame.type !== 'history-chunk' || !Number.isSafeInteger(frame.total) || frame.total < 1 || frame.total > Math.ceil(64 * 1024 * 1024 / 30720)
        || frame.index !== pending.parts.length || frame.index >= frame.total || pending.total && pending.total !== frame.total
        || typeof frame.data !== 'string' || !frame.data.length || frame.data.length > 40960) throw Error();
    pending.total = frame.total;
    pending.parts.push(Uint8Array.from(atob(frame.data), c => c.charCodeAt(0)));
    if (pending.parts.length < frame.total) {
      if (pending.parts.length % 4 === 0) send({ type: 'transfer-ack', historyId: pending.id, index: frame.index });
      armHistoryTimeout(); return;
    }
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const text = pending.parts.map(part => decoder.decode(part, { stream: true })).join('') + decoder.decode();
    const history = JSON.parse(text);
    if (history.id !== pending.id || !Array.isArray(history.items)
      || !history.items.every(item => typeof item?.text === 'string' && ['user','assistant','activity'].includes(item.role))) throw Error();
    loadedHistory = history;
    renderSnapshot(latestHistoryFrame);
    if (exportSnapshot?.historyId !== pending.id) throw Error();
    ui.conversation.scrollTop = 0;
    finishHistory();
  } catch {
    loadedHistory = null;
    finishHistory('未能加载更早消息，已保留当前对话。');
    historyNotice();
  }
}

function updateTranscript(visible, firstSnapshot, status) {
  const { items } = visible;
  const nearBottom = nearConversationBottom();
  const previousScrollTop = ui.conversation.scrollTop;
  const restoreSelection = captureTranscriptSelection();
  clearRichText();
  images?.retain(new Set(items.flatMap(item => [...(item.images ?? []), ...(item.files ?? []), ...(item.previews ?? []), ...(item.role === 'activity' ? [{ id: item.detailId }] : [])].map(file => file.id))));
  const nextAssistantTexts = new Map(items.filter(item => item.role === 'assistant')
    .map(item => [item.id, item.text]));
  const hasNewReply = !firstSnapshot && [...nextAssistantTexts].some(([id, text]) =>
    text.trim() && assistantTexts.get(id) !== text);
  assistantTexts = nextAssistantTexts;
  const content = document.createDocumentFragment();
  const focused = [...noticeViews.values()].find(view => view.toggle && view.toggle === document.activeElement);
  const activeNotice = renderTranscript(items, content, visible.notices ?? [], status);
  replaceTranscript(content);
  if (focused && noticeViews.get(focused.notice.turnId) === focused) focused.toggle.focus({ preventScroll: true });
  renderPendingSends();
  for (const fit of fitMessageFolds) fit();
  images?.mounted();
  restoreSelection?.();
  if (firstSnapshot || (nearBottom && !restoreSelection)) {
    viewLatestReply();
  } else {
    ui.conversation.scrollTop = previousScrollTop;
    if (hasNewReply) ui['new-replies-button'].hidden = false;
  }
  return activeNotice;
}

function renderSnapshot(payload) {
  if (!admitted || !Array.isArray(payload.items)
      || !['idle', 'running', 'offline'].includes(payload.status)) return;
  if (typeof payload.revision === 'number' && Number.isFinite(payload.revision)) {
    if (lastRevision !== null && payload.revision < lastRevision) return;
    lastRevision = payload.revision;
  }
  if (JSON.stringify(exportPolicy) !== JSON.stringify(payload.exportPolicy)) {
    exportPolicy = payload.exportPolicy;
    preparedKey = activeImportTicket = null;
    preparingExport?.finish('导出设置已更改，请重新选择。');
    window.Co2Export?.close();
    if (ui['agent-import-dialog'].open) ui['agent-import-dialog'].close();
  }
  const bridge = payload.desktopBridge === true;
  const acceptsUploads = bridge && payload.desktopUploads === true;
  if (desktopBridge !== bridge || desktopUploads !== acceptsUploads || payload.status === 'offline') {
    uploadPolicyKnown = false;
    if (uploadEnabled) pauseUploads();
  }
  desktopBridge = bridge;
  desktopUploads = acceptsUploads;
  // The host plugin names its product; older hosts only flag Claude Code.
  const reportedHost = typeof payload.host?.name === 'string' && payload.host.name.trim() && [...payload.host.name].length <= 60 ? payload.host.name : '';
  hostAgentName = reportedHost || (payload.hostAgent === 'claude-code' ? 'Claude Code' : 'Codex');
  proposalLabels.queued = `已提交到 ${hostAgentName} 队列`;
  contentCapabilities = Array.isArray(payload.capabilities) ? payload.capabilities.filter(c => ['file-original', 'activity-details', 'notice-pages', 'transfer-ack', 'ack-lane', 'resource-lane'].includes(c)) : [];
  const firstSnapshot = !receivedSnapshot;
  const allItems = payload.items.filter((item) => item && ['user', 'assistant', 'activity'].includes(item.role)
    && typeof item.text === 'string' && (item.role !== 'activity' || contentCapabilities.includes('activity-details')));
  latestHistoryFrame = payload;
  const recent = { items: allItems.slice(-500), omittedNotices: payload.omittedNotices, notices: Array.isArray(payload.notices) ? payload.notices : [], historyDetailsOmitted: payload.historyDetailsOmitted,
    historyTruncated: !!(payload.historyTruncated || payload.historyDetailsOmitted || allItems.length > 500) };
  const visible = loadedHistory ? window.Co2Export.historyView(recent, loadedHistory, { live: true }) : recent;
  if (!visible.historyId) loadedHistory = null;
  const items = visible.items;
  hostOnline = payload.status !== 'offline';
  const users = allItems.filter(item => item.role === 'user');
  knownUserIds = new Set(users.map(item => item.id));
  // A private receipt can arrive after its visible row. Keep row identities,
  // and only the outstanding text needed for hosts without per-item receipts.
  const pendingTexts = new Set(desktopBridge ? pendingSends().map(([, p]) => p.plain.trim()) : []);
  desktopReceiptRows = desktopBridge ? users.filter(item => item.author?.kind === 'guest' && item.author.id)
    .map(({ id, text, author }) => ({ id, text: pendingTexts.has(text.trim()) ? text : '', author })) : [];
  markDelivered(desktopBridge ? desktopReceiptRows : users);
  // Replacing even a collapsed selection before the first mouse movement
  // cancels the browser's drag. Only coalesce painting, never connection,
  // receipt or permission updates.
  let activeNotice;
  if (selectionDrag && !firstSnapshot && hostOnline) {
    selectionDrag.repaint = () => updateTranscript(visible, false, payload.status);
    activeNotice = visible.notices?.findLast(n => !n.turnId || n.turnId === items.at(-1)?.turnId
      && ['retrying', 'waitingForInput', 'paused'].includes(n.kind))?.kind;
  } else activeNotice = updateTranscript(visible, firstSnapshot, payload.status);
  ui['empty-state'].hidden = items.length > 0 || noticeViews.size > 0 || pendingSends().length > 0;
  emptyState('已加入，等待第一条消息', '分享者的对话内容会同步到这里。你也可以先提交一条建议。');
  ui['thread-title'].textContent = typeof payload.title === 'string' && payload.title.trim()
    ? payload.title.slice(0, 240) : '共享会话';
  const hasRoomAttachment = ref => ref && typeof ref.name === 'string' && /^[a-f0-9]{64}$/.test(ref.id) && ref.url === undefined;
  hasImportableContent = items.some(item => item.role !== 'activity' && (item.text.trim()
    || item.files?.some(hasRoomAttachment) || item.images?.some(hasRoomAttachment)));
  truncatedImport = visible.historyTruncated || visible.historyDetailsOmitted === true;
  if (window.Co2Export) {
    if (exportSnapshot && (exportSnapshot.historyId !== visible.historyId
      || JSON.stringify(exportSnapshot.recent) !== JSON.stringify(recent.items))) window.Co2Export.changed();
    exportSnapshot = { title: ui['thread-title'].textContent, host: payload.host,
      version: payload.exportVersion, items, recent: recent.items, historyId: visible.historyId,
      canLoadHistory: !!(truncatedImport && !visible.historyId && payload.historyAvailable && window.Co2Export.historyView),
      historyDetailsOmitted: visible.historyDetailsOmitted === true, historyTruncated: visible.historyTruncated };
    hasImportableContent = items.length > 0 && hostOnline;
  }
  const partialHistory = truncatedImport;
  ui['history-note'].hidden = !partialHistory;
  ui['history-status'].hidden = !partialHistory;
  ui['history-status'].textContent = !partialHistory ? '' : payload.historyDetailsOmitted === true
    ? '当前只显示部分共享历史，部分执行细节已省略。' : '当前只显示部分共享历史。';
  const historyNote = allItems.length > 500
    ? '当前展示最近 500 条文字消息，较早内容未包含在此视图中。'
    : Number.isSafeInteger(payload.omittedActivities) && payload.omittedActivities > 0
      ? `为优先展示聊天正文，${payload.omittedActivities} 条较早活动未包含在当前视图中。`
      : '当前仅展示最近的共享文字，较早或过长的内容可能已截断。';
  ui['history-note'].textContent = payload.historyDetailsOmitted === true
    ? `为读取对话，部分执行细节已省略；当前视图可能不含全部历史。${allItems.length > 500 || payload.omittedActivities > 0 ? historyNote : ''}` : historyNote;
  if (visible.historyId && partialHistory) {
    ui['history-status'].textContent = visible.historyTruncated
      ? '已加载分享端可提供的消息，仍有较早内容或部分正文无法取得。' : '已加载共享问答，部分执行详情不可用。';
    ui['history-note'].textContent = ui['history-status'].textContent;
  }
  receivedSnapshot = true;
  hostOnline = payload.status !== 'offline';
  const agentStatus = ui['agent-status'];
  agentStatus.hidden = false;
  const running = payload.status === 'running';
  const approvalPending = hostOnline && payload.approvalPending === true;
  let statusLabel = hostOnline ? (running ? 'Agent 执行中' : 'Agent 空闲') : '分享者离线';
  if (activeNotice) statusLabel = `${hostAgentName} ${nativeStatus[activeNotice]}`;
  if (approvalPending) statusLabel = `${hostAgentName} 等待工具审批`;
  if (agentStatus.textContent !== statusLabel) agentStatus.textContent = statusLabel;
  agentStatus.dataset.running = String(running && hostOnline);
  agentStatus.dataset.approvalPending = String(approvalPending);
  agentStatus.dataset.nativeStatus = activeNotice || '';
  if (hostOnline) {
    setStatus('已连接', 'connected');
    notice('');
    ui['member-description'].textContent = '你正在查看分享者开放的这条会话。';
    ui['sync-label'].textContent = '刚刚同步';
  } else {
    setStatus('分享者离线', 'warning');
    notice('分享者当前离线，暂时无法提交建议。页面保留上次同步内容。', 'warning');
    ui['sync-label'].textContent = '已暂停 · 显示上次同步内容';
  }
  updateControls();
  historyNotice();
  taskNotifications?.observe(payload.status);
}

const proposalLabels = {
  pending: '等待分享者确认',
  processing: '正在提交给 Agent',
  queued: '已提交到 Agent 队列',
  accepted: '已交给 Agent',
  rejected: '分享者未接受',
  failed: '提交失败',
  unknown: '结果待确认',
};

const deliveryLabels = {
  pending: '已发出 · 等待分享者确认',
  processing: '已发出 · 正在交给 Agent',
  queued: '已发出 · 排队中，Agent 接收后会出现在对话里',
  accepted: '已发出 · Agent 已接收，马上会出现在对话里',
  unknown: '已发出 · 结果待确认，请分享者核对',
  rejected: '未送达 · 分享者未接受',
  failed: '未送达 · 提交失败',
};
const pendingSends = () => [...proposals.entries()].filter(([, p]) => !p.delivered && p.plain && Object.hasOwn(deliveryLabels, p.status));

// In a Desktop room the same text can enter through the owner while a visitor
// message is queued. Only the visitor's attributed items clear that receipt.
function markDelivered(users) {
  const claimed = new Set([...proposals.values()].map(p => p.itemId).filter(Boolean));
  const open = [...proposals.values()].filter(p => !p.delivered && p.plain && !['rejected', 'failed'].includes(p.status));
  const claim = (p, test, exactReceipt = false) => {
    const item = users.find(item => !claimed.has(item.id) && (exactReceipt || !p.baseline?.has(item.id)) && test(item));
    if (item) { claimed.add(item.id); p.delivered = true; p.itemId = item.id; }
  };
  const own = (p, item) => {
    if (item.author?.kind !== 'guest') return false;
    if (p.authorId) return item.author.id === p.authorId;
    if (desktopBridge) return false;
    const name = p.authorName ?? displayName;
    return Boolean(name) && item.author.name === name;
  };
  for (const p of open) {
    if (desktopBridge && Object.hasOwn(p, 'confirmedItemId')) {
      if (p.confirmedItemId) claim(p, item => item.id === p.confirmedItemId && own(p, item), true);
    } else {
      claim(p, item => item.text.trim() === p.plain.trim() && (!desktopBridge || own(p, item)));
    }
  }
  if (!desktopBridge) for (const p of open) if (!p.delivered) claim(p, item => own(p, item));
}

function renderPendingSends() {
  // A Desktop queue receipt hands conversation rendering over to the host.
  // Some hosts omit native input IDs on readback, so that receipt may never
  // bind to a formal row. Keep its text/status in submission history rather
  // than leaving a second copy of the message below the host's response.
  // This is a display decision, not evidence of delivery or authorship.
  const placeholders = pendingSends().filter(([, p]) => !desktopBridge || !['queued', 'accepted'].includes(p.status)).map(([id, p]) => {
    const failed = ['rejected', 'failed'].includes(p.status);
    const article = document.createElement('article');
    article.className = `message message-user message-guest message-pending${failed ? ' message-pending-failed' : ''}`;
    article.dataset.pendingSend = id;
    const label = document.createElement('div'); label.className = 'message-author';
    label.textContent = `${displayName || '我'} · 协作者`;
    const text = document.createElement('div'); text.className = 'message-text';
    const body = document.createElement('div'); body.className = 'message-body message-pending-body'; body.textContent = p.plain;
    text.append(body);
    const delivery = document.createElement('div'); delivery.className = 'message-delivery';
    delivery.dataset.status = p.status; delivery.setAttribute('role', 'status');
    delivery.textContent = deliveryLabels[p.status].replace('Agent', hostAgentName);
    article.append(label, text, delivery);
    return article;
  });
  for (const node of pendingNodes) node.remove();
  pendingNodes = placeholders;
  ui.messages.append(...placeholders);
  if (placeholders.length) ui['empty-state'].hidden = true;
}

function renderProposals() {
  ui['proposals-panel'].hidden = proposals.size === 0;
  ui['proposal-count'].textContent = String(proposals.size);
  ui['submission-summary'].textContent = proposals.size ? `${proposals.size} 条提交` : '暂无提交';
  ui['proposals-empty'].hidden = proposals.size > 0;
  const content = document.createDocumentFragment();
  for (const proposal of [...proposals.values()].reverse()) {
    const entry = document.createElement('li');
    entry.className = 'proposal-entry';
    const status = document.createElement('span');
    status.className = 'proposal-status';
    status.dataset.status = proposal.status;
    status.textContent = proposal.authorName ? `${proposal.authorName} · ${proposalLabels[proposal.status]}` : proposalLabels[proposal.status];
    const text = document.createElement('p');
    text.className = 'proposal-content';
    text.textContent = proposal.text;
    entry.append(status, text);
    if (proposal.message) {
      const detail = document.createElement('p');
      detail.className = 'proposal-detail';
      detail.textContent = proposal.message;
      entry.append(detail);
    }
    content.append(entry);
  }
  ui.proposals.replaceChildren(content);
}

function handleMessage(message) {
  if (!message || typeof message !== 'object' || terminal) return;
  switch (message.type) {
    case 'pong':
      break;
    case 'import-claimed':
      if (activeImportTicket && message.ticket === activeImportTicket && ui['agent-import-dialog'].open) {
        ui['agent-import-status'].textContent = '本机 Co² 已领取会话，请在 Co² 中查看导入结果。';
        ui['agent-import-actions'].hidden = true;
        activeImportTicket = null;
      }
      break;
    case 'pending': {
      if (message.heartbeat === true && heartbeatTimer === null) {
        heartbeatTimer = window.setInterval(checkHeartbeat, 25000);
      }
      if (!session && !handshake) {
        try { handshake = e2ee.guestHello({ key: e2eeKey, roomId, guestId: message.guestId }); }
        catch { e2eeFailed(); return; }
        send(handshake.message);
      }
      connecting = false;
      admitted = false;
      const restoring = savedVisitor && message.approvalRequired !== true;
      const opening = joiningByLink && message.approvalRequired !== true;
      setStatus(opening ? '正在加入' : restoring ? '正在恢复访问' : '等待分享者确认', 'pending');
      ui['join-panel'].hidden = true;
      ui['member-panel'].hidden = false;
      ui['member-title'].textContent = opening || restoring ? '正在核对访客身份' : '申请已送达';
      ui['member-description'].textContent = opening ? '正在验证邀请并建立加密连接。'
        : restoring ? '有效授权会自动恢复。如果授权已失效，分享者会收到加入申请。' : '分享者确认后，你就能查看对话并提交建议。';
      if (!receivedSnapshot) emptyState(ui['member-title'].textContent, ui['member-description'].textContent);
      updateControls();
      break;
    }
    case 'handshake':
      if (!handshake) return;
      try { session = handshake.accept(message.payload); handshake = null; }
      catch { e2eeFailed(); return; }
      clearConnectionTimer(); // Waiting for the owner's decision has no connection deadline.
      // The display name reaches the host only inside the sealed channel.
      send({ type: 'identity', name: displayName, ...(visitProof && { visit, proof: visitProof }) });
      break;
    case 'e2ee-failed':
      e2eeFailed();
      break;
    case 'admitted':
      if (!session) { e2eeFailed(); return; }
      reconnectAttempts = 0; cancelReconnect();
      connecting = false;
      admitted = true;
      void taskNotifications?.admitted();
      // Wait for the host's snapshot before enabling submission.
      hostOnline = false;
      setStatus('正在同步会话', 'pending');
      ui['join-panel'].hidden = true;
      ui['member-panel'].hidden = false;
      ui['member-title'].textContent = '你已加入';
      ui['member-description'].textContent = '正在读取这条会话的共享内容。';
      notice('');
      send({ type: 'snapshot-request' });
      updateControls();
      break;
    case 'denied':
      if (visitProof) { setTerminal('这份邀请已使用或已失效，请从原工具重新打开。', '邀请不可用'); break; }
      invitationRecovery?.revoke();
      setTerminal('分享者未同意这次加入。请联系分享者，获取新的邀请后再试。', '未获准加入');
      break;
    case 'revoked':
      if (visitProof) { setTerminal('请从原工具重新打开会话。', '访问已撤销'); break; }
      invitationRecovery?.revoke();
      setTerminal('分享者已结束你的访问。若要继续参与，请重新获取邀请。', '访问已撤销');
      break;
    case 'expired':
      if (visitProof) { setTerminal('请从原工具重新打开会话。', '邀请已到期'); break; }
      setTerminal('邀请已到期。请让分享者重新分享，并发送新邀请。', '邀请已到期');
      invitationRecovery?.probe();
      break;
    case 'interrupted':
      if (visitProof) { setTerminal('请从原工具重新打开会话。', '共享因故中断'); break; }
      setTerminal('共享因故中断，正在检查能否申请恢复邀请。', '共享因故中断', { preserveIdentity: true });
      invitationRecovery?.probe();
      break;
    case 'paused':
      if (visitProof) { setTerminal('请从原工具重新打开会话。', '共享已暂停'); break; }
      setTerminal('共享已暂停，正在检查能否申请恢复邀请。', '共享已暂停', { preserveIdentity: true });
      invitationRecovery?.probe();
      break;
    case 'join-rejected':
      if (visitProof) { setTerminal('这份邀请已使用或已失效，请从原工具重新打开。', '邀请不可用'); break; }
      detachSocket();
      disconnect('邀请当前不可用，正在尝试恢复。若持续失败，请让分享者检查共享状态或发送新邀请。');
      invitationRecovery?.probe();
      break;
    case 'not-admitted':
    case 'authentication-timeout':
      detachSocket(); disconnect('连接已中断，需要重新申请加入。旧建议不会自动重发。');
      break;
    case 'rate-limited':
    case 'invalid-message':
      setTerminal('连接已停止，请稍后重新打开邀请。', '连接已停止', { preserveIdentity: true });
      break;
    case 'offline':
      taskNotifications?.reset();
      hostOnline = false;
      pauseNotices();
      images?.pause(); clearRichText();
      setStatus('分享者离线', 'warning');
      notice('分享者当前离线，协作已暂停。建议不会在离线时发送或自动重发。', 'warning');
      ui['agent-status'].textContent = '分享者离线';
      ui['agent-status'].dataset.running = 'false';
      ui['agent-status'].dataset.approvalPending = 'false';
      ui['agent-status'].dataset.nativeStatus = '';
      ui['agent-status'].hidden = !admitted;
      ui['sync-label'].textContent = receivedSnapshot ? '已暂停 · 显示上次同步内容' : '等待分享者上线';
      markPendingUnknown();
      updateControls();
      break;
    case 'error':
      notice(typeof message.message === 'string' ? message.message.slice(0, 500) : '操作未完成，请稍后重试。', 'warning');
      break;
    case 'data': {
      if (!admitted || !session || !message.payload || typeof message.payload !== 'object') return;
      // Plaintext content from the relay is never rendered once a key is in use.
      let payload;
      try { payload = session.open(message.payload).message; }
      catch {
        detachSocket();
        disconnect('收到的内容未通过加密校验，已断开连接。页面会重新连接，旧建议不会自动重发。');
        return;
      }
      if (payload.type === 'upload-policy') {
        const enabled = canPropose() && (!desktopBridge || desktopUploads) && payload.enabled === true
          && payload.maxFileBytes === uploadLimit && payload.maxAttachments === 8 && payload.chunkBytes === uploadChunkBytes;
        if (uploadEnabled && !enabled) pauseUploads();
        uploadEnabled = enabled;
        uploadPolicyKnown = canPropose();
        updateControls();
      }
      if (payload.type === 'upload-status') {
        const waiter = uploadWaiters.get(payload.uploadId);
        if (waiter) {
          if (payload.status === 'failed' || payload.status === 'cancelled') waiter.reject(new Error(typeof payload.message === 'string' ? payload.message.slice(0,200) : '上传失败，请移除后重新添加。'));
          else if (payload.status === waiter.expected.status && payload.index === waiter.expected.index) waiter.resolve(payload);
        }
      }
      if (payload.type === 'share-ended' && ['expired', 'interrupted', 'paused'].includes(payload.reason)) {
        const expired = payload.reason === 'expired';
        if (visitProof) { setTerminal('请从原工具重新打开会话。', expired ? '邀请已到期' : '共享因故中断'); return; }
        setTerminal(expired ? '邀请已到期，正在检查能否申请恢复。' : '共享因故中断，正在检查能否申请恢复邀请。',
          expired ? '邀请已到期' : '共享因故中断', { preserveIdentity: !expired });
        invitationRecovery?.probe(); return;
      }
      if (payload.type === 'share-paused') {
        if (visitProof) { setTerminal('请从原工具重新打开会话。', '共享已暂停'); return; }
        setTerminal('共享入口已暂停。同一网站的新邀请会自动恢复身份；如果更换域名，请从协作详情中备份身份。旧消息不会重发。', '共享已暂停', { preserveIdentity: true });
        invitationRecovery?.probe();
        return;
      }
      if (payload.type === 'visitor-label' || payload.type === 'visitor-recovery') {
        if (typeof payload.name === 'string' && payload.name.trim() && [...payload.name].length <= 40
          && !/[\u0000-\u001f\u007f-\u009f]/u.test(payload.name)) {
          displayName = payload.name; ui['member-name'].textContent = displayName;
          ui['member-avatar'].textContent = [...displayName][0];
        }
      }
      if (!visitProof && payload.type === 'visitor-recovery' && Number.isSafeInteger(payload.expiresAt) && payload.expiresAt > Date.now()) {
        savedVisitor = true; joiningByLink = false;
        // Only the host-confirmed scope is persisted. A URL identifier alone
        // never grants admission or extends the host's original expiry.
        recoveryRecord = { scopeId: validScope(payload.scopeId) ? payload.scopeId : '', roomId,
          token: visitorToken, name: displayName, approved: true, expiresAt: payload.expiresAt };
        const persistent = rememberIdentity(recoveryRecord);
        if (recoveredInvitationPending && persistent) {
          const params = new URLSearchParams({ room: roomId, invite: inviteToken });
          if (recoveryRecord.scopeId) params.set('scope', recoveryRecord.scopeId);
          params.set('k', e2eeKey);
          window.history.replaceState(null, '', '#' + params.toString());
          recoveredInvitationPending = false;
        }
        ui['recovery-input'].value = '';
        ui['identity-notice'].hidden = false;
        ui['identity-notice'].textContent = persistent
          ? `${payload.resumed ? '已自动恢复身份。' : '已在此浏览器自动保存身份。'}同一网站的新邀请会自动使用这份身份。`
          : '浏览器未能长期保存身份。请下载恢复文件，下次打开邀请时选择该文件即可恢复。';
        ui['identity-warning'].hidden = persistent;
        ui['recovery-panel'].hidden = false; ui['recovery-code'].value = visitorToken;
        ui['recovery-note'].textContent = `身份有效至 ${new Date(payload.expiresAt).toLocaleString()}。`;
        refreshCollaboration();
      }
      if (['image-chunk', 'image-unavailable', 'file-chunk', 'file-unavailable', 'activity-chunk', 'activity-unavailable'].includes(payload.type)) images?.receive(payload);
      if (payload.type === 'notice-page' || payload.type === 'notice-unavailable') receiveNoticePage(payload);
      if (payload.type === 'export-ready' && preparingExport && payload.request === preparingExport.request)
        preparingExport.finish(payload.error);
      if (payload.type === 'history-chunk' || payload.type === 'history-unavailable') receiveHistory(payload);
      if (payload.type === 'snapshot') renderSnapshot(payload);
      if (payload.type === 'message-policy' && typeof payload.requireApproval === 'boolean') {
        requireApproval = payload.requireApproval;
        policyKnown = true;
        refreshCollaboration();
        ui['proposal-help'].textContent = requireApproval ? '分享者已开启消息审批，确认后才交给 Agent。' : '消息将直接交给 Agent，无需逐条审批。';
      }
      if (payload.type === 'proposal-status' && Object.hasOwn(proposalLabels, payload.status)) {
        if (!proposals.has(payload.requestId)) {
          // A different tab of this admitted member submitted the proposal.
          if (typeof payload.requestId !== 'string' || !/^[0-9a-f-]{36}$/i.test(payload.requestId)
            || !['pending', 'processing'].includes(payload.status) || typeof payload.text !== 'string'
            || payload.text.length > 10000 || proposals.size >= 200) return;
          proposals.set(payload.requestId, { text: payload.text, plain: payload.text, baseline: new Set(knownUserIds) });
        }
        const proposal = proposals.get(payload.requestId);
        proposal.status = payload.status;
        if (typeof payload.authorName === 'string' && payload.authorName.trim() && [...payload.authorName].length <= 40) {
          proposal.authorName = payload.authorName;
        }
        if (typeof payload.authorId === 'string' && /^[0-9a-f-]{36}$/i.test(payload.authorId)) proposal.authorId = payload.authorId;
        if (Object.hasOwn(payload, 'confirmedItemId')) {
          const id = payload.confirmedItemId;
          proposal.confirmedItemId = typeof id === 'string' && id.length > 0 && id.length <= 256 ? id : null;
          if (proposal.itemId && proposal.itemId !== proposal.confirmedItemId) {
            proposal.delivered = false;
            delete proposal.itemId;
          }
        }
        if (desktopBridge && proposal.authorId && desktopReceiptRows.length) markDelivered(desktopReceiptRows);
        proposal.message = typeof payload.message === 'string' ? payload.message.slice(0, 500) : '';
        const receipt = payload.status === 'queued' && proposal.authorName
          ? `${proposal.authorName} · ${proposalLabels.queued}` : proposalLabels[payload.status];
        proposalFeedback(proposal.message || receipt, ['failed', 'rejected', 'unknown'].includes(payload.status));
        renderProposals();
        renderPendingSends();
      }
      break;
    }
    default:
      break;
  }
}

function connect() {
  if (!validInvitation || terminal || connecting) return;
  taskNotifications?.reset();
  cancelReconnect();
  detachSocket();
  images?.clear(); clearRichText(); contentCapabilities = [];
  admitted = false;
  hostOnline = false;
  connecting = true;
  lastRevision = null;
  notice('');
  setStatus('正在连接', 'pending');
  ui['join-feedback'].textContent = '';
  ui['member-name'].textContent = displayName;
  ui['member-avatar'].textContent = [...displayName][0] || '访';
  ui['member-title'].textContent = savedVisitor ? '正在恢复访问' : '正在申请加入';
  updateControls();

  const url = new URL('/guest', window.location.href);
  url.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  url.hash = '';
  url.search = '';
  let current;
  try {
    current = new WebSocket(url);
    socket = current;
  } catch {
    disconnect('无法建立连接，请检查网络和邀请链接。');
    return;
  }
  const watchConnection = ms => {
    clearConnectionTimer();
    connectTimer = window.setTimeout(() => {
      if (socket !== current) return;
      detachSocket();
      disconnect('连接超时，正在尝试重新连接。已有消息不会自动重发。');
    }, ms);
  };
  watchConnection(15000);
  current.addEventListener('open', () => {
    if (socket !== current) return;
    // A tunnel can accept the upgrade and then stop forwarding frames, before
    // the first pending message has even enabled the heartbeat.
    watchConnection(30000);
    lastActivity = Date.now();
    endSession();
    send({ type: 'join', roomId, inviteToken, e2ee: true, sessionId: visitorToken });
    setStatus(joiningByLink ? '正在加入' : savedVisitor ? '正在恢复访问' : '等待分享者确认', 'pending');
  });
  current.addEventListener('message', (event) => {
    if (socket !== current || typeof event.data !== 'string') return;
    lastActivity = Date.now();
    try { handleMessage(JSON.parse(event.data)); } catch { /* Ignore malformed messages. */ }
  });
  current.addEventListener('error', () => {
    if (socket !== current) return;
    notice('连接遇到问题。请检查网络；页面不会自动重发建议。', 'warning');
  });
  current.addEventListener('close', () => {
    if (socket !== current) return;
    socket = null;
    stopHeartbeat();
    clearConnectionTimer();
    disconnect();
  });
}

function requestId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

ui['join-form'].addEventListener('submit', (event) => {
  event.preventDefault();
  const recovery = ui['recovery-input'].value.trim();
  if (recovery && !validRecovery(recovery)) { ui['join-feedback'].textContent = '恢复凭据格式不正确，请完整粘贴。'; return; }
  const name = ui['display-name'].value.trim() || (recovery ? '恢复中的同伴' : '');
  if (!name || [...name].length > 40 || /[\u0000-\u001f\u007f-\u009f]/u.test(ui['display-name'].value)) {
    ui['join-feedback'].textContent = '请填写 1–40 个字符的显示名称。';
    ui['display-name'].focus();
    return;
  }
  displayName = name;
  if (recovery) { visitorToken = recovery; savedVisitor = true; ui['recovery-input'].value = ''; }
  connect();
});
ui['recovery-input'].addEventListener('input', () => {
  ui['display-name'].required = !validRecovery(ui['recovery-input'].value.trim());
});
ui['copy-recovery'].addEventListener('click', () => {
  const input = ui['recovery-code'];
  const fallback = () => {
    input.type = 'text'; input.select();
    ui['recovery-feedback'].textContent = '请复制个人恢复凭据，只在分享者的新邀请页面输入。';
  };
  if (window.navigator?.clipboard) window.navigator.clipboard.writeText(input.value).then(() => { ui['recovery-feedback'].textContent = '恢复凭据已复制，请勿转发给他人。'; }).catch(fallback);
  else fallback();
});
ui['download-recovery'].addEventListener('click', () => {
  if (!validIdentity(recoveryRecord)) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify({ type: 'codex-co2-recovery', version: 1, ...recoveryRecord })], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url; link.download = 'Codex-Co2-身份恢复.json'; link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  ui['recovery-feedback'].textContent = '已请求下载恢复文件。换浏览器后，在新邀请页面选择该文件即可；请勿转发。';
});
ui['import-recovery'].addEventListener('change', async () => {
  const input = ui['import-recovery'];
  const file = input.files?.[0];
  if (!file || connecting || admitted || terminal) return;
  try {
    if (file.size > 4096) throw new Error();
    const record = JSON.parse(await file.text());
    if (record.type !== 'codex-co2-recovery' || record.version !== 1 || !validIdentity(record)) throw new Error();
    if (!sameIdentity(record)) {
      ui['join-feedback'].textContent = '这个恢复文件不属于当前共享，请打开对应的新邀请链接，或重新申请加入。'; return;
    }
    ui['display-name'].value = record.name;
    ui['recovery-input'].value = record.token;
    ui['display-name'].required = false;
    ui['join-button'].textContent = '恢复连接';
    ui['join-feedback'].textContent = '已读取个人身份，点击“恢复连接”即可。';
  } catch { ui['join-feedback'].textContent = '恢复文件无效或已到期，请选择此前保存的文件，或重新申请加入。'; }
  finally { input.value = ''; }
});

ui['collaboration-toggle'].addEventListener('click', () => {
  if (ui['collaboration-panel'].hidden) { refreshCollaboration(); showCollaboration(); }
  else closeCollaboration();
});
function prepareExport(message) {
  const request = ++exportSerial;
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => finish('导出准备超时，请刷新。'), 15000);
    function finish(error) {
      window.clearTimeout(timer);
      preparingExport = null;
      if (error) reject(Error(error)); else resolve();
    }
    preparingExport = { request, finish };
    if (!send({ ...message, request })) finish('连接不可用。');
  });
}
ui['import-to-agent'].addEventListener('click', () => {
  if (!canPropose() || !hasImportableContent || exportPolicy?.formats.length === 0) return;
  preparedKey = null;
  if (window.Co2Export) {
    window.Co2Export.open({
      anchor: ui['import-to-agent'],
      exportPolicy,
      agentPicker: true,
      read() {
        if (!exportSnapshot || !canPropose()) throw Error('会话已断开。');
        if (exportSnapshot.version) send({ type: 'export-freeze', version: exportSnapshot.version, historyId: exportSnapshot.historyId });
        return exportSnapshot;
      },
      loadEarlier,
      image: (ref, view, format) => images.exportResource(ref.id, 'image', ref.name, exportPolicy && { version: view.version, format }),
      file: (ref, view, format) => images.exportResource(ref.id, ref.kind ?? 'download', ref.name, exportPolicy && { version: view.version, format }),
      detail: item => images.exportResource(item.detailId, 'activity'),
      // A newer host checks that this frozen selection is still exportable
      // before the local download, even if every attachment was cached.
      authorize: (view, format) => exportPolicy && prepareExport({ type: 'export-authorize', version: view.version, format }),
      async import(selection) {
        if (!selection.version) throw Error('分享端不支持按选择导入，请升级 Co² 或导出文件。');
        const key = e2ee.newKey();
        await prepareExport({ type: 'export-import', ...selection, key });
        if (!canPropose()) throw Error('连接不可用。');
        preparedKey = key;
        ui['agent-import-actions'].hidden = false;
        ui['agent-import-status'].textContent = '';
        ui['agent-import-scope'].textContent = '将所选 ' + selection.indices.length + ' 条记录导入独立会话。';
        ui['agent-import-dialog'].showModal();
        launchReceiver();
      },
      close() { preparingExport?.finish('已取消。'); },
    });
    return;
  }
  if (ui['import-to-agent'].getAttribute?.('aria-controls') === 'export-menu') {
    ui.notice.textContent = '导出组件加载失败，请刷新页面。'; return;
  }
  ui['agent-import-actions'].hidden = false;
  ui['agent-import-scope'].textContent = truncatedImport
    ? '共享记录已截断，仅导入当前共享范围内的提问、回复和附件。'
    : '共享的提问、回复和附件会保存为独立会话，导入不会发送消息。';
  ui['agent-import-dialog'].showModal();
  launchReceiver();
});
function launchReceiver() {
  if (exportPolicy && !exportPolicy.formats.includes('agent')) return;
  if (!ui['agent-import-dialog'].open || ui['agent-import-actions'].hidden || !canPropose() || !hasImportableContent) return;
  const ticket = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('');
  // A fresh key per attempt seals the manifest and originals for this
  // device's Co². The host receives it sealed; the relay never sees it.
  if (window.Co2Export && !preparedKey) return;
  const importKey = preparedKey ?? e2ee.newKey();
  activeImportTicket = ticket;
  if ((!preparedKey && !send({ type: 'import-key', key: importKey })) || !send({ type: 'import-offer', ticket })) {
    activeImportTicket = null;
    ui['agent-import-status'].textContent = '无法联系共享服务，请在连接恢复后重试。';
    return;
  }
  // Launch inside the click gesture. The target stays in the local picker.
  const target = new URL('codex-co2://import');
  target.searchParams.set('origin', new URL(window.location.href).origin);
  target.searchParams.set('ticket', ticket);
  target.searchParams.set('key', importKey);
  ui['agent-import-status'].textContent = '请允许浏览器打开 Co²，在本机窗口核对来源并选择 Agent。导入完成前请保持此页在线。';
  try {
    window.location.assign(target.href);
  } catch {
    ui['agent-import-status'].textContent = '浏览器未能打开 Co²。请先下载并安装，再点击「重新打开 Co²」。';
  }
}
ui['retry-agent-import'].addEventListener('click', launchReceiver);
ui['close-agent-import'].addEventListener('click', () => ui['agent-import-dialog'].close());
ui['agent-import-dialog'].addEventListener('close', () => { activeImportTicket = preparedKey = null; });
ui['collaboration-back'].addEventListener('click', () => showCollaboration());
ui['collaboration-close'].addEventListener('click', () => closeCollaboration());
ui['open-proposals'].addEventListener('click', () => showCollaboration('proposals'));
ui['open-help'].addEventListener('click', () => showCollaboration('help'));
ui['open-backup'].addEventListener('click', () => {
  refreshCollaboration();
  if (!ui['open-backup'].disabled) showCollaboration('backup');
});
ui['open-backup-warning'].addEventListener('click', () => {
  refreshCollaboration(); showCollaboration('backup');
});
document.addEventListener('pointerdown', event => {
  if (!ui['collaboration-panel'].contains(event.target) && !ui['collaboration-toggle'].contains(event.target)) closeCollaboration();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !ui['collaboration-panel'].hidden) {
    event.preventDefault(); closeCollaboration();
  }
});
document.addEventListener('focusin', event => {
  if (!ui['collaboration-panel'].contains(event.target) && !ui['collaboration-toggle'].contains(event.target)) closeCollaboration(false);
});

ui['reconnect-button'].addEventListener('click', () => { reconnectAttempts = 0; connect(); });
ui['new-replies-button'].addEventListener('click', viewLatestReply);
ui.messages.addEventListener('pointerdown', event => {
  if (!event.isPrimary || event.button !== 0 || event.defaultPrevented
      || event.target.closest('a, button, input, video, audio, [draggable=true]')) return;
  selectionDrag = { pointerId: event.pointerId };
});
function finishSelectionDrag(event) {
  if (!selectionDrag || (event.type !== 'blur' && event.pointerId !== selectionDrag.pointerId)) return;
  const { repaint } = selectionDrag;
  selectionDrag = null;
  if (repaint && admitted) repaint();
}
document.addEventListener('pointerup', finishSelectionDrag);
document.addEventListener('pointercancel', finishSelectionDrag);
window.addEventListener('blur', finishSelectionDrag);
ui.conversation.addEventListener('scroll', () => {
  if (nearConversationBottom(8)) ui['new-replies-button'].hidden = true;
}, { passive: true });
document.addEventListener('visibilitychange', () => {
  taskNotifications?.refresh();
  if (document.visibilityState === 'visible') invitationRecovery?.visible();
  if (document.visibilityState === 'visible' && admitted && !terminal
      && socket?.readyState === WebSocket.OPEN) {
    if (heartbeatTimer !== null && Date.now() - lastActivity > 75000) checkHeartbeat();
    else send({ type: 'snapshot-request' });
  }
});
window.addEventListener('online', () => {
  invitationRecovery?.resume();
  if (!displayName || terminal || invitationReloadPending) return;
  if (socket?.readyState === WebSocket.OPEN) { if (heartbeatTimer !== null) checkHeartbeat(); return; }
  if (!connecting) { reconnectAttempts = 0; connect(); }
});
window.addEventListener('pagehide', () => {
  invitationRecovery?.suspend();
  taskNotifications?.reset();
  cancelReconnect(); detachSocket(); connecting = false; admitted = false; hostOnline = false; updateControls();
});
window.addEventListener('pageshow', event => {
  if (event.persisted) invitationRecovery?.resume();
  if (event.persisted && displayName && !terminal && !invitationReloadPending) { reconnectAttempts = 0; connect(); }
});
window.addEventListener('hashchange', () => {
  const next = new URLSearchParams(window.location.hash.slice(1));
  if (invitationReloadPending || !isValidInvitation(next.get('room'), next.get('invite'), next.get('k'))) return;
  // Same-document invitation navigation must create a fresh page/session. Keep
  // the new fragment for startup to consume; never mix it into the old socket.
  invitationReloadPending = true;
  invitationRecovery?.close();
  cancelReconnect(); detachSocket();
  window.location.reload();
});
ui['proposal-text'].addEventListener('input', () => {
  saveDraft();
  ui['character-count'].textContent = `${ui['proposal-text'].value.length.toLocaleString('en-US')} / 8,000`;
  resizeComposer();
  updateControls();
});
ui['proposal-text'].addEventListener('keydown', (event) => {
  // keyCode 229 also covers IMEs that clear isComposing on the commit key.
  if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey
      || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (!event.repeat) ui['proposal-form'].requestSubmit();
});
ui['attach-button'].addEventListener('click', () => ui['attachment-input'].click());
ui['attachment-input'].addEventListener('change', () => { addUploadFiles(ui['attachment-input'].files); ui['attachment-input'].value = ''; });
ui['proposal-text'].addEventListener('paste', event => {
  if (event.clipboardData?.files?.length && canPropose() && uploadEnabled) { event.preventDefault(); addUploadFiles(event.clipboardData.files); }
});
ui['proposal-form'].addEventListener('dragover', event => {
  if (canPropose() && uploadEnabled && Array.from(event.dataTransfer?.types ?? []).includes('Files')) event.preventDefault();
});
ui['proposal-form'].addEventListener('drop', event => {
  if (event.dataTransfer?.files?.length) { event.preventDefault(); addUploadFiles(event.dataTransfer.files); }
});
ui['proposal-form'].addEventListener('submit', (event) => {
  event.preventDefault();
  const text = ui['proposal-text'].value.trim();
  if (!canPropose() || (!text && !selectedUploads.length) || text.length > 8000 || selectedUploads.some(a => a.status !== 'ready')) return;
  const id = requestId();
  const attachmentIds = selectedUploads.map(a => a.id), attachmentNames = selectedUploads.map(a => a.file.name);
  if (!send({ type: 'proposal', requestId: id, text, ...(attachmentIds.length ? { attachmentIds } : {}) })) {
    proposalFeedback('尚未发送，草稿已保留。请恢复连接后再试。', true);
    return;
  }
  proposals.set(id, { text: [text, ...attachmentNames.map(name => `📎 ${name}`)].filter(Boolean).join('\n'), status: requireApproval ? 'pending' : 'processing', message: '',
    plain: text, baseline: new Set(knownUserIds) });
  for (const item of selectedUploads) disposeUploadPreview(item);
  selectedUploads.length = 0; renderUploads();
  renderProposals();
  renderPendingSends();
  viewLatestReply();
  ui['proposal-text'].value = '';
  saveDraft();
  ui['character-count'].textContent = '0 / 8,000';
  proposalFeedback(requireApproval ? '建议已提交，等待分享者确认。' : '消息已发送，正在提交给 Agent。');
  resizeComposer();
  updateControls();
});

const returningVisitor = validInvitation && savedVisitor && Boolean(displayName);
// A link without a usable end-to-end key never contacts the relay with its invitation,
// not even for a recovery status probe. Receipts from an earlier request in this tab still work.
if (visit === null) invitationRecovery = window.createInviteRecovery?.({ invitation: validInvitation ? { roomId, inviteToken } : {}, e2ee, returningVisitor,
  getName: () => displayName || ui['display-name'].value, newToken: newVisitorToken, newRequestId: requestId,
  onRecoverable: reason => {
    setTerminal(reason === 'expired' ? '邀请已到期，可以向分享者申请恢复。' : '共享因故中断，可以向分享者申请恢复。',
      reason === 'expired' ? '邀请已到期' : '共享因故中断', { preserveIdentity: reason !== 'expired' });
    ui['join-panel'].hidden = true;
  }, onUnavailable: () => {
    setTerminal('邀请不可恢复，请联系分享者发送新邀请。', '邀请不可恢复');
    ui['join-panel'].hidden = true;
  }, onApproved: useRecoveredInvitation, onAutoJoin: joinByLink,
});
if (!returningVisitor && invitationRecovery?.hasRequest) {
  terminal = true; ui['join-panel'].hidden = true;
  setStatus('正在查询恢复申请', 'pending');
  emptyState('等待邀请恢复', '正在查询此前申请的处理结果。');
} else if (!validInvitation) {
  terminal = true;
  const missingKey = isValidInvitation(roomId, inviteToken, 'A'.repeat(43)) && !e2ee?.validKey(e2eeKey);
  roomId = '';
  inviteToken = '';
  e2eeKey = '';
  setStatus('需要邀请链接', 'neutral');
  if (missingKey) {
    // Older or truncated links lack the end-to-end key; never join without it.
    notice('这份邀请缺少加密密钥（k=）。请打开分享者发来的完整链接，或请分享者发送新邀请。');
    emptyState('邀请链接不完整', '新版 Co² 的邀请包含端到端加密密钥。请让分享者重新复制邀请链接。');
    ui['join-feedback'].textContent = '当前链接缺少加密密钥。';
  } else {
    notice('请从分享者发来的完整邀请链接打开此页面。');
    emptyState('这里需要一份邀请', '请让分享者发送邀请链接，打开后即可申请加入。');
    ui['join-feedback'].textContent = '当前链接没有有效的邀请信息。';
  }
}
updateControls();
resizeComposer();
window.addEventListener('resize', () => { resizeComposer(); for (const fit of fitMessageFolds) fit(); });
// Let the saved identity try the original LAN invitation before offering manual recovery.
if (visitProof) {
  joiningByLink = true;
  displayName = '访客';
  ui['join-panel'].hidden = true;
  // Loading a speculative preview must not spend a one-use invitation.
  if (document.prerendering) document.addEventListener('prerenderingchange', connect, { once: true });
  else connect();
} else if (returningVisitor) connect();
else invitationRecovery?.start();

// Keep the composer above the software keyboard without changing transcript scroll.
if (window.visualViewport) {
  const resizeViewport = () => {
    document.documentElement.style.setProperty('--viewport-height', `${window.visualViewport.height}px`);
    document.documentElement.style.setProperty('--viewport-top', `${window.visualViewport.offsetTop}px`);
    resizeComposer();
    for (const fit of fitMessageFolds) fit();
  };
  window.visualViewport.addEventListener('resize', resizeViewport);
  window.visualViewport.addEventListener('scroll', resizeViewport);
  resizeViewport();
}
