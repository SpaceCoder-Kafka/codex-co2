const $ = s => document.querySelector(s);
const i18n = window.Co2I18n, t = i18n.t;
let activeTab = 'sessions', lastState = null, disconnected = false;
let connectionAction = null, rebuildArmed = null;
let scopeDraft = null;
let desktopReconnectBusy = false;
let refreshingForkBridge = false;
let desktopRefreshRequested = false;
let shareLimitDirty = false, shareLimitSaving = false, shareLimitStatus = '', shareLimitAlert = null;
let pendingMessageApproval = null, pendingAdmission = null;
let networkDraft = null, networkDirty = false, networkSaving = false, networkStatus = '';
let nameHint = '用于新共享会话中的消息署名，1–40 个字符。';
let noticeState = { text: '正在连接…', tone: 'ready', values: {} };
const token = new URLSearchParams(location.hash.slice(1)).get('owner');
history.replaceState(null, '', location.pathname);
const ws = new WebSocket(`ws://${location.host}/owner`);
const emptyState = $('#rooms').firstElementChild.cloneNode(true);
const notice = (text, tone = 'ready', values = {}) => { noticeState = { text, tone, values }; $('#notice').textContent = t(text, values); $('.connection').dataset.tone = tone; };
const send = data => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data)); };
const el = (tag, text, cls) => { const node = document.createElement(tag); if (text != null) node.textContent = text; if (cls) node.className = cls; return node; };
const button = (text, fn, cls) => { const b = el('button', t(text), cls); b.onclick = fn; return b; };
const labels = { online: '共享中', offline: '连接中断', connecting: '正在连接', revoked: '已停止', pending: '待确认', admitted: '已加入', denied: '已拒绝', processing: '提交中', queued: '已提交到 Agent 队列', accepted: '已交给 Agent', rejected: '未采纳', failed: '未发送', unknown: '结果待核实' };
const desktopErrors = new Map([
  ['desktop_bridge_connect_timeout', 'Codex 尚未连接桥接。请在 Codex 插件管理中确认 Co² 已安装并启用，再回 Co² 点「重试」。'],
  ['DESKTOP_BRIDGE_UPDATE_FAILED', '桥接插件更新未完成，请点「更新插件」重试。'],
  ['DESKTOP_BRIDGE_INSTALL_PENDING', '桥接插件尚待确认，请在 Codex 中完成安装后重试。'],
  ['DESKTOP_BRIDGE_SOURCE_CONFLICT', '桥接插件来源核验失败，请在 Codex 的插件管理中检查。'],
  ['MARKETPLACE_CONFLICT', '桥接插件来源核验失败，请在 Codex 的插件管理中检查。'],
  ['DESKTOP_BRIDGE_OPERATION_FAILED', '桥接插件操作未完成，请检查 Codex 连接后重试。'],
  ['provider_timeout', 'Codex 插件响应超时，请检查上方连接状态。'],
  ['provider_disconnected', 'Codex 插件连接已断开，请检查上方连接状态。'],
  ['provider_error', 'Codex 插件操作未完成，请检查上方连接状态。'],
  ['DESKTOP_APP_READ_ARGUMENTS_REJECTED', 'Codex 未接受会话读取参数，请收集诊断日志反馈。'],
  ['DESKTOP_APP_READ_CURSOR_INVALID', '会话历史在读取时发生变化，请重新生成邀请。'],
  ['DESKTOP_APP_READ_THREAD_UNAVAILABLE', 'Codex 暂时无法读取所选会话，请在 Codex 中打开后重试。'],
  ['DESKTOP_APP_READ_HISTORY_INCOMPLETE', 'Codex 的读取接口未返回完整历史，请收集诊断日志反馈。'],
  ['desktop_read_failed', 'Codex 读取这条会话失败，请收集诊断日志反馈。'],
]);
const badge = state => { const b = el('span', t(labels[state] || state), 'badge'); b.dataset.state = state; return b; };
let menuThreadId = '', threadRequestId = 0;
// The manager reports conversation sources and installation status.
let threadSource = 'codex', threadSources = [{ id: 'codex', name: 'Codex' }];
const currentPluginStatus = () => threadSources.find(source => source.id === threadSource)?.pluginStatus;
const knownSourceNames = new Map([['codex', 'Codex']]);
const sourceName = id => knownSourceNames.get(id) ?? id;
const threadLists = new Map(), pendingThreadRequests = new Map();
function threadList(source = threadSource) {
  if (!threadLists.has(source)) threadLists.set(source, { threads: [], selectedId: '', explicitSelection: false, nextCursor: null, total: null,
    search: '', searchText: '', resultSearch: null, loadedMore: false, error: '', attached: undefined, request: null, searchTimer: null,
    collapsedProjects: new Set(), searchCollapsedProjects: new Set() });
  return threadLists.get(source);
}
function requestThreads(extra = {}, source = threadSource) {
  if (ws.readyState !== WebSocket.OPEN) return;
  const list = threadList(source);
  clearTimeout(list.searchTimer); list.searchTimer = null;
  if (list.request) pendingThreadRequests.delete(list.request.id);
  const request = { id: ++threadRequestId, source, search: list.search, cursor: extra.cursor ?? 0 };
  list.request = request; pendingThreadRequests.set(request.id, request);
  send({ type: 'threads', requestId: request.id, search: request.search, ...(source !== 'codex' ? { source } : {}), ...extra });
  if (source === threadSource) updateThreadPaging();
}
function settleThreadRequest(message) {
  const error = message.type === 'error';
  let source = message.source ?? 'codex';
  let request = pendingThreadRequests.get(message.requestId);
  if (message.requestId !== undefined) {
    if (!request) return null;
  } else if (error) {
    // Older managers cannot identify which request failed when multiple sources are loading.
    if (pendingThreadRequests.size > 1) return null;
    request = pendingThreadRequests.values().next().value;
    source = threadSource;
  } else {
    if (!threadSources.some(item => item.id === source)) return null;
    request = threadList(source).request;
    if (request && (request.search !== (message.search ?? '') || request.cursor !== (message.cursor ?? 0))) return null;
  }
  if (request) source = request.source;
  const list = threadList(source);
  if (request) { pendingThreadRequests.delete(request.id); list.request = null; }
  if ((request?.search ?? (error ? list.search : message.search ?? '')) !== list.search) return null;
  return { source, list };
}
const pluginSource = () => threadSource !== 'codex';
// The shared panel filters live rooms and share history by the same source.
let roomSource = 'codex';
const sourceOfThread = id => /^([a-z][a-z0-9-]{1,31}):/.exec(typeof id === 'string' ? id : '')?.[1] ?? 'codex';
function threadMark(source) {
  const mark = el('span', null, 'thread-mark'); mark.setAttribute('aria-hidden', 'true');
  mark.dataset.source = source;
  if (source === 'codex' || source === 'claude-code') {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 64 64'); svg.setAttribute('focusable', 'false');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `#icon-provider-${source}`); svg.append(use); mark.append(svg);
  } else mark.textContent = [...sourceName(source)][0] ?? '•';
  return mark;
}
const sourceOfRoom = room => typeof room.source === 'string' ? room.source : sourceOfThread(room.threadId);
const roomHostName = room => room?.sourceName || sourceName(room ? sourceOfRoom(room) : 'codex');
const roomSources = m => {
  const ids = new Set(threadSources.map(source => source.id));
  for (const room of m.rooms) ids.add(sourceOfRoom(room));
  for (const entry of m.history ?? []) ids.add(sourceOfThread(entry.threadId));
  return [...ids];
};
const roomTabsShown = m => roomSources(m).length > 1;
const inRoomSource = (m, source) => !roomTabsShown(m) || source === roomSource;
function sourceTab(id, selected, onSelect, onMove) {
  const tab = el('button', null, 'source-tab'); tab.type = 'button';
  tab.setAttribute('role', 'tab'); tab.dataset.source = id;
  tab.setAttribute('aria-selected', String(selected)); tab.tabIndex = selected ? 0 : -1;
  tab.onclick = () => onSelect(id);
  tab.onkeydown = event => { if (['ArrowLeft', 'ArrowRight'].includes(event.key)) { event.preventDefault(); onMove(event.key === 'ArrowRight' ? 1 : -1); } };
  return tab;
}
let pendingInviteLifetime = null, pendingShare = null;
let modeDraft = null, forkQuery = null, forkSequence = 0, forkDialog = null;
let pendingDefault = null, pendingDiscard = false;
const branchRecords = new Map(), branchLabels = new Map(), unverifiedBranches = new Set(), apiBranches = new Set();
const hasForks = () => Array.isArray(lastState?.forks);
function indexBranches(entries = [], apiEntries = []) {
  branchRecords.clear(); branchLabels.clear(); unverifiedBranches.clear(); apiBranches.clear();
  for (const entry of entries) {
    branchRecords.set(entry.sourceId, entry);
    if (entry.threadId) branchLabels.set(entry.threadId, 'Fork 分支');
    for (const old of entry.previous ?? []) branchLabels.set(old, '旧分支');
    if (entry.pending?.threadId) {
      unverifiedBranches.add(entry.pending.threadId);
      branchLabels.set(entry.pending.threadId, '待核对分支');
    }
  }
  for (const entry of apiEntries) {
    const id = entry.threadId ?? entry.pending?.threadId;
    if (id) { apiBranches.add(id); branchLabels.set(id, 'API 专属分支'); }
  }
}
const branchLabel = id => branchLabels.get(id) ?? (branchRecords.has(id) ? '原会话' : '');
function markBranch(parent, id) {
  const label = branchLabel(id);
  if (label) {
    const tag = el('span', t(label), 'badge');
    if (branchLabels.has(id)) tag.dataset.state = 'fork';
    parent.append(tag);
  }
}
const forkMode = id => hasForks() && !!id && !apiBranches.has(id) && (modeDraft?.threadId === id
  ? modeDraft.fork : !branchLabels.has(id) && lastState.settings?.forkByDefault === true);
const shareTarget = id => forkMode(id) ? branchRecords.get(id)?.threadId : id;
const inviteTarget = request => request.type === 'share-fork' ? request.expectedBranch : request.threadId;
let renderedThreadRows = [], ownerNameEdited = false;
const invitationInputs = new Map();
const attentionTargets = new Map();
const recoveryDecisions = new Map();
const attentionCopy = {
  guest: '访客申请加入', proposal: '协作消息待审批',
  unknown: '消息提交结果待核实', offline: '共享连接中断', connection: '公网入口不可用', 'lan-connection': '内网入口不可用', 'share-stopped': '共享已异常结束或到期', 'invite-recovery': '邀请恢复申请',
};
const perShare = () => lastState?.network?.perShare === true;
const defaultLan = () => lastState?.network?.intranetOnly === true;
const connectionFor = (lan, state = lastState) => state?.connections?.[lan ? 'lan' : 'public']
  ?? (lan === Boolean(state?.network?.intranetOnly) ? state?.connection : undefined);
const scopeFields = lan => perShare() ? { intranetOnly: lan } : {};
const networkWorkBusy = lan => (lan && networkSaving) || connectionAction?.lan === lan
  || Boolean(lastState?.networkBusyByScope?.[lan ? 'lan' : 'public'] ?? lastState?.networkBusy);
const scopeAllowed = lan => perShare() || lan === defaultLan();
const activeRoom = (threadId, lan) => threadId && (lastState?.rooms.find(room => room.threadId === threadId
  && room.state !== 'revoked' && (lan === undefined || Boolean(room.intranetOnly) === lan))
  ?? (lan !== false && lastState?.waitingLanRooms?.find(room => room.threadId === threadId)));
const threadCount = rooms => new Set(rooms.map(room => room.threadId ?? room.roomId)).size;
const savedScope = threadId => lastState?.history?.find(entry => entry.threadId === threadId)?.intranetOnly;
function selectedLan() {
  if (!perShare()) return defaultLan();
  const id = threadList().selectedId;
  if (scopeDraft?.threadId === id) return scopeDraft.lan;
  const target = shareTarget(id);
  const active = activeRoom(target);
  if (active) return activeRoom(target, true) === active;
  return savedScope(target) ?? defaultLan();
}
function scopeBadge(lan) {
  const tag = el('span', t(lan ? '内网' : lastState?.network?.localOnly ? '本机' : '公网'), 'badge');
  tag.dataset.state = lan ? 'lan' : 'public';
  return tag;
}
function hostBadge(room) {
  const tag = el('span', roomHostName(room), 'badge');
  tag.dataset.state = 'host-source';
  return tag;
}
function attentionLabel(kind, room) {
  if (kind === 'tool') return t('{host} 工具等待审批', { host: roomHostName(room) });
  return t(attentionCopy[kind]);
}
function openAttention(id) {
  if (!lastState) return false;
  const item = (lastState.attention ?? []).find(item => item.id === id);
  selectTab('shared', true);
  if (!item) { notice('该提醒已处理或失效。'); return true; }
  const room = lastState.rooms.find(room => room.roomId === item.roomId);
  if (room && sourceOfRoom(room) !== roomSource) { roomSource = sourceOfRoom(room); renderRooms(lastState); }
  const target = item.kind === 'connection' ? $('#public-connection') : item.kind === 'lan-connection' ? $('#lan-connection')
    : attentionTargets.get(`${item.id}:${item.itemId}`) ?? attentionTargets.get(item.roomId);
  if (target) {
    target.setAttribute('tabindex', '-1'); target.focus({ preventScroll: true });
    target.scrollIntoView?.({ block: 'nearest' });
  }
  return true;
}
// Native notifications carry an opaque attention ID, never a URL or a decision.
window.openCo2Attention = openAttention;
$('#attention-toggle').onclick = () => {
  const list = $('#attention-list'); list.hidden = !list.hidden;
  $('#attention-toggle').setAttribute('aria-expanded', String(!list.hidden));
};
const nativeNotifications = window.webkit?.messageHandlers?.notificationSettings;
$('#notification-settings').hidden = !nativeNotifications;
$('#notification-settings').onclick = () => nativeNotifications?.postMessage('enable');
function renderAttention(m) {
  const items = m.attention ?? [];
  const roomFor = item => m.rooms.find(room => room.roomId === item.roomId);
  const latest = items[0];
  $('#attention').hidden = items.length === 0;
  $('#attention-summary').textContent = latest ? t('{count} 项协作提醒 · {latest}', {
    count: items.reduce((n, item) => n + item.count, 0), latest: attentionLabel(latest.kind, roomFor(latest)),
  }) : '';
  $('#attention-toggle').setAttribute('aria-label', $('#attention-summary').textContent);
  $('#attention-list').replaceChildren(...items.map(item => {
    const row = button('', () => openAttention(item.id), 'attention-entry');
    const room = roomFor(item);
    const entry = room ?? (m.recoveryRequests ?? []).find(request => request.roomId === item.roomId);
    row.append(el('strong', attentionLabel(item.kind, room)), el('span', entry?.title ?? t('共享连接')), el('span', item.count, 'count'));
    return row;
  }));
}
const tabs = ['sessions', 'shared', 'settings', 'about'];
const tabCopy = {
  sessions: ['选择会话', '共享一条 Codex 会话，一起推进工作。'],
  shared: ['共享会话', '管理正在进行的共享，也可从历史重新分享。'],
  settings: ['设置', '让协作按照你的习惯进行。'],
  about: ['关于', '了解 Codex Co²，获取最新版本。'],
};
function selectTab(name, focus = false) {
  if (!tabs.includes(name)) return;
  if (activeTab === 'settings' && name !== 'settings') clearApiSecrets();
  activeTab = name; closeMenu();
  for (const tab of tabs) {
    const active = tab === name;
    $(`#tab-${tab}`).setAttribute('aria-selected', String(active));
    $(`#tab-${tab}`).setAttribute('tabindex', active ? '0' : '-1');
    $(`#panel-${tab}`).hidden = !active;
  }
  $('#page-title').textContent = t(tabCopy[name][0]);
  $('#page-description').textContent = t(tabCopy[name][1]);
  syncTipRotation();
  if (name === 'about') updateAction('info');
  if (focus) $(`#tab-${name}`).focus();
}
for (const [index, tab] of tabs.entries()) {
  $(`#tab-${tab}`).onclick = () => selectTab(tab);
  $(`#tab-${tab}`).onkeydown = event => {
    let next;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') next = (index + 1) % tabs.length;
    if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length;
    if (event.key === 'Home') next = 0;
    if (event.key === 'End') next = tabs.length - 1;
    if (next !== undefined) { event.preventDefault(); selectTab(tabs[next], true); }
  };
}
// Native Settings menu uses the same navigation, with no additional runtime access.
window.showCo2Settings = () => selectTab('settings', true);
window.showCo2About = () => { selectTab('about', true); return true; };

// Update capabilities belong to the native host. Browser clients only receive
// read-only version metadata; no web request can supply a download URL or path.
const nativeUpdates = window.webkit?.messageHandlers?.appUpdates;
let appInfo = window.co2AppInfo ?? null;
let nativeAppInfoReceived = Boolean(nativeUpdates && appInfo);
const updatePhases = new Set(['idle', 'checking', 'upToDate', 'available', 'downloading', 'extracting', 'ready', 'installing', 'error']);
let updateState = updatePhases.has(window.co2UpdateState?.phase) ? window.co2UpdateState : { phase: 'idle' };
let starDismissed = false;
try { starDismissed = localStorage.getItem('co2.starDismissed') === 'true'; } catch { /* Native preference is authoritative in the app. */ }
const updateMessage = {
  idle: '启动后每天检查新版本，也可随时手动检查。', checking: '正在检查更新…', upToDate: '当前已是最新版本。',
  available: '发现新版本：{version}', downloading: '正在下载更新…', extracting: '正在校验并准备更新…',
  ready: '更新已准备就绪。', installing: '正在安装更新，即将重新打开 Codex Co²…', error: '检查更新失败，请检查网络后重试。',
};
const versionLabel = (version, build) => `${version ? `v${version}` : t('未知版本')}${build ? ` · Build ${build}` : ''}`;
function updateAction(action, extra = {}) {
  if (!nativeUpdates) return false;
  nativeUpdates.postMessage({ action, ...extra }); return true;
}
function openProjectLink(link) {
  if (!['repository', 'releases', 'issues'].includes(link)) return;
  if (updateAction('openLink', { link })) return;
  const suffix = link === 'issues' ? '/issues/new?template=bug_report.yml' : link === 'releases' ? '/releases' : '';
  window.open?.(`https://github.com/SpaceCoder-Kafka/codex-co2${suffix}`, '_blank', 'noopener,noreferrer');
}
const nativeDiagnostics = window.webkit?.messageHandlers?.diagnosticLogs;
let diagnosticsSequence = 0, diagnosticsRequest = null, diagnosticsTimeout;
let diagnosticsStatus = '', diagnosticsFile = '';
function renderDiagnostics() {
  $('#collect-diagnostics').disabled = diagnosticsRequest !== null;
  $('#diagnostics-retry').disabled = diagnosticsRequest !== null;
  $('#diagnostics-dialog').setAttribute('aria-busy', String(diagnosticsRequest !== null));
  $('#diagnostics-status').textContent = t(diagnosticsStatus);
  $('#diagnostics-file').textContent = diagnosticsFile;
  $('#diagnostics-file').hidden = !diagnosticsFile;
}
window.co2DiagnosticsResult = result => {
  if (!result || diagnosticsRequest === null || result.requestId !== diagnosticsRequest) return;
  clearTimeout(diagnosticsTimeout); diagnosticsRequest = null;
  const validFile = typeof result.fileName === 'string' && /^Codex-Co2-diagnostics-\d{8}T\d{6}Z-[a-f0-9]{8}\.json$/.test(result.fileName);
  diagnosticsFile = result.ok === true && validFile ? result.fileName : '';
  diagnosticsStatus = diagnosticsFile
    ? result.revealed === true ? '日志已收集，已请求在文件管理器中选中文件。' : '日志已保存，但未能打开所在目录，请重新收集后重试。'
    : '日志收集失败，请检查运行目录权限后重试。';
  renderDiagnostics();
};
function collectDiagnostics() {
  if (diagnosticsRequest !== null) return;
  cancelInviteLifetime();
  if (!$('#diagnostics-dialog').open) $('#diagnostics-dialog').showModal();
  diagnosticsFile = '';
  if (!nativeDiagnostics && ws.readyState !== WebSocket.OPEN) {
    diagnosticsStatus = '管理连接已断开，请重新打开 Co² 后收集日志。'; renderDiagnostics(); return;
  }
  const requestId = ++diagnosticsSequence;
  diagnosticsRequest = requestId; diagnosticsStatus = '正在收集诊断日志…'; renderDiagnostics();
  diagnosticsTimeout = setTimeout(() => window.co2DiagnosticsResult({ requestId, ok: false }), 30000);
  if (nativeDiagnostics) {
    try { nativeDiagnostics.postMessage({ action: 'collect', requestId }); }
    catch { window.co2DiagnosticsResult({ requestId, ok: false }); }
  } else send({ type: 'collect-diagnostics', requestId });
}
$('#collect-diagnostics').onclick = $('#diagnostics-retry').onclick = collectDiagnostics;
$('#diagnostics-issue').onclick = () => openProjectLink('issues');
$('#diagnostics-close').onclick = () => $('#diagnostics-dialog').close();
function renderAbout() {
  const native = Boolean(nativeUpdates), supported = native && (appInfo?.canCheckUpdates ?? appInfo?.canUpdate) === true;
  const phase = updateState.phase;
  const available = ['available', 'ready'].includes(phase);
  const busy = ['checking', 'downloading', 'extracting', 'installing'].includes(phase);
  const target = versionLabel(updateState.version, updateState.build);
  $('#about-version').textContent = appInfo?.version ? t('版本 {version}', { version: versionLabel(appInfo.version, appInfo.build) }) : t('正在读取版本…');
  $('#about-channel').hidden = !appInfo?.channel;
  $('#about-channel').textContent = t(appInfo?.channel === 'source' ? '源码运行' : appInfo?.channel === 'preview' ? '预览版' : '正式版');
  $('#about-star').hidden = nativeAppInfoReceived ? appInfo.starDismissed === true : starDismissed;
  $('#nav-update').hidden = !['available', 'downloading', 'extracting', 'ready', 'installing'].includes(phase);
  $('#check-update').disabled = !supported || busy;
  $('#check-update').dataset.update = String(available);
  $('#check-update').setAttribute('aria-busy', String(busy));
  $('#check-update-icon').setAttribute('href', available ? '#icon-download' : '#icon-refresh');
  $('#check-update-label').textContent = available ? t(appInfo?.canUpdate === true ? '更新到 {version}' : '下载 {version}', { version: target }) : t(phase === 'checking' ? '正在检查…' : ['downloading', 'extracting', 'installing'].includes(phase) ? '正在更新…' : '检查更新');
  $('#cancel-update').hidden = !native || !['checking', 'downloading', 'extracting', 'ready'].includes(phase);
  $('#cancel-update').disabled = false;
  $('#check-again').hidden = !supported || !available;
  $('#check-again').disabled = false;
  $('#about-update-status').dataset.phase = phase;
  $('#about-update-message').textContent = !native ? t('源码运行不支持应用内更新，请从 GitHub 下载 macOS 安装包。')
    : t(updateState.message || updateMessage[phase], { version: target });
  const showProgress = ['downloading', 'extracting'].includes(phase);
  $('#about-update-progress').hidden = !showProgress;
  if (Number.isFinite(updateState.progress)) {
    const progress = Math.max(0, Math.min(1, updateState.progress));
    $('#about-update-progress').value = progress;
    $('#about-update-progress').setAttribute('aria-valuetext', `${Math.round(progress * 100)}%`);
    if (showProgress) $('#about-update-message').textContent += ` ${Math.round(progress * 100)}%`;
  }
  else $('#about-update-progress').removeAttribute?.('value');
  const checked = new Date(updateState.lastChecked ?? NaN);
  $('#about-last-check').textContent = Number.isNaN(checked.getTime()) ? '' : t('上次检查：{time}', { time: checked.toLocaleString(i18n.language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) });
  $('#about-update-note').textContent = native ? t('更新会重新打开 Co²；仍有共享时，将先请你确认结束共享。') : t('协作者无需安装应用，在浏览器打开邀请即可加入。');
}
window.receiveCo2AppInfo = info => {
  if (!info || typeof info !== 'object') return;
  if (nativeAppInfoReceived && !nativeUpdates) return;
  appInfo = info; nativeAppInfoReceived = Boolean(nativeUpdates); renderAbout();
};
window.receiveCo2UpdateState = state => {
  if (!state || !updatePhases.has(state.phase)) return;
  updateState = state; renderAbout();
};
function checkUpdates() {
  if (!nativeUpdates || (appInfo?.canCheckUpdates ?? appInfo?.canUpdate) !== true || ['checking', 'downloading', 'extracting', 'installing'].includes(updateState.phase)) return;
  updateState = { phase: 'checking', lastChecked: updateState.lastChecked }; renderAbout(); updateAction('check');
}
$('#check-update').onclick = () => {
  if ($('#check-update').disabled) return;
  if (['available', 'ready'].includes(updateState.phase)) {
    if (appInfo?.canUpdate !== true) { openProjectLink('releases'); return; }
    updateState = { ...updateState, phase: 'downloading', message: undefined }; renderAbout(); updateAction('install');
  } else checkUpdates();
};
$('#check-again').onclick = checkUpdates;
$('#cancel-update').onclick = () => {
  if ($('#cancel-update').disabled || !['checking', 'downloading', 'extracting', 'ready'].includes(updateState.phase)) return;
  $('#cancel-update').disabled = true; updateAction('cancel');
};
$('#about-repository').onclick = $('#about-star-link').onclick = () => openProjectLink('repository');
$('#about-releases').onclick = () => openProjectLink('releases');
$('#dismiss-star').onclick = () => {
  starDismissed = true;
  if (appInfo) appInfo = { ...appInfo, starDismissed: true };
  if (!updateAction('dismissStar')) { try { localStorage.setItem('co2.starDismissed', 'true'); } catch { /* Dismissal still works for this visit. */ } }
  $('#about-star').hidden = true;
};
if (nativeUpdates) updateAction('info');
const nativeBackground = window.webkit?.messageHandlers?.backgroundService;
let backgroundState = window.co2BackgroundState, backgroundSaving = false;
const backgroundLabels = {
  running: '后台服务正在运行', disabled: '后台运行已关闭，退出应用后停止服务',
  'requires-approval': '请在系统设置中允许 Co² 后台运行', unavailable: '后台服务暂不可用',
  starting: '正在启动后台服务…', stopped: '后台服务已停止',
  foreground: '当前以前台方式运行。退出 Co² 后共享暂停；重新打开后可申请恢复。',
  'pending-restart': '下次打开应用后启用后台运行。',
};
function renderBackground() {
  const foreground = backgroundState?.foregroundOnly === true;
  $('#background-setting').hidden = !nativeBackground;
  $('#background-title').textContent = t(foreground ? '共享恢复记录' : '后台运行');
  $('#background-description').textContent = t(foreground ? '服务随管理应用运行，退出应用后暂停共享。' : '退出管理界面后继续共享；电脑登录后自动启动本机服务。');
  $('#background-toggle-label').textContent = t(foreground ? '保留邀请恢复记录' : '后台运行并自动恢复共享服务');
  $('#background-hint').textContent = t(foreground ? '开启后，已获准的访客可用原浏览器和有效的内网邀请返回。关闭会撤销已保存的恢复资格。' : '默认开启。关闭后，退出应用会停止服务，且不再后台自启动。停止共享始终立即撤销访问。');
  $('#background-enabled').checked = backgroundState?.enabled !== false;
  $('#background-enabled').disabled = !nativeBackground || backgroundState?.supported !== true || backgroundSaving;
  $('#background-status').textContent = t(backgroundSaving ? '正在保存…'
    : foreground && backgroundState?.enabled === false ? '恢复记录已关闭，退出应用后停止共享。'
    : backgroundState?.message || backgroundLabels[backgroundState?.status] || '正在读取后台运行状态…');
  const registrationError = backgroundState?.registrationError;
  if (!backgroundSaving && backgroundState?.status === 'unavailable' && registrationError
    && typeof registrationError.domain === 'string' && /^[A-Za-z0-9._-]{1,120}$/.test(registrationError.domain)
    && Number.isSafeInteger(registrationError.code)) {
    $('#background-status').textContent += ` (${registrationError.domain}: ${registrationError.code})`;
  }
  $('#background-system-settings').hidden = !nativeBackground || backgroundState?.status !== 'requires-approval';
}
window.receiveCo2BackgroundState = value => {
  if (!nativeBackground || !value || typeof value.enabled !== 'boolean' || typeof value.supported !== 'boolean'
    || !Object.hasOwn(backgroundLabels, value.status)) return;
  backgroundState = value; backgroundSaving = value.saving === true; renderBackground(); renderUsageTips();
};
$('#background-enabled').onchange = () => {
  if (!nativeBackground || backgroundSaving || backgroundState?.supported !== true) return;
  const enabled = $('#background-enabled').checked;
  backgroundSaving = true; renderBackground();
  try { nativeBackground.postMessage({ action: 'set', enabled }); }
  catch { backgroundSaving = false; backgroundState = { ...backgroundState, message: '后台运行设置未能保存，请重试。' }; renderBackground(); }
};
if (nativeBackground) nativeBackground.postMessage({ action: 'status' });
$('#background-system-settings').onclick = () => nativeBackground?.postMessage({ action: 'settings' });
$('#new-share').onclick = $('#empty-browse').onclick = () => selectTab('sessions', true);
$('#edit-profile').onclick = () => { selectTab('settings'); $('#owner-name').focus(); };
$('#edit-share-limit').onclick = () => {
  selectTab('settings');
  $('#share-limit-setting').scrollIntoView({ block: 'center' });
  ($('#share-limit-mode').value === 'unlimited' ? $('#share-limit-mode') : $('#share-limit')).focus();
};
$('#share-limit-mode').value = 'limited';
$('#share-limit').value = '10';
// The API is configured only over the authenticated loopback manager socket.
// Do not retain credentials in lastState, browser storage or diagnostics.
let apiEditing = null, apiPending = false, apiPendingEnabled, apiNetworkDirty = false, apiStatus = '';
const apiLines = id => [...new Set($(id).value.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
function clearApiSecrets() {
  $('#api-created').hidden = true;
  $('#api-regenerate').checked = false;
  for (const id of ['#api-key', '#api-secret', '#api-cert', '#api-private']) $(id).value = '';
}
function apiFeedback(message, error = false) {
  apiStatus = message;
  $('#api-status').dataset.error = String(error);
  $('#api-status').textContent = t(message);
}
function apiSend(action, data = {}) {
  if (apiPending || disconnected || ws.readyState !== WebSocket.OPEN) return;
  apiPending = true;
  apiPendingEnabled = action === 'configure' || action === 'add' ? data.enabled : undefined;
  apiFeedback('正在保存…');
  send({ type: 'share-api', action, data });
  renderShareApi();
}
function editApiKey(key) {
  clearApiSecrets();
  apiEditing = key?.id ?? 'new';
  $('#api-roots').value = key?.roots.join('\n') ?? '';
  $('#api-name').value = key?.name ?? '';
  $('#api-options').open = Boolean(key);
  apiFeedback('');
  renderShareApi();
  $('#api-roots').focus();
}
function apiNetworkFields() {
  const cert = $('#api-cert').value.trim(), privateKey = $('#api-private').value.trim();
  return { enabled: true, port: Number($('#api-port').value), origins: apiLines('#api-origins'),
    address: $('#api-address').value || undefined, ...(cert || privateKey ? { cert, privateKey }
      : $('#api-regenerate').checked ? { regenerate: true } : {}) };
}
function renderShareApi() {
  const api = lastState?.shareApi;
  $('#api-setting').hidden = !api;
  if (!api) return;
  const blocked = disconnected || apiPending || api.failed === true;
  const first = !api.keys.length;
  const editing = apiEditing !== null;
  $('#api-enabled').disabled = blocked;
  $('#api-enabled').checked = apiPendingEnabled ?? (api.enabled || editing && first);
  $('#api-content').hidden = !api.enabled && !editing && !api.keys.length;
  $('#api-editor').hidden = !editing;
  $('#api-add').hidden = editing;
  $('#api-add').disabled = blocked;
  $('#api-save-key').textContent = t(apiEditing !== 'new' ? '保存' : api.enabled ? '创建 Key' : '启用并创建 Key');
  $('#api-secret-row').hidden = apiEditing !== 'new';
  $('#api-choose').hidden = !window.webkit?.messageHandlers?.apiProject;
  for (const id of ['#api-save-key', '#api-cancel', '#api-choose', '#api-save-network', '#api-show-cert']) $(id).disabled = blocked;
  $('#api-url-row').hidden = !api.online;
  $('#api-url').value = api.endpoint ?? '';
  $('#api-show-cert').hidden = !api.hasCertificate;
  $('#api-save-network').hidden = !api.keys.length || editing;
  $('#api-save-network').textContent = t(api.enabled ? '保存接口设置' : '启用接口');
  $('#api-regenerate-row').hidden = !api.hasCertificate;
  $('#api-network').hidden = editing && apiEditing !== 'new';
  const apiError = !apiPending && api.error;
  $('#api-status').textContent = t(apiError && $('#api-status').dataset.error !== 'true' ? apiError : apiStatus || apiError || '');
  const checks = (lastState.apiForks ?? []).filter(entry => entry.pending);
  $('#api-checks').hidden = !checks.length;
  $('#api-checks').replaceChildren(...checks.map(entry => {
    const item = el('div', null, 'api-key-row'), info = el('div');
    info.append(el('strong', t('API 分支待核对')), el('p', entry.sourceId, 'muted'),
      el('p', entry.pending.threadId ? t('请在宿主中打开待核对分支 {id}。', { id: entry.pending.threadId })
        : t('上次创建结果未知，请先在宿主中核对。'), 'muted'));
    const review = button('处理待核对记录', () => openForkDialog(true, entry), 'text-button');
    review.disabled = blocked || pendingDiscard || !!forkDialog;
    item.append(info, review);
    return item;
  }));
  if (!apiNetworkDirty && !api.failed) {
    $('#api-port').value = String(api.port);
    $('#api-origins').value = api.origins.join('\n');
  }
  const candidates = lanCandidates();
  const fixed = lastState.network?.lanAddress;
  const selected = fixed || (apiNetworkDirty && $('#api-address').value) || api.address
    || (candidates.size === 1 ? candidates.keys().next().value : '');
  fillAddresses($('#api-address'), selected);
  $('#api-address-row').hidden = candidates.size === 1 && candidates.has(selected) && !api.error;
  $('#api-address').disabled = blocked || !!fixed;
  const rows = api.keys.map(key => {
    const item = el('div', null, 'api-key-row');
    const info = el('div');
    info.append(el('strong', key.name), el('p', key.roots.join('\n'), 'muted'));
    const edit = button('编辑', () => editApiKey(key), 'text-button');
    const toggle = button(key.enabled ? '停用' : '启用', () => apiSend('edit', { id: key.id, enabled: !key.enabled }));
    edit.disabled = toggle.disabled = blocked || editing;
    item.append(info, edit, toggle);
    if (!key.enabled) {
      const remove = button('删除', () => {
        remove.textContent = t('确认删除');
        remove.onclick = () => apiSend('remove', { id: key.id });
      }, 'danger');
      remove.disabled = blocked || editing;
      item.append(remove);
    }
    return item;
  });
  $('#api-keys').replaceChildren(...rows);
}
$('#api-enabled').onchange = () => {
  clearApiSecrets();
  if (!$('#api-enabled').checked) {
    apiEditing = null;
    if (lastState?.shareApi?.enabled) apiSend('configure', { enabled: false });
    else renderShareApi();
  } else if (!lastState.shareApi.keys.length) editApiKey();
  else apiSend('configure', apiNetworkFields());
};
$('#api-add').onclick = () => editApiKey();
$('#api-cancel').onclick = () => {
  clearApiSecrets(); apiEditing = null; apiNetworkDirty = false; apiFeedback(''); renderShareApi();
};
$('#api-choose').onclick = () => window.webkit?.messageHandlers?.apiProject?.postMessage('choose');
window.co2ApiProjects = paths => {
  if (apiEditing && Array.isArray(paths)) $('#api-roots').value = [...new Set([...apiLines('#api-roots'), ...paths])].join('\n');
};
$('#api-save-key').onclick = () => {
  const roots = apiLines('#api-roots'), name = $('#api-name').value.trim() || undefined;
  if (!roots.length) { apiFeedback('请填写已存在的项目绝对路径，每行一个。', true); return; }
  if (apiEditing === 'new') apiSend('add', { name, roots, secret: $('#api-secret').value || undefined, ...apiNetworkFields() });
  else if (apiEditing) apiSend('edit', { id: apiEditing, name, roots });
};
$('#api-hide-key').onclick = clearApiSecrets;
$('#api-show-cert').onclick = () => {
  if ($('#api-public-row').hidden) apiSend('certificate');
  else $('#api-public-row').hidden = true;
};
for (const id of ['#api-port', '#api-origins', '#api-address']) $(id).oninput = () => { apiNetworkDirty = true; };
$('#api-save-network').onclick = () => apiSend('configure', apiNetworkFields());
for (const [control, field] of [['url', 'url'], ['key', 'key'], ['cert', 'public']]) {
  $('#api-copy-' + control).onclick = async () => {
    const input = $('#api-' + field);
    if (!input.value) return;
    try { await navigator.clipboard.writeText(input.value); apiFeedback('已复制'); }
    catch { input.focus(); input.select(); apiFeedback('已选中，请手动复制。'); }
  };
}
function apiResult(m) {
  apiPending = false;
  apiPendingEnabled = undefined;
  if (m.type === 'error') apiFeedback(m.message, true);
  else if (m.action === 'certificate') {
    $('#api-public-row').hidden = false;
    $('#api-public').value = m.certificate;
    apiFeedback('');
  } else {
    clearApiSecrets();
    apiEditing = null;
    apiNetworkDirty = false;
    $('#api-public-row').hidden = true;
    if (m.secret && activeTab === 'settings') {
      $('#api-created').hidden = false;
      $('#api-key').value = m.secret;
    }
    apiFeedback('开放 API 设置已保存。');
  }
  renderShareApi();
}

function renderShareLimit(settings) {
  if (settings && !shareLimitDirty && !shareLimitSaving) {
    $('#share-limit-mode').value = settings.shareLimit === null ? 'unlimited' : 'limited';
    if (settings.shareLimit !== null) $('#share-limit').value = String(settings.shareLimit);
  }
  $('#share-limit').hidden = $('#share-limit').disabled = $('#share-limit-mode').value === 'unlimited';
  $('#save-share-limit').disabled = shareLimitSaving || disconnected;
  $('#share-limit-status').textContent = t(shareLimitStatus);
  if (settings && shareLimitAlert && settings.shareLimit !== shareLimitAlert.limit) shareLimitAlert = null;
  $('#share-limit-alert').hidden = !shareLimitAlert;
  $('#share-limit-message').textContent = shareLimitAlert ? t('已达到同时共享上限（{limit} 条）', shareLimitAlert) : '';
}
const editShareLimit = () => { shareLimitDirty = true; shareLimitStatus = ''; renderShareLimit(); };
$('#share-limit-mode').onchange = editShareLimit;
$('#share-limit').oninput = editShareLimit;
$('#save-share-limit').onclick = () => {
  if (shareLimitSaving || disconnected || ws.readyState !== WebSocket.OPEN) return;
  const shareLimit = $('#share-limit-mode').value === 'unlimited' ? null : Number($('#share-limit').value);
  if (shareLimit !== null && (!Number.isSafeInteger(shareLimit) || shareLimit < 1)) {
    shareLimitStatus = '请输入大于 0 的整数，或选择无限制。'; renderShareLimit(); $('#share-limit').focus(); return;
  }
  shareLimitDirty = true; shareLimitSaving = true; shareLimitStatus = '正在保存…'; renderShareLimit();
  send({ type: 'set-share-limit', shareLimit });
};
const exportOptions = document.querySelectorAll('[data-export-group]');
let pendingExportOption;
function renderExportSettings() {
  const policy = lastState?.settings?.exportPolicy;
  for (const control of exportOptions) {
    const group = control.getAttribute('data-export-group');
    control.checked = pendingExportOption?.option === control.value ? pendingExportOption.enabled
      : !policy || policy[group].includes(control.value);
    control.disabled = !lastState?.settings || disconnected || !!pendingExportOption || ws.readyState !== WebSocket.OPEN;
  }
  $('#export-setting-status').textContent = pendingExportOption ? t('正在保存…')
    : policy?.formats.length === 0 ? t('已关闭所有会话导出方式。')
    : policy?.attachments.length === 0 ? t('导出时仅保留消息和所选执行记录，不含附件原件。') : '';
}
for (const control of exportOptions) {
  control.onchange = () => {
    if (control.disabled) { renderExportSettings(); return; }
    pendingExportOption = { group: control.getAttribute('data-export-group'), option: control.value, enabled: control.checked };
    renderExportSettings();
    send({ type: 'set-export-option', ...pendingExportOption });
  };
}
const admissionSwitches = {
  visitor: { control: $('#auto-admit-visitors'), setting: 'autoAdmitVisitors', operation: 'set-auto-admit-visitors' },
  agent: { control: $('#auto-admit-agents'), setting: 'autoAdmitAgents', operation: 'set-auto-admit-agents' },
};
function renderAdmission() {
  for (const { control, setting } of Object.values(admissionSwitches)) {
    const enabled = lastState?.settings?.[setting];
    control.checked = pendingAdmission?.setting === setting ? pendingAdmission.enabled : enabled === true;
    control.disabled = typeof enabled !== 'boolean' || disconnected || Boolean(pendingAdmission) || ws.readyState !== WebSocket.OPEN;
  }
}
for (const { control, setting, operation } of Object.values(admissionSwitches)) {
  control.onchange = () => {
    if (control.disabled) { renderAdmission(); return; }
    pendingAdmission = { setting, operation, enabled: control.checked };
    renderAdmission();
    send({ type: operation, enabled: pendingAdmission.enabled });
  };
}
const messageApprovalSwitches = { visitor: $('#require-approval'), agent: $('#require-agent-approval') };
function renderMessageApproval(policy = lastState?.settings?.messageApproval) {
  for (const [role, control] of Object.entries(messageApprovalSwitches)) {
    control.checked = pendingMessageApproval?.role === role ? pendingMessageApproval.required : (policy?.[role] ?? role === 'agent');
    control.disabled = !policy || disconnected || Boolean(pendingMessageApproval) || ws.readyState !== WebSocket.OPEN;
  }
}
for (const [role, control] of Object.entries(messageApprovalSwitches)) {
  control.onchange = () => {
    if (control.disabled) { renderMessageApproval(); return; }
    pendingMessageApproval = { role, required: control.checked };
    renderMessageApproval();
    send({ type: 'set-message-approval', ...pendingMessageApproval });
  };
}
function networkChangeBlocked() {
  return disconnected || ws.readyState !== WebSocket.OPEN || !lastState?.network?.configurable
    || networkWorkBusy(true) || connectionFor(true)?.state === 'connecting'
    || Boolean(pendingShare && (pendingShare.intranetOnly ?? defaultLan())) || Boolean(pendingInviteLifetime);
}
function openLanAddressPicker() {
  if (!lastState?.network?.configurable) { notice('访问范围由启动参数管理，请退出后调整启动参数。', 'error'); return; }
  renderNetwork(); selectTab('settings');
  const picker = $('#lan-address');
  $('#lan-address-row').scrollIntoView({ block: 'center' }); picker.focus();
  if (picker.disabled) return;
  // Keep the native picker in the click's user activation. Older WebViews
  // expose the same choices as a list when they cannot open a popup.
  try {
    if (typeof picker.showPicker === 'function') { picker.showPicker(); return; }
  } catch {}
  picker.setAttribute('size', String(Math.min(6, Math.max(2, picker.children.length))));
  $('#lan-address-row').scrollIntoView({ block: 'center' });
}
const closeLanAddressPicker = () => $('#lan-address').removeAttribute('size');
const lanCandidates = () => new Map((lastState?.network?.interfaces ?? []).map(item => [item.address, item]));
function fillAddresses(picker, address) {
  const candidates = lanCandidates();
  const selected = candidates.has(address) ? address : '';
  const options = [el('option', t(candidates.size ? '选择内网地址' : '未找到可用内网地址'))]; options[0].value = '';
  for (const item of candidates.values()) {
    const option = el('option', `${item.address} (${item.name})`); option.value = item.address; options.push(option);
  }
  if (picker.children.length !== options.length || options.some((option, index) =>
    option.value !== picker.children[index].value || option.textContent !== picker.children[index].textContent)) {
    picker.replaceChildren(...options);
  }
  if (picker.value !== selected) picker.value = selected;
}
function renderNetwork() {
  const network = lastState?.network, candidates = lanCandidates();
  if (!networkDirty && !networkSaving) {
    networkDraft = network?.lanAddress ?? (candidates.size === 1 ? candidates.keys().next().value : '');
  }
  fillAddresses($('#lan-address'), networkDraft);
  const selected = $('#lan-address').value;
  const moving = Boolean(network?.lanAddress && selected && selected !== network.lanAddress);
  const blocked = networkChangeBlocked();
  $('#lan-address-row').hidden = $('#network-actions').hidden = !network?.configurable;
  $('#lan-address').disabled = blocked;
  $('#save-network').disabled = blocked || !selected || selected === network?.lanAddress;
  $('#save-network').setAttribute('aria-busy', String(networkSaving));
  $('#save-network').textContent = t(networkSaving ? '正在保存…' : moving ? '在新地址继续共享' : '保存内网地址');
  $('#network-current').textContent = t(!network ? '正在读取访问范围…' : perShare()
    ? '生成邀请时选择访问范围。更改内网地址或重建入口只影响对应网络的邀请。'
    : '访问范围由启动参数管理，请退出后调整启动参数。');
  const note = !network?.configurable ? ''
    : networkWorkBusy(true) || connectionFor(true)?.state === 'connecting' ? '网络操作进行中，请稍候…'
    : moving || (network.lanAddress && !candidates.has(network.lanAddress))
      ? '换址后请发送新邀请。使用名称邀请的访客只需打开一次，页面会自动连接并核验已保存的身份。'
    : networkDirty ? '尚未保存，内网邀请仍使用原地址。'
    : '访客通过内网主机名或 IP 加入。会话内容已端到端加密，但页面经 HTTP 传输，可能被同一网络中的攻击者篡改；访客系统通知不可用。';
  $('#network-note').textContent = t(note); $('#network-status').textContent = t(networkStatus);
}
$('#lan-address').onchange = () => {
  closeLanAddressPicker();
  if (networkChangeBlocked()) { renderNetwork(); return; }
  networkDraft = $('#lan-address').value; networkDirty = true; networkStatus = ''; renderNetwork();
};
$('#lan-address').onblur = closeLanAddressPicker;
$('#lan-address').onkeydown = event => {
  if (event.key === 'Escape') closeLanAddressPicker();
};
$('#save-network').onclick = () => {
  if (networkChangeBlocked() || networkDraft === lastState?.network?.lanAddress) return;
  if (!lanCandidates().has(networkDraft)) {
    networkStatus = '请选择当前可用的内网地址。'; renderNetwork(); $('#lan-address').focus(); return;
  }
  networkSaving = true; networkStatus = '正在保存…'; renderRooms(lastState);
  send({ type: 'set-network-mode', intranetOnly: true, lanAddress: networkDraft });
};
const updateProfileName = () => { $('#profile-name').textContent = $('#owner-name').value.trim() || t('前往设置填写名称'); };
$('#owner-name').oninput = () => {
  ownerNameEdited = true; updateProfileName();
  nameHint = '使用你填写的名称为新共享署名，1–40 个字符。'; $('#name-hint').textContent = t(nameHint);
};
// Only a display-name suggestion, never an identity or an account capability.
// A delayed native suggestion must not replace anything the user has edited.
window.setCo2SuggestedName = name => {
  if (ownerNameEdited || $('#owner-name').value.trim() || typeof name !== 'string') return;
  const trimmed = name.trim();
  if (!trimmed || [...trimmed].length > 40 || /[\u0000-\u001f\u007f-\u009f]/u.test(name)) return;
  $('#owner-name').value = trimmed; updateProfileName();
  nameHint = '已使用本机用户名，可修改新共享的消息署名。'; $('#name-hint').textContent = t(nameHint);
};
function publicProgress(state) {
  if (pendingShare?.intranetOnly || (!pendingShare && connectionAction?.lan)) return;
  const current = connectionFor(false, state);
  if (current?.stage === 'recheck') return '正在检查公网连接…';
  if (current?.state !== 'connecting') return;
  if (current.stage === 'dns-check') return '正在复查公网域名…';
  if (current.stage === 'dns-retry') return '正在更换公网入口…';
  if (current.stage === 'health') return '正在检查公网连接…';
  if (current.stage === 'tunnel') return '正在建立公网入口…';
}
const shareBlocked = lan => disconnected || ws.readyState !== WebSocket.OPEN || Boolean(pendingShare)
  || Boolean(pendingInviteLifetime) || !scopeAllowed(lan) || networkWorkBusy(lan) || connectionFor(lan)?.state === 'connecting';
const forkReasons = {
  busy: '请等待原会话本轮结束后重试。',
  closed: '请先在宿主中打开原会话，再重新检测。',
  cli: '请检查 Claude Code 命令行是否支持后台会话。',
  bridge: '请检查 Codex 连接及桥接插件是否支持 Fork。',
  empty: '原会话还没有可分叉的消息。',
  version: '当前宿主或插件版本无法使用原生 Fork。',
  workspace: '原项目目录不可用，请先在宿主中检查。',
};
const forkBridgeIssue = () => {
  const desktop = lastState?.desktop;
  if (threadSource !== 'codex' || forkQuery?.reason !== 'bridge' || desktop?.transport !== 'desktop-app-tools') return;
  if (!desktop.connected) return 'disconnected';
  return desktop.forkSupport;
};
function renderShareMode(selected, lan) {
  const id = selected?.id, fork = forkMode(id), record = branchRecords.get(id);
  const locked = disconnected || !id || apiBranches.has(id) || !!pendingShare || !!pendingInviteLifetime || pendingDiscard || !!forkDialog;
  $('#fork-setting').hidden = $('#share-mode').hidden = $('#menu-direct').hidden = $('#menu-mode').hidden = !hasForks();
  $('#fork-default').checked = pendingDefault ?? lastState?.settings?.forkByDefault === true;
  $('#fork-default').disabled = disconnected || !hasForks() || pendingDefault !== null;
  $('#mode-direct').checked = !fork; $('#mode-fork').checked = fork;
  $('#mode-direct').disabled = $('#mode-fork').disabled = $('#menu-direct').disabled = $('#menu-mode').disabled = locked;
  $('#menu-direct').setAttribute('aria-checked', String(!fork));
  $('#menu-mode').setAttribute('aria-checked', String(fork));
  if (!hasForks()) return false;
  const current = record?.threadId, pending = record?.pending;
  const issuing = pendingShare?.type === 'share-fork' && pendingShare.threadId === id;
  const needsNative = fork && !current && !pending && !lastState.forkStoreFailed;
  if (needsNative && !locked && forkQuery?.threadId !== id && ws.readyState === WebSocket.OPEN) {
    forkQuery = { threadId: id, requestId: ++forkSequence };
    send({ type: 'fork-status', ...forkQuery });
  }
  const probe = forkQuery?.threadId === id ? forkQuery : null;
  const issue = probe && forkBridgeIssue();
  const blocked = fork && (lastState.forkStoreFailed || (needsNative && probe?.status !== 'native'));
  const inUse = current && activeRoom(current);
  let note = t(apiBranches.has(id) ? '接口专属分支只能通过原会话 ID 申请邀请。' : '追问写入所选会话。');
  if (fork) {
    if (lastState.forkStoreFailed) note = t('无法安全读取或保存分支记录，请检查本机运行目录。');
    else if (blocked && issue === 'legacy') note = t('Codex 仍在使用旧版桥接。若重新打开无效，请保存工作，重启 ChatGPT Desktop 后再连接 Codex。');
    else if (blocked && issue === 'unavailable') note = t('当前 Codex 未提供同目录 Fork，请检查 Desktop 版本。');
    else if (blocked && issue === 'disconnected') note = t('请先在上方连接 Codex，连接后会自动检测 Fork。');
    else if (blocked) note = !probe?.status ? t('正在检测原生 Fork…')
      : t(forkReasons[probe.reason] ?? '当前无法使用原生 Fork，请检查宿主和插件。');
    else if (issuing && pending && pendingShare.resumeOperation) note = t('正在核对分支…');
    else if (issuing && current && !pending && current !== pendingShare.rebuildFrom) note = t('分支已就绪，正在生成邀请。');
    else if (issuing && (!current || pendingShare.rebuildFrom)) note = t('正在创建并验证分支…');
    else if (current) note = t('复用现有分支。新访客能看到分支中已有的讨论。');
    else if (pending) note = t('先核对上次创建结果，验证成功后才生成邀请。');
    else note = t('追问写入新分支。项目文件和执行权限仍可能共用。');
  }
  $('#mode-note').textContent = note;
  $('#mode-note').title = fork && current ? current : '';
  const warnings = [];
  if (fork && activeRoom(id)) warnings.push(t('正常邀请仍有效，追问会写入原会话。'));
  $('#fork-rebuild').textContent = t(inUse ? '停止共享后可重建分支' : '重建分支');
  if (fork && pending && !pendingShare) warnings.push(pending.threadId
    ? t('请在宿主中打开待核对分支 {id}。', { id: pending.threadId })
    : t('上次创建结果未知，请先在宿主中核对。'));
  $('#fork-warning').hidden = !warnings.length;
  $('#fork-warning').textContent = warnings.join(' ');
  $('#fork-retry').hidden = !needsNative || !blocked || !probe?.status;
  $('#fork-retry').textContent = t(issue === 'legacy' ? '重新打开桥接插件' : '重新检测');
  $('#fork-retry').disabled = locked || issue === 'legacy' && (desktopReconnectBusy || !!lastState.networkBusy);
  $('#fork-rebuild').hidden = !fork || !current || !!pending;
  $('#fork-resume').hidden = !fork || !current || !pending;
  $('#fork-rebuild').disabled = $('#fork-resume').disabled = locked || !!inUse || shareBlocked(lan);
  $('#fork-discard').hidden = !fork || !pending;
  $('#fork-discard').disabled = locked;
  return blocked || unverifiedBranches.has(id) || apiBranches.has(id);
}
function chooseMode(fork) {
  modeDraft = { threadId: threadList().selectedId, fork };
  forkQuery = null;
  updateShare();
}
for (const fork of [false, true]) {
  const radio = $(fork ? '#mode-fork' : '#mode-direct');
  radio.onchange = () => { if (radio.checked && !radio.disabled) chooseMode(fork); };
}
$('#menu-direct').onclick = () => chooseMode(false);
$('#menu-mode').onclick = () => chooseMode(true);
$('#fork-retry').onclick = () => {
  if ($('#fork-retry').hidden || $('#fork-retry').disabled || ws.readyState !== WebSocket.OPEN) return;
  if (forkBridgeIssue() === 'legacy') {
    refreshingForkBridge = true;
    reconnectDesktop($('#fork-retry'));
    updateShare();
  } else chooseMode(true);
};
$('#fork-default').onchange = () => {
  if ($('#fork-default').disabled) return;
  pendingDefault = $('#fork-default').checked;
  send({ type: 'set-fork-default', enabled: pendingDefault });
  updateShare();
};
const updateShare = () => {
  const selected = threadList().threads.find(thread => thread.id === threadList().selectedId);
  const exportButton = $('#export-thread');
  exportButton.hidden = lastState?.settings?.exportPolicy?.formats.length === 0;
  exportButton.disabled = exportButton.hidden || !selected || selected.available === false || disconnected;
  const lan = selectedLan();
  const id = selected?.id, target = shareTarget(id), blocked = renderShareMode(selected, lan);
  const active = activeRoom(target, lan), other = activeRoom(target, !lan);
  const local = lastState?.network?.localOnly;
  $('#share-scope').hidden = !perShare();
  $('#scope-public-label').textContent = t(local ? '本机访问' : '公网访问');
  $('#scope-public').checked = !lan;
  $('#scope-lan').checked = lan;
  const locked = disconnected || !perShare() || !!pendingShare || !!pendingInviteLifetime;
  $('#scope-public').disabled = $('#scope-lan').disabled = locked;
  const disabled = scope => apiBranches.has(id) || (activeRoom(target, scope) ? disconnected || !!pendingShare
    : !selected || blocked || pendingDiscard || (!forkMode(id) && selected.available === false) || shareBlocked(scope));
  $('#share').disabled = disabled(lan);
  $('#menu-share').hidden = !scopeAllowed(false);
  $('#menu-share').disabled = disabled(false);
  $('#menu-share-lan').hidden = !scopeAllowed(true);
  $('#menu-share-lan').disabled = disabled(true);
  $('#menu-share-label').textContent = t(activeRoom(target, false) ? local ? '查看已有邀请' : '查看公网邀请'
    : local ? '生成本机邀请' : '生成公网邀请');
  $('#menu-share-lan-label').textContent = t(activeRoom(target, true) ? '查看内网邀请' : '生成内网邀请');
  $('#scope-note').textContent = t(!other || local ? '访客仅能访问这一条会话'
    : active ? '公网和内网访客可看到同一会话' : lan ? '原公网邀请仍然有效' : '原内网邀请仍然有效');
  $('#share').textContent = t(apiBranches.has(id) ? 'API 专属分支' : pendingShare ? publicProgress(lastState) ?? '正在生成邀请…'
    : active ? '查看已有邀请 ↗' : forkMode(id) && !target && branchRecords.get(id)?.pending ? '核对后生成邀请'
    : lan ? '生成内网邀请 ↗' : local ? '生成本机邀请 ↗' : '生成公网邀请 ↗');
  const picker = $('#invite-address');
  const firstAddress = pendingInviteLifetime && !pendingInviteLifetime.lanAddress;
  $('#invite-address-row').hidden = !firstAddress;
  if (firstAddress) fillAddresses(picker, pendingInviteLifetime.address);
  $('#invite-lifetime-confirm').disabled = disconnected || ws.readyState !== WebSocket.OPEN || Boolean(pendingShare)
    || !scopeAllowed(true) || networkWorkBusy(true) || connectionFor(true)?.state === 'connecting' || Boolean(firstAddress && !picker.value);
  renderNetwork();
};
for (const lan of [false, true]) {
  const radio = $(lan ? '#scope-lan' : '#scope-public');
  radio.onchange = () => {
    if (!radio.disabled && radio.checked) scopeDraft = { threadId: threadList().selectedId, lan };
    updateShare();
  };
}
const closeMenu = () => { $('#thread-menu').hidden = true; menuThreadId = ''; };
function selectThread(id) {
  modeDraft = forkQuery = null;
  threadList().selectedId = id;
  threadList().explicitSelection = true;
  if (lastState) renderDesktopConnection(lastState);
  for (const row of renderedThreadRows) {
    row.dataset.selected = String(row.dataset.threadId === id);
    row.firstElementChild?.setAttribute('aria-pressed', String(row.dataset.threadId === id));
  }
  updateSelection();
  updateThreadHint();
  updateShare();
}
const windowsProjectPath = /^(?:[a-z]:[\\/]|\\\\)/i;
function displayProjectPath(cwd) {
  if (!cwd) return '';
  if (!windowsProjectPath.test(cwd)) return cwd;
  const local = cwd.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\(?=[a-z]:[\\/])/i, '').replaceAll('/', '\\');
  return /^[a-z]:\\+$/i.test(local) ? local.slice(0, 3) : local.replace(/\\+$/, '');
}
function updateSelection() {
  const { threads, selectedId } = threadList();
  const thread = threads.find(t => t.id === selectedId);
  const project = displayProjectPath(thread?.cwd);
  $('#selected-title').textContent = thread?.name || t('选择一条会话');
  $('#selected-project').textContent = project || (thread ? (pluginSource() ? t('{name} 会话', { name: sourceName(threadSource) }) : t('Codex 会话')) : t('从左侧选择你想一起推进的工作。'));
  $('#selected-project').setAttribute('title', project);
}
function openMenu(event, id) {
  event.preventDefault();
  if (threadList().selectedId !== id) selectThread(id);
  menuThreadId = id;
  const menu = $('#thread-menu'); menu.hidden = false;
  menu.style.left = `${Math.max(8, Math.min(event.clientX || 24, window.innerWidth - (menu.offsetWidth || 180) - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(event.clientY || 80, window.innerHeight - (menu.offsetHeight || 88) - 8))}px`;
  const getItems = () => [$('#menu-direct'), $('#menu-mode'), $('#menu-share'), $('#menu-share-lan')].filter(item => !item.hidden && !item.disabled);
  const items = getItems();
  const preferred = $(selectedLan() ? '#menu-share-lan' : '#menu-share');
  (items.includes(preferred) ? preferred : items[0])?.focus();
  menu.onkeydown = event => {
    const items = getItems();
    if (!items.length || !['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement);
    items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
  };
}
function renderThreads() {
  const { threads, search, selectedId, error, total, collapsedProjects, searchCollapsedProjects } = threadList();
  const projects = new Map();
  for (const thread of threads) {
    const project = displayProjectPath(thread.cwd);
    const key = project ? project.replace(/\/+$/, '') || '/' : '';
    if (!projects.has(key)) projects.set(key, []);
    projects.get(key).push(thread);
  }
  renderedThreadRows = [];
  const groups = [...projects].map(([cwd, projectThreads], index) => {
    const container = el('div', null, 'project-group'); container.setAttribute('role', 'listitem');
    const folderName = cwd.split(windowsProjectPath.test(cwd) ? '\\' : '/').filter(Boolean).at(-1);
    const projectName = folderName || t(cwd ? '根目录' : '未归属项目');
    const rows = el('div', null, 'project-threads'); rows.id = `project-threads-${index}`; rows.setAttribute('role', 'list');
    rows.setAttribute('aria-label', t('{project} 的会话', { project: projectName }));
    rows.hidden = (search ? searchCollapsedProjects : collapsedProjects).has(cwd);
    const heading = button('', () => {
      closeMenu(); rows.hidden = !rows.hidden;
      const collapsed = search ? searchCollapsedProjects : collapsedProjects;
      if (rows.hidden) collapsed.add(cwd); else collapsed.delete(cwd);
      heading.setAttribute('aria-expanded', String(!rows.hidden));
    }, 'project-heading');
    heading.setAttribute('aria-expanded', String(!rows.hidden));
    heading.setAttribute('aria-controls', rows.id);
    heading.setAttribute('aria-label', t('{project}，已加载 {count} 条会话，{path}', { project: projectName, count: projectThreads.length, path: cwd || t('无项目路径') }));
    const chevron = el('span', '›', 'project-chevron'); chevron.setAttribute('aria-hidden', 'true');
    const identity = el('span', null, 'project-identity');
    identity.append(el('strong', projectName), el('span', cwd || t('无项目路径'), 'project-path'));
    const count = el('span', projectThreads.length, 'project-count'); count.setAttribute('title', t('此项目已加载的会话数'));
    heading.append(chevron, identity, count);
    for (const thread of projectThreads) {
      const row = el('div', null, 'thread-row'); row.dataset.threadId = thread.id; row.dataset.selected = String(thread.id === selectedId); row.setAttribute('role', 'listitem');
      const pick = button('', () => selectThread(thread.id), 'thread-pick');
      const source = typeof thread.source === 'string' ? thread.source : sourceOfThread(thread.id);
      const mark = threadMark(source);
      const info = el('span', null, 'thread-info'); info.append(el('strong', thread.name));
      const product = sourceName(source);
      const label = branchLabel(thread.id);
      const path = el('span', (label ? t(label) + ' · ' : '') + (folderName || product) + (thread.available === false ? ' · ' + t('待打开') : ''), 'thread-path'); path.setAttribute('title', displayProjectPath(thread.cwd) || product);
      info.append(path);
      pick.append(mark, info);
      if (thread.updatedAt) {
        const date = el('span', new Date(thread.updatedAt).toLocaleDateString(i18n.language, { month: 'short', day: 'numeric' }), 'thread-date');
        date.setAttribute('title', new Date(thread.updatedAt).toLocaleString(i18n.language)); pick.append(date);
      }
      pick.setAttribute('aria-label', t('选择会话：{title}', { title: thread.name }) + (label ? ' · ' + t(label) : ''));
      pick.setAttribute('aria-pressed', String(thread.id === selectedId));
      const more = button('⋯', event => openMenu(event, thread.id), 'thread-more'); more.setAttribute('aria-label', t('会话操作：{title}', { title: thread.name }));
      row.oncontextmenu = event => openMenu(event, thread.id);
      row.onkeydown = event => { if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) openMenu(event, thread.id); };
      row.append(pick, more); rows.append(row); renderedThreadRows.push(row);
    }
    container.append(heading, rows); return container;
  });
  const content = groups.length ? groups : [el('p', search ? t('没有匹配的会话') : pluginSource() ? t('{name} 暂无可分享的会话', { name: sourceName(threadSource) }) : t('暂无可分享的会话'), 'catalog-empty')];
  if (error) {
    const alert = el('p', t(error), 'catalog-empty'); alert.setAttribute('role', 'alert');
    if (groups.length) content.unshift(alert); else content.splice(0, content.length, alert);
  }
  $('#threads').replaceChildren(...content);
  $('#thread-count').textContent = total ?? '';
  updateThreadPaging(); updateSelection(); updateThreadHint(); updateShare();
}
function updateThreadPaging() {
  const { nextCursor, request, searchTimer, search, resultSearch } = threadList();
  const button = $('#load-more');
  button.hidden = nextCursor === null;
  button.disabled = disconnected || Boolean(request || searchTimer) || search !== resultSearch;
}
const inviteLifetimeValues = ['1h', '1d', '7d', 'permanent'];
const selectedInviteLifetime = () => inviteLifetimeValues.find(value => $(`#invite-lifetime-${value}`).checked);
const restartInviteHint = '共享助手重启后，请重新分享并发送新邀请。';
function renderInviteLifetimeHint() {
  const currentServiceOnly = lastState?.network?.restartRecoverySupported === false;
  const permanent = selectedInviteLifetime() === 'permanent';
  $('#invite-lifetime-label-permanent').textContent = t(currentServiceOnly ? '不设期限' : '永久');
  $('#invite-permanent-tooltip').textContent = t(currentServiceOnly
    ? restartInviteHint
    : '永久邀请没有固定截止时间。访客身份有独立的有效期。停止共享会撤销邀请。');
  $('#invite-lifetime-hint').textContent = t(permanent && !currentServiceOnly
    ? '不设固定到期时间；停止共享会撤销邀请。重启恢复取决于后台运行设置及原地址是否可用。'
    : permanent ? '停止共享会撤销邀请。' : '到期后自动结束共享，已加入的访客也会断开。')
    + (currentServiceOnly ? ' ' + t(restartInviteHint) : '');
}
function cancelInviteLifetime(submitting = false) {
  const pending = pendingInviteLifetime;
  pendingInviteLifetime = null;
  if (pending && submitting !== true) modeDraft = null;
  if ($('#invite-lifetime-dialog').open) $('#invite-lifetime-dialog').close();
  updateShare();
  pending?.trigger?.focus();
}
function createInvite(request) {
  pendingShare = request;
  if (lastState) {
    const rooms = $('#rooms'), top = rooms.scrollTop;
    renderRooms(lastState); rooms.scrollTop = top;
  } else updateShare();
  notice(request.type === 'reshare' ? '正在重新分享，完成后将复制新邀请…' : '正在接入所选会话并生成邀请…');
  send(request);
}
function chooseInviteLifetime(request, lan) {
  if (!lan) { createInvite(request); return; }
  const candidates = lanCandidates(), lanAddress = lastState.network.lanAddress;
  if (lanAddress && !candidates.has(lanAddress)) {
    openLanAddressPicker(); notice('所选内网地址已不可用，请重新选择当前网络地址。', 'error'); return;
  }
  if (!candidates.size) { notice('未找到可用的内网 IPv4 地址，请先连接公司内网。', 'error'); return; }
  pendingInviteLifetime = { request, lanAddress,
    address: lanAddress ?? (candidates.size === 1 ? candidates.keys().next().value : ''),
    activeRoomId: activeRoom(inviteTarget(request), true)?.roomId,
    trigger: document.activeElement?.id?.startsWith('menu-share') ? $('#share') : document.activeElement };
  const title = activeRoom(inviteTarget(request))?.title
    || threadList().threads.find(thread => thread.id === request.threadId)?.name
    || lastState.history?.find(entry => entry.threadId === request.threadId)?.title || '';
  const label = request.type === 'share-fork' ? 'Fork 分享' : branchLabel(request.threadId);
  $('#invite-lifetime-description').textContent = (label ? t(label) + ' · ' : '') + title;
  for (const value of inviteLifetimeValues) $(`#invite-lifetime-${value}`).checked = value === '1h';
  renderInviteLifetimeHint(); updateShare();
  $('#invite-lifetime-dialog').showModal();
  $(pendingInviteLifetime.address ? '#invite-lifetime-1h' : '#invite-address').focus();
}
$('#invite-address').onchange = () => {
  if (pendingInviteLifetime) pendingInviteLifetime.address = $('#invite-address').value;
  updateShare();
};
for (const value of inviteLifetimeValues) $(`#invite-lifetime-${value}`).onchange = renderInviteLifetimeHint;
$('#invite-lifetime-cancel').onclick = cancelInviteLifetime;
$('#invite-lifetime-dialog').oncancel = event => { event.preventDefault(); cancelInviteLifetime(); };
$('#invite-lifetime-dialog').onclose = () => { if (pendingInviteLifetime && !$('#invite-lifetime-dialog').open) cancelInviteLifetime(); };
$('#invite-lifetime-confirm').onclick = () => {
  if (!pendingInviteLifetime || $('#invite-lifetime-confirm').disabled || !scopeAllowed(true)
    || disconnected || pendingShare || networkWorkBusy(true) || connectionFor(true)?.state === 'connecting') return;
  const { address } = pendingInviteLifetime;
  if (!lanCandidates().has(address)) return;
  const inviteLifetime = selectedInviteLifetime();
  if (!inviteLifetimeValues.includes(inviteLifetime)) return;
  const request = { ...pendingInviteLifetime.request, inviteLifetime, ...(perShare() && { lanAddress: address }) };
  cancelInviteLifetime(true); createInvite(request);
};
function shareThread(id, lan = selectedLan(), action = {}) {
  closeMenu();
  roomSource = sourceOfThread(id);
  if (!id || id !== threadList().selectedId || disconnected || pendingShare || pendingInviteLifetime || pendingDiscard) return;
  const selected = threadList().threads.find(t => t.id === id);
  if (!selected || unverifiedBranches.has(id) || apiBranches.has(id)) return;
  const fork = forkMode(id), target = shareTarget(id), record = branchRecords.get(id);
  if (action.rebuildFrom || action.resumeOperation) {
    if (!fork || !target || activeRoom(target)
      || action.rebuildFrom && action.rebuildFrom !== target
      || action.resumeOperation && action.resumeOperation !== record.pending?.operationId) {
      notice('分支状态已改变，请刷新后重试。', 'error'); return;
    }
  }
  const active = activeRoom(target, lan);
  if (active) {
    modeDraft = null;
    selectTab('shared', true); renderRooms(lastState);
    attentionTargets.get(active.roomId)?.scrollIntoView?.({ block: 'nearest' }); return;
  }
  if (shareBlocked(lan) || fork && renderShareMode(selected, lan)) return;
  if (!fork && selected.available === false) {
    notice('请先在 Claude Desktop 或命令行中打开这条会话，再刷新列表后分享。'); return;
  }
  const ownerName = activeRoom(target, !lan)?.ownerName || $('#owner-name').value.trim();
  if (!ownerName || [...ownerName].length > 40 || /[\u0000-\u001f\u007f-\u009f]/u.test($('#owner-name').value)) {
    notice('请先设置 1–40 个字符的显示名称。', 'error'); selectTab('settings'); $('#owner-name').focus(); return;
  }
  modeDraft = { threadId: id, fork };
  const request = { type: fork ? 'share-fork' : 'share', threadId: id, ownerName, ...scopeFields(lan) };
  if (fork) {
    if (target) request.expectedBranch = target;
    if (!target && record?.pending) request.resumeOperation = record.pending.operationId;
    Object.assign(request, action);
  }
  chooseInviteLifetime(request, lan);
}
function openForkDialog(discard, apiRecord) {
  const threadId = apiRecord?.sourceId ?? threadList().selectedId, record = apiRecord ?? branchRecords.get(threadId);
  if (!apiRecord && !forkMode(threadId) || !record || forkDialog || pendingDiscard || pendingShare || pendingInviteLifetime || disconnected) return;
  if (discard ? !record.pending : !record.threadId || record.pending || activeRoom(record.threadId)) return;
  if (!apiRecord) modeDraft = { threadId, fork: true };
  forkDialog = { threadId, api: Boolean(apiRecord), lan: selectedLan(), ...(discard
    ? { operationId: record.pending.operationId } : { rebuildFrom: record.threadId }) };
  $('#fork-title').textContent = t(discard ? '放弃本次核对？' : '从原会话重建分支？');
  $('#fork-source').textContent = apiRecord?.sourceId ?? $('#selected-title').textContent;
  $('#fork-description').textContent = t(discard
    ? '请先在宿主中确认创建结果。放弃核对不会删除任何会话。再次创建可能产生重复分支。'
    : '新分支将从原会话的最新记录开始，验证后立即替换当前关联，即使邀请生成失败也会保留。旧分支及其讨论仍在宿主中，旧邀请不能访问新分支。');
  $('#fork-confirm').textContent = t(discard ? '已核对，放弃记录' : '重建并分享');
  $('#fork-dialog').showModal(); $('#fork-cancel').focus();
}
function closeForkDialog() {
  forkDialog = null;
  if ($('#fork-dialog').open) $('#fork-dialog').close();
}
$('#fork-rebuild').onclick = () => openForkDialog(false);
$('#fork-discard').onclick = () => openForkDialog(true);
$('#fork-resume').onclick = () => {
  const id = threadList().selectedId, pending = branchRecords.get(id)?.pending;
  if (pending) shareThread(id, selectedLan(), { resumeOperation: pending.operationId });
};
$('#fork-cancel').onclick = () => { closeForkDialog(); modeDraft = null; updateShare(); };
$('#fork-dialog').oncancel = event => { event.preventDefault(); $('#fork-cancel').onclick(); };
$('#fork-confirm').onclick = () => {
  if (!forkDialog || disconnected) return;
  const { threadId, operationId, lan, rebuildFrom, api } = forkDialog;
  closeForkDialog();
  if (operationId) {
    pendingDiscard = true;
    send({ type: 'discard-fork-check', threadId, operationId, confirmed: true, ...(api && { api }) });
  } else shareThread(threadId, lan, { rebuildFrom });
  updateShare();
};
let copySequence = 0, pendingInviteCopy = null;
const currentInviteInput = url => [...invitationInputs.values()].find(input => input.value === url);
function manualInviteCopy(url) {
  const current = currentInviteInput(url);
  if (current) {
    const details = current.closest?.('details');
    if (details) details.open = true;
    current.focus(); current.select(); notice('请手动复制链接');
  }
}
window.co2InviteCopyResult = result => {
  if (!result || typeof result.requestId !== 'string' || typeof result.ok !== 'boolean'
    || result.requestId !== pendingInviteCopy?.requestId) return;
  const pending = pendingInviteCopy; pendingInviteCopy = null; clearTimeout(pending.timer);
  if (!currentInviteInput(pending.url)) return;
  if (result.ok) notice('邀请链接已复制');
  else manualInviteCopy(pending.url);
};
function inviteInput(id, url) {
  const input = el('input', null, 'link');
  input.value = url; input.readOnly = true; input.setAttribute('aria-label', t('访客邀请链接'));
  invitationInputs.set(id, input);
  return input;
}
function currentLanInvite(room, state) {
  const network = state.network;
  if (room.state !== 'online' || connectionFor(true, state)?.state !== 'local' || !(network?.perShare || network?.intranetOnly)
    || !network.interfaces?.some(item => item.address === network.lanAddress)) return false;
  try {
    if (room.apiShare) return true;
    const url = new URL(room.inviteUrl);
    if (url.protocol !== 'http:' || url.username || url.password || !url.port || url.pathname !== '/' || url.search || !url.hash) return false;
    return url.hostname === network.lanAddress && (!Object.hasOwn(network, 'guestOrigin') || url.origin === network.guestOrigin);
  } catch { return false; }
}
function copyInvite(url) {
  if (!currentInviteInput(url)) return;
  if (pendingInviteCopy) { clearTimeout(pendingInviteCopy.timer); pendingInviteCopy = null; }
  if (window.webkit?.messageHandlers?.copyInvite) {
    const requestId = `copy-${++copySequence}`;
    pendingInviteCopy = { requestId, url, timer: setTimeout(() => {
      if (pendingInviteCopy?.requestId !== requestId) return;
      pendingInviteCopy = null; manualInviteCopy(url);
    }, 3000) };
    notice('正在复制邀请…');
    try { window.webkit.messageHandlers.copyInvite.postMessage({ requestId, url }); }
    catch { window.co2InviteCopyResult({ requestId, ok: false }); }
    return;
  }
  if (!navigator.clipboard) { manualInviteCopy(url); return; }
  navigator.clipboard.writeText(url).then(() => { if (currentInviteInput(url)) notice('邀请链接已复制'); }).catch(() => manualInviteCopy(url));
}
function reshare(threadId, lan) {
  if (shareBlocked(lan)) return;
  chooseInviteLifetime({ type: 'reshare', threadId, ...scopeFields(lan) }, lan);
}
function reshareButton(threadId, cls, lan = savedScope(threadId) ?? defaultLan(), choiceLabel) {
  const connecting = !disconnected && connectionFor(lan)?.state === 'connecting';
  const action = connectionAction?.lan === lan && connectionAction.type;
  const resharing = pendingShare?.type === 'reshare';
  const activeReshare = resharing && pendingShare.threadId === threadId && (pendingShare.intranetOnly ?? defaultLan()) === lan;
  const label = activeReshare ? publicProgress(lastState) ?? '正在重新分享…'
    : resharing ? '请等待当前分享完成'
    : action === 'rebuild' ? '入口重建中，稍后可重新分享…'
    : connecting ? '入口建立中，稍后可重新分享…'
    : action === 'check' ? '正在检查连接，请稍候…' : choiceLabel ?? '重新分享并复制邀请';
  const restore = button(label, () => reshare(threadId, lan), cls);
  restore.disabled = shareBlocked(lan);
  restore.setAttribute('aria-busy', String(resharing ? activeReshare : Boolean(action) || connecting));
  return restore;
}
function renderHistory(m) {
  const entries = (m.history ?? []).filter(entry => !activeRoom(entry.threadId) && inRoomSource(m, sourceOfThread(entry.threadId)));
  if (!entries.length) return;
  const section = el('section', null, 'share-history');
  section.append(el('h2', t('分享历史')), el('p', t('重新分享会生成新邀请；有效的个人恢复凭据可沿用准入，停止共享或移除后失效。'), 'muted'));
  for (const entry of entries) {
    const row = el('div', null, 'history-entry'), info = el('div');
    info.append(el('strong', entry.title), el('p', t('未共享 · 旧邀请已失效'), 'muted'),
      el('p', t('上次分享：{time}', { time: new Date(entry.lastSharedAt).toLocaleString(i18n.language) }), 'muted'));
    markBranch(info.firstElementChild, entry.threadId);
    row.append(info);
    if (entry.localOnly && !m.network?.localOnly) {
      info.firstElementChild.append(el('span', t('本机'), 'badge'));
      row.append(el('p', t('请从会话列表重新选择访问范围。'), 'muted'));
      section.append(row); continue;
    }
    if (typeof entry.intranetOnly === 'boolean') info.firstElementChild.append(scopeBadge(entry.intranetOnly));
    if (perShare() && entry.intranetOnly === undefined) {
      // Old history has no reliable scope. Never guess that it was public.
      const choices = el('div', null, 'history-choices');
      info.append(el('p', t('请为这条历史会话选择访问范围。'), 'muted'));
      choices.append(reshareButton(entry.threadId, '', false, m.network.localOnly ? '生成本机邀请' : '生成公网邀请'),
        reshareButton(entry.threadId, '', true, '生成内网邀请'));
      row.append(choices);
    } else if (entry.intranetOnly !== undefined && !scopeAllowed(entry.intranetOnly)) {
      row.append(el('p', t('当前启动参数管理分享地址，无法在此切换'), 'muted'));
    } else row.append(reshareButton(entry.threadId, 'primary', entry.intranetOnly ?? defaultLan()));
    section.append(row);
  }
  $('#rooms').append(section);
}
const recoveryLabels = {
  pending: '等待处理', processing: '正在恢复邀请…', failed: '恢复未完成', approved: '已同意恢复',
  rejected: '已拒绝恢复', expired: '申请已到期', unavailable: '申请已失效',
};
const recoveryKey = request => `${request.intranetOnly === true}:${request.requestId}`;
function recoveryActionBlocked(type, request) {
  const lan = request.intranetOnly ?? defaultLan();
  return disconnected || ws.readyState !== WebSocket.OPEN || recoveryDecisions.has(recoveryKey(request))
    || !['pending', 'failed'].includes(request.status) || request.expiresAt <= Date.now()
    || (type === 'approve-recovery' && shareBlocked(lan));
}
function decideRecovery(type, item) {
  const request = lastState?.recoveryRequests?.find(r => recoveryKey(r) === recoveryKey(item) && r.roomId === item.roomId);
  if (!request || recoveryActionBlocked(type, request)) return;
  recoveryDecisions.set(recoveryKey(request), type);
  send({ type, requestId: request.requestId, ...scopeFields(request.intranetOnly ?? defaultLan()) });
  renderRooms(lastState);
}
function renderRecoveryRequests(m) {
  const requests = m.recoveryRequests ?? [];
  if (!requests.length) return false;
  const section = el('section', null, 'invite-recovery-requests');
  section.setAttribute('aria-label', t('邀请恢复申请'));
  const title = el('h2', t('邀请恢复申请'));
  title.append(el('span', requests.length, 'count'));
  section.append(title, el('p', t('同意会更新邀请，并允许本次申请者加入；不会向其他旧链接持有人开放访问。'), 'muted'));
  for (const request of requests) {
    const card = el('div', null, 'card invite-recovery'), heading = el('div', null, 'card-heading');
    card.dataset.state = request.status;
    attentionTargets.set(`${request.roomId}:invite-recovery:${request.requestId}`, card);
    const status = el('span', t(recoveryLabels[request.status] ?? '申请已失效'), 'badge');
    status.dataset.state = request.status;
    heading.append(el('strong', request.name), status);
    if (request.intranetOnly !== undefined) heading.append(scopeBadge(request.intranetOnly));
    card.append(heading, el('p', t('申请者填写的昵称，身份未经核验。'), 'muted'),
      el('p', request.title, 'recovery-thread'),
      el('p', t('申请时间：{time}', { time: new Date(request.createdAt).toLocaleString(i18n.language) }), 'muted'),
      el('p', t('申请有效至：{time}', { time: new Date(request.expiresAt).toLocaleString(i18n.language) }), 'muted'));
    if (request.status === 'failed') card.append(el('p', t('恢复尚未完成，请检查连接后重试；不会自动重新分享。'), 'muted'));
    if (request.status === 'approved') card.append(el('p', t('已向本次申请者提供有效邀请并允许加入。'), 'muted'));
    if (['pending', 'failed'].includes(request.status)) {
      const row = el('div', null, 'row');
      const approve = button(request.status === 'failed' ? '重试并同意' : '同意并允许加入', () => decideRecovery('approve-recovery', request), 'primary');
      const reject = button('拒绝', () => decideRecovery('reject-recovery', request));
      approve.disabled = recoveryActionBlocked('approve-recovery', request);
      reject.disabled = recoveryActionBlocked('reject-recovery', request);
      approve.setAttribute('aria-busy', String(recoveryDecisions.get(recoveryKey(request)) === 'approve-recovery'));
      reject.setAttribute('aria-busy', String(recoveryDecisions.get(recoveryKey(request)) === 'reject-recovery'));
      row.append(approve, reject); card.append(row);
    }
    section.append(card);
  }
  $('#rooms').append(section);
  return true;
}
const connectionLabels = {
  recovering: '公网连接波动，正在检查；暂不更换链接',
  unavailable: '公网入口不可用，请先检查连接。重建后，所有旧公网邀请都会失效。',
  stopped: '隧道已退出，公网邀请已失效。请重建公网入口后重新分享。',
};
const intranetConnectionLabels = {
  recovering: '内网连接波动，正在检查；暂不更换链接',
  unavailable: '当前内网入口不可用，请检查所选网络地址和网络连接。',
  stopped: '内网入口已停止，请检查网络后更新入口并重新分享。',
};
const networkControls = [
  { lan: false, name: 'public', check: '#check-connection', rebuild: '#rebuild-relay', labels: connectionLabels },
  { lan: true, name: 'lan', check: '#check-lan', rebuild: '#rebuild-lan', labels: intranetConnectionLabels },
];
function renderConnection(m) {
  for (const { lan, name, check, rebuild, labels } of networkControls) {
    const connection = connectionFor(lan, m);
    const state = connection?.state ?? 'not-started';
    const problem = !lan && state === 'unavailable' && connection.reason === 'dns'
      ? '无法解析公网入口域名，请检查 DNS 或切换网络后重试。' : labels[state];
    const action = connectionAction?.lan === lan && connectionAction.type;
    const rebuilding = action === 'rebuild';
    const allowed = scopeAllowed(lan) && (lan || !m.network?.localOnly);
    const banner = $('#' + name + '-connection');
    banner.hidden = !allowed || (!labels[state] && !rebuilding);
    banner.dataset.state = state;
    $('#' + name + '-status').textContent = t(rebuilding
      ? lan ? '内网入口更新中，稍后可重新分享…' : '入口重建中，稍后可重新分享…' : problem || '');
    $('#' + name + '-settings').hidden = !allowed;
    $('#' + name + '-health').textContent = t(problem ?? (state === 'connecting' ? '正在连接'
      : state === 'not-started' ? lan ? '首次生成内网邀请时启动' : '首次生成公网邀请时启动' : '连接正常'));
    const blocked = !allowed || disconnected || networkWorkBusy(lan) || Boolean(connectionAction) || state === 'connecting'
      || Boolean(pendingShare && (pendingShare.intranetOnly ?? defaultLan()) === lan) || (lan && !!pendingInviteLifetime);
    for (const [test, replace] of [[$(check), $(rebuild)], [$('#settings-check-' + name), $('#settings-rebuild-' + name)]]) {
      if (rebuildArmed === replace && (blocked || (replace === $(rebuild) && banner.hidden))) rebuildArmed = null;
      const armed = rebuildArmed === replace;
      test.disabled = replace.disabled = blocked;
      replace.hidden = state === 'not-started' && !rebuilding;
      test.textContent = t(action === 'check' ? '正在检查…' : '检查连接');
      test.setAttribute('aria-busy', String(action === 'check'));
      replace.textContent = t(lan
        ? rebuilding ? '正在更新…' : armed ? '确认更新（旧内网邀请将失效）' : '更新内网入口…'
        : rebuilding ? '正在重建…' : armed ? '确认重建（旧公网邀请将失效）' : '重建入口…');
      replace.setAttribute('aria-busy', String(rebuilding));
    }
  }
}
const canReconnectDesktop = m => m?.desktop?.transport === 'desktop-app-tools' || m?.desktop?.canReconnect === true;
function refreshDesktopCatalog() {
  if (desktopRefreshRequested) return;
  desktopRefreshRequested = true;
  // An initial catalog request may itself be awaiting this handshake.
  if (!threadList('codex').request) requestThreads({}, 'codex');
}
const reconnectButton = $('#reconnect-desktop'), openBridgeButton = $('#open-bridge');
function bridgeSelection() {
  const list = threadList('codex');
  return threadSource === 'codex' && list.explicitSelection ? list.selectedId : undefined;
}
const desktopConnectionLabels = {
  checking: '正在检查 Codex 连接…', recovering: '正在后台恢复 Codex 连接…', retrying: '正在后台恢复 Codex 连接…',
  installing: '请在 Codex 中完成插件安装或更新', connecting: '正在连接 Codex…',
  get 'connect-required'() {
    return bridgeSelection() ? '连接 Codex 后，将尝试打开你选中的会话。' : '连接 Codex 后，将尝试打开最近更新的会话。';
  },
  'retry-required': '插件仍保留连接信息。请稍后在后台重试。',
  'install-required': '分享 Codex 会话需要安装桥接插件',
  'update-required': 'Co² 桥接插件需要更新',
  disabled: 'Co² 桥接插件已停用，请在 Codex 中启用后检查连接',
  unavailable: '无法检查 Codex 连接，请重试',
};
function renderDesktopConnection(m) {
  const online = m.desktop?.connected === true;
  const state = m.desktop?.state;
  const catalog = threadList('codex');
  const starting = !online && m.desktop?.transport == null && Boolean(catalog.request) && !catalog.error;
  const recovering = ['checking', 'recovering', 'retrying', 'installing', 'connecting'].includes(state);
  const connecting = desktopReconnectBusy || starting || recovering;
  const section = $('#desktop-connection');
  section.hidden = disconnected || !canReconnectDesktop(m);
  section.dataset.state = connecting ? 'connecting' : online ? 'online' : 'unavailable';
  const connectedLabel = m.desktop?.forkSupport === 'legacy' ? 'Codex 已连接（旧版桥接）' : 'Codex 已连接';
  $('#desktop-status').textContent = t(online ? connectedLabel : desktopConnectionLabels[state]
    || (connecting ? '正在连接 Codex…' : 'Codex 未连接，共享已暂停'));
  const action = state === 'install-required' ? '安装插件' : state === 'update-required' ? '更新插件'
    : ['retry-required', 'retrying'].includes(state) ? '后台重试' : state === 'disabled' ? '检查连接' : '重试';
  reconnectButton.setAttribute('data-i18n', action);
  reconnectButton.textContent = t(action);
  const canOpenBridge = m.desktop?.transport === 'desktop-app-tools' && state === 'connect-required';
  openBridgeButton.hidden = section.hidden || online || starting || !canOpenBridge;
  openBridgeButton.disabled = openBridgeButton.hidden || desktopReconnectBusy || ws.readyState !== WebSocket.OPEN;
  reconnectButton.hidden = section.hidden || online || starting || canOpenBridge || recovering;
  reconnectButton.disabled = reconnectButton.hidden || connecting || ws.readyState !== WebSocket.OPEN;
  reconnectButton.setAttribute('aria-busy', String(connecting));
}
function reconnectDesktop(button) {
  if (button.disabled || button.hidden || ws.readyState !== WebSocket.OPEN) return;
  const openBridge = button === openBridgeButton;
  desktopReconnectBusy = true; desktopRefreshRequested = false; renderDesktopConnection(lastState);
  const returnThreadId = openBridge && bridgeSelection();
  notice('正在连接 Codex…');
  send({ type: 'reconnect-desktop', ...(openBridge && { openBridge: true }), ...(returnThreadId && { returnThreadId }) });
}
reconnectButton.onclick = () => reconnectDesktop(reconnectButton);
openBridgeButton.onclick = () => reconnectDesktop(openBridgeButton);

const usageTips = $('#usage-tips'), tipList = $('#usage-tips-list');
const tipPause = $('#usage-tip-pause'), tipNext = $('#usage-tip-next');
const approvalTip = $('#usage-tip-approval'), uploadsTip = $('#usage-tip-uploads');
const networkTip = $('#usage-tip-network'), backgroundTip = $('#usage-tip-background');
const notificationTip = $('#usage-tip-notification'), shareLimitTip = $('#usage-tip-share-limit');
const tipNodes = [approvalTip, uploadsTip, networkTip, backgroundTip, notificationTip, shareLimitTip];
const reducedTipMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
let availableTips = [], currentTip, tipTimer, tipsPaused = false, tipsHovered = false, tipsFocused = false;

function showUsageTip(tip) {
  currentTip = tip;
  for (const node of tipNodes) {
    node.dataset.current = String(node === tip);
    node.setAttribute('aria-hidden', String(node !== tip));
  }
}

function advanceUsageTip() {
  if (availableTips.length < 2) return;
  const index = availableTips.indexOf(currentTip);
  showUsageTip(availableTips[(index + 1) % availableTips.length]);
  clearTimeout(tipTimer); tipTimer = undefined;
  syncTipRotation();
}

function syncTipRotation() {
  usageTips.hidden = activeTab !== 'sessions' || availableTips.length === 0;
  const rotate = availableTips.length > 1 && !usageTips.hidden && !document.hidden
    && !reducedTipMotion?.matches && !tipsPaused && !tipsHovered && !tipsFocused;
  tipList.setAttribute('aria-live', rotate ? 'off' : 'polite');
  tipPause.hidden = Boolean(reducedTipMotion?.matches);
  if (!rotate) { clearTimeout(tipTimer); tipTimer = undefined; }
  else if (tipTimer === undefined) tipTimer = setTimeout(advanceUsageTip, 8000);
}

function renderUsageTips() {
  if (!lastState) return;
  availableTips = [approvalTip];
  if (lastState.desktop?.capabilities?.uploads === true) availableTips.push(uploadsTip);
  if (lastState.network?.configurable && lastState.network.perShare !== false && !lastState.network.localOnly) availableTips.push(networkTip);
  if (nativeBackground && backgroundState?.supported === true && backgroundState.foregroundOnly !== true) availableTips.push(backgroundTip);
  if (nativeNotifications) availableTips.push(notificationTip);
  availableTips.push(shareLimitTip);
  for (const node of tipNodes) node.hidden = !availableTips.includes(node);
  if (!availableTips.includes(currentTip)) showUsageTip(availableTips[0]);
  $('#usage-tip-controls').hidden = availableTips.length < 2;
  syncTipRotation();
}

tipPause.onclick = () => {
  tipsPaused = !tipsPaused;
  const title = tipsPaused ? '继续轮播' : '暂停轮播';
  tipPause.setAttribute('aria-pressed', String(tipsPaused));
  tipPause.setAttribute('data-i18n-title', title);
  tipPause.setAttribute('title', t(title));
  syncTipRotation();
};
tipNext.onclick = advanceUsageTip;
usageTips.onmouseenter = () => { tipsHovered = true; syncTipRotation(); };
usageTips.onmouseleave = () => { tipsHovered = false; syncTipRotation(); };
usageTips.addEventListener('focusin', () => { tipsFocused = true; syncTipRotation(); });
usageTips.addEventListener('focusout', event => {
  if (usageTips.contains(event.relatedTarget)) return;
  tipsFocused = false; syncTipRotation();
});
document.addEventListener('visibilitychange', syncTipRotation);
reducedTipMotion?.addEventListener('change', syncTipRotation);

function connectionOperation(lan, type, trigger) {
  if (trigger.disabled || trigger.hidden || !scopeAllowed(lan) || networkWorkBusy(lan) || connectionAction || disconnected) return;
  if (lan && lastState.network.configurable && (type === 'rebuild' || lanCandidates().size)
    && !lanCandidates().has(lastState.network.lanAddress)) {
    rebuildArmed = null; renderConnection(lastState); openLanAddressPicker(); return;
  }
  if (type === 'rebuild' && rebuildArmed !== trigger) {
    rebuildArmed = trigger; renderConnection(lastState); return;
  }
  rebuildArmed = null; connectionAction = { type, lan }; renderRooms(lastState);
  notice(type === 'check' ? lan ? '正在检查内网连接…' : '正在检查公网连接…'
    : lan ? '内网入口更新中，稍后可重新分享…' : '入口重建中，稍后可重新分享…');
  send({ type: type === 'check' ? 'check-connection' : 'rebuild-relay', ...scopeFields(lan) });
}
for (const { lan, name, check, rebuild } of networkControls) {
  for (const control of [$(check), $('#settings-check-' + name)]) control.onclick = () => connectionOperation(lan, 'check', control);
  for (const control of [$(rebuild), $('#settings-rebuild-' + name)]) {
    control.onclick = () => connectionOperation(lan, 'rebuild', control);
    control.onblur = () => {
      if (control === rebuildArmed) { rebuildArmed = null; renderConnection(lastState); }
    };
  }
}
window.co2ManagerOpened = () => requestThreads({ verifyInstallation: true });
ws.onopen = () => {
  if (!token) { notice('缺少本机管理凭据，请重新打开助手生成的管理链接。', 'error'); ws.close(); return; }
  send({ type: 'auth', token }); window.co2ManagerOpened(); notice('本地助手已连接'); updateShare();
};
const disableDisconnectedControls = () => {
  document.querySelectorAll('button').forEach(b => {
    if (b.getAttribute('role') !== 'tab' && b.getAttribute('aria-expanded') == null && !['collect-diagnostics', 'diagnostics-retry', 'diagnostics-issue', 'diagnostics-close', 'new-share', 'empty-browse', 'edit-profile', 'usage-tip-pause', 'usage-tip-next', 'check-update', 'check-again', 'cancel-update', 'about-repository', 'about-releases', 'about-star-link', 'dismiss-star', 'background-system-settings'].includes(b.id)) b.disabled = true;
  });
};
ws.onclose = () => {
  for (const pending of exportRequests.values()) pending.reject(Error('本机管理连接已断开。'));
  exportRequests.clear(); window.Co2Export?.close();
  disconnected = true; pendingShare = null; pendingMessageApproval = null; pendingAdmission = null; pendingExportOption = null;
  for (const list of threadLists.values()) { clearTimeout(list.searchTimer); list.searchTimer = null; list.request = null; }
  pendingThreadRequests.clear();
  closeForkDialog(); closeMenu(); cancelInviteLifetime(); notice('本地助手已断开，请从菜单栏重新连接。', 'error');
  desktopReconnectBusy = refreshingForkBridge = false;
  if (lastState) renderRooms(lastState); else renderNetwork();
  disableDisconnectedControls();
  if (!nativeDiagnostics && diagnosticsRequest !== null) window.co2DiagnosticsResult({ requestId: diagnosticsRequest, ok: false });
};
ws.onerror = () => notice('无法连接本地助手', 'error');
function renderThreadSources() {
  $('#thread-sources').hidden = threadSources.length < 2;
  const move = step => {
    const index = threadSources.findIndex(source => source.id === threadSource) + step;
    selectThreadSource(threadSources[(index + threadSources.length) % threadSources.length].id, true);
  };
  $('#thread-sources').replaceChildren(...threadSources.map(source => {
    const tab = sourceTab(source.id, source.id === threadSource, id => selectThreadSource(id), move);
    tab.append(el('span', source.name)); return tab;
  }));
}
function selectThreadSource(source, focus = false) {
  if (!threadSources.some(item => item.id === source)) return;
  if (source === threadSource) return;
  modeDraft = forkQuery = null;
  threadSource = source;
  if (lastState) renderDesktopConnection(lastState);
  const list = threadList();
  $('#thread-search').value = list.searchText;
  closeMenu(); renderThreadSources(); renderThreads(); updateThreadHint();
  if (focus) [...$('#thread-sources').children].find(tab => tab.dataset.source === source)?.focus();
  // Keep loaded pages and their cursor when browsing another source.
  if (!list.request && !list.searchTimer && (!list.loadedMore || list.resultSearch !== list.search)) requestThreads();
}
$('#refresh').onclick = () => requestThreads(currentPluginStatus() ? { verifyInstallation: true } : {});
$('#load-more').onclick = () => {
  const { nextCursor } = threadList();
  if (nextCursor !== null && !$('#load-more').disabled) requestThreads({ cursor: nextCursor });
};
$('#thread-search').oninput = () => {
  const source = threadSource, list = threadList(source);
  list.searchText = $('#thread-search').value;
  const search = list.searchText.trim();
  if (search === list.search) return;
  list.search = search;
  list.searchCollapsedProjects.clear(); clearTimeout(list.searchTimer); closeMenu();
  list.searchTimer = setTimeout(() => requestThreads({}, source), 200);
  updateThreadPaging();
};
let exportSerial = 0, exportVersion;
const exportRequests = new Map();
function exportCall(type, params = {}) {
  return new Promise((resolve, reject) => {
    if (ws.readyState !== WebSocket.OPEN) return reject(Error('本机管理连接已断开。'));
    const request = ++exportSerial;
    exportRequests.set(request, { resolve, reject, chunks: [] });
    send({ type, request, ...params });
  });
}
$('#export-thread')?.addEventListener('click', () => {
  const threadId = threadList().selectedId;
  if (!threadId || !window.Co2Export) return;
  // The manager streams one response at a time. Expanding a detail must
  // not interrupt a simultaneous refresh or make an image appear missing.
  let tail = Promise.resolve(), closed = false;
  const request = (type, params) => {
    const result = tail.then(() => {
      if (closed) throw Error('本机管理连接已断开。');
      return exportCall(type, params);
    });
    tail = result.catch(() => {});
    return result;
  };
  window.Co2Export.open({
    anchor: $('#export-thread'),
    exportPolicy: lastState?.settings?.exportPolicy,
    async read() {
      const snapshot = await request('export-open', { threadId });
      exportVersion = snapshot.version;
      snapshot.items.forEach((item, index) => { item.index = index; });
      return snapshot;
    },
    image: (ref, view, format) => request('export-image', { version: view.version, id: ref.id, format }),
    file: (ref, view, format) => request('export-file', { version: view.version, id: ref.id, format }),
    authorize: (view, format) => request('export-authorize', { version: view.version, format }),
    detail: (item, view) => request('export-detail', { version: view.version, index: item.index }),
    import: selection => request('export-import', selection),
    close() { closed = true; exportVersion = null; exportCall('export-close').catch(() => {}); },
  });
});
$('#share').onclick = () => shareThread(threadList().selectedId);
$('#menu-share').onclick = () => shareThread(menuThreadId, false);
$('#menu-share-lan').onclick = () => shareThread(menuThreadId, true);
document.addEventListener('pointerdown', event => { if (!$('#thread-menu').contains(event.target)) closeMenu(); });
document.addEventListener('keydown', event => { if (event.key === 'Escape') closeMenu(); });
window.addEventListener('resize', closeMenu);
document.addEventListener('scroll', closeMenu, true);
function group(title, items, render, emptyText) {
  const container = el('div', null, 'group');
  const heading = el('h3', t(title), 'group-title'); heading.append(el('span', items.length, 'count')); container.append(heading);
  if (items.length) container.append(...items.map(render));
  else container.append(el('p', t(emptyText), 'group-empty'));
  return container;
}
// Agent clients connect through the Co² MCP package instead of the guest page.
const agentTag = () => { const tag = el('span', 'Agent', 'badge'); tag.dataset.state = 'agent'; return tag; };
function guestCard(room, guest, dual) {
  const card = el('div', null, 'card guest'), heading = el('div', null, 'card-heading');
  attentionTargets.set(`${room.roomId}:guest:${guest.id}`, card);
  const { hostname, address, platform, browser } = guest.device ?? {};
  const name = guest.automatic && hostname ? hostname : guest.name;
  const details = [!guest.automatic && hostname, ...(!guest.automatic || hostname ? [platform, browser] : []), address]
    .filter(Boolean).join(' · ');
  const avatar = el('span', [...name][0], 'avatar'); avatar.setAttribute('aria-hidden', 'true');
  const status = badge(guest.status);
  if (guest.automatic) status.textContent = t('免审批加入');
  if (dual) heading.append(scopeBadge(room.intranetOnly));
  heading.append(el('strong', name), ...(guest.agent ? [agentTag()] : []), status);
  if (details) heading.append(el('span', details, 'muted'));
  const row = el('div', null, 'row');
  if (guest.status === 'pending') row.append(
    button('允许加入', () => send({ type: 'admit', roomId: room.roomId, guestId: guest.id }), 'primary'),
    button('拒绝', () => send({ type: 'deny', roomId: room.roomId, guestId: guest.id })));
  else row.append(button('移除访客', () => send({ type: 'remove-guest', roomId: room.roomId, guestId: guest.id }), 'danger'));
  card.append(avatar, heading, row); return card;
}
// Older WebKit supports the standard ellipsis but needs a separate four-dot marker.
const proposalPreviewObserver = window.CSS?.supports('text-overflow', '"...."') || !window.ResizeObserver
  ? null : new window.ResizeObserver(entries => {
    for (const { target } of entries) {
      target.dataset.overflow = String(target.firstElementChild.scrollWidth > target.clientWidth);
    }
  });
function proposalCard(room, proposal, expandedProposals, dual) {
  const card = el('div', null, 'card proposal'), heading = el('div', null, 'card-heading');
  for (const kind of ['proposal', 'unknown']) attentionTargets.set(`${room.roomId}:${kind}:${proposal.id}`, card);
  card.dataset.state = proposal.status;
  if (dual) heading.append(scopeBadge(room.intranetOnly));
  heading.append(el('strong', t('{name} 的建议', { name: proposal.name })), ...(proposal.agent ? [agentTag()] : []), badge(proposal.status)); card.append(heading);
  const previewText = proposal.preview || proposal.text;
  if (previewText) {
    const preview = el('span', null, 'proposal-preview');
    preview.append(el('span', previewText));
    proposalPreviewObserver?.observe(preview);
    if (proposal.text) {
      const review = el('details', null, 'proposal-review'), summary = el('summary');
      review.dataset.proposal = `${room.roomId}:${proposal.id}`;
      review.open = expandedProposals.has(review.dataset.proposal);
      summary.append(preview);
      review.append(summary, el('pre', proposal.text, 'text'));
      card.append(review);
    } else card.append(preview);
  }
  for (const file of proposal.attachments ?? []) card.append(el('p', `📎 ${file.name} · ${(file.size / 1024).toFixed(1)} KiB`, 'text'));
  if (proposal.status === 'pending') {
    const row = el('div', null, 'row'); row.append(
      button('确认并交给 Agent', () => send({ type: 'approve', roomId: room.roomId, proposalId: proposal.id }), 'primary'),
      button('不采纳', () => send({ type: 'reject', roomId: room.roomId, proposalId: proposal.id })));
    card.append(row);
  }
  if (proposal.status === 'unknown') card.append(el('p', t('提交结果不确定。请在 Codex 确认是否已执行；不会自动重试。'), 'muted'));
  if (['failed', 'rejected'].includes(proposal.status) && proposal.message) card.append(el('p', t(proposal.message), 'muted'));
  return card;
}
ws.onmessage = event => {
  let m; try { m = JSON.parse(event.data); } catch { return; }
  if (m.type === 'export-change') {
    if (m.version === exportVersion) window.Co2Export?.changed();
    return;
  }
  if (m.type === 'export-result') {
    const pending = exportRequests.get(m.request);
    if (!pending) return;
    if (m.chunk) pending.chunks.push(m.chunk);
    if (!m.done && !m.error) return;
    exportRequests.delete(m.request);
    if (m.error) pending.reject(Error(m.error));
    else {
      try { pending.resolve(JSON.parse(pending.chunks.join(''))); }
      catch { pending.reject(Error('导出内容不完整，请刷新。')); }
    }
    return;
  }
  if (m.type === 'diagnostics-result') {
    window.co2DiagnosticsResult({ ...m, ok: true }); return;
  }
  if (m.type === 'fork-status' || m.type === 'error' && m.operation === 'fork-status') {
    if (!forkQuery || m.requestId !== forkQuery.requestId || m.type !== 'error' && m.threadId !== forkQuery.threadId) return;
    forkQuery.status = m.status ?? 'unknown'; forkQuery.reason = m.reason;
    updateShare(); return;
  }
  if (m.type === 'share-api-result' || m.type === 'error' && m.operation === 'share-api') { apiResult(m); return; }
  if (m.type === 'fork-default-result') {
    pendingDefault = null; updateShare(); notice('默认分享方式已保存'); return;
  }
  if (m.type === 'fork-check-cleared') {
    pendingDiscard = false; modeDraft = forkQuery = null; updateShare(); notice('已清除待核对记录'); return;
  }
  if (m.type === 'error') {
    if (m.operation === 'collect-diagnostics') { window.co2DiagnosticsResult({ requestId: m.requestId, ok: false }); return; }
    const message = desktopErrors.get(m.code) ?? desktopErrors.get(m.message) ?? m.message;
    if (m.operation === 'threads') {
      const settled = settleThreadRequest(m);
      if (!settled) return;
      settled.list.error = message;
      if (lastState && settled.source === 'codex') renderDesktopConnection(lastState);
      if (settled.source === threadSource) { renderThreads(); notice(message, 'error'); }
      return;
    }
    if (['approve-recovery', 'reject-recovery'].includes(m.operation)) {
      if (m.requestId !== undefined) recoveryDecisions.delete(recoveryKey(m));
      else for (const [requestId, operation] of recoveryDecisions) if (operation === m.operation) recoveryDecisions.delete(requestId);
    }
    if (['share', 'reshare', 'share-fork'].includes(m.operation)) {
      // A retry is still the same choice. A failed fork must never turn
      // the primary action into a direct invitation for the original.
      pendingShare = forkQuery = null; updateShare();
    }
    if (m.operation === 'set-fork-default') pendingDefault = null;
    if (m.operation === 'discard-fork-check') pendingDiscard = false;
    if (['check-connection', 'rebuild-relay'].includes(m.operation)) connectionAction = null;
    if (m.operation === 'reconnect-desktop') desktopReconnectBusy = refreshingForkBridge = false;
    if (m.operation === 'set-message-approval') pendingMessageApproval = null;
    if (m.operation === 'set-export-option') pendingExportOption = null;
    if (m.operation === pendingAdmission?.operation) pendingAdmission = null;
    if (m.operation === 'set-network-mode') { networkSaving = false; networkStatus = '内网地址未能保存，请重试。'; }
    if (lastState) renderRooms(lastState);
    if (m.operation === 'set-share-limit') { shareLimitSaving = false; shareLimitStatus = '共享上限未能保存，请重试。'; }
    if (m.code === 'SHARE_LIMIT_REACHED') shareLimitAlert = { limit: m.values.limit };
    renderShareLimit(); notice(message, 'error', m.values ?? {}); return;
  }
  if (m.type === 'recovery-result') {
    recoveryDecisions.delete(recoveryKey(m));
    if (lastState) renderRooms(lastState);
    notice('邀请恢复申请已处理'); return;
  }
  if (m.type === 'export-settings-result') {
    pendingExportOption = null;
    renderExportSettings(); return;
  }
  if (m.type === 'settings-result') {
    shareLimitDirty = false; shareLimitSaving = false; shareLimitAlert = null; shareLimitStatus = '共享上限已保存';
    renderShareLimit(m.settings); notice('共享上限已保存'); return;
  }
  if (m.type === 'visitor-admission-result' || m.type === 'agent-admission-result') {
    const agent = m.type === 'agent-admission-result';
    const { setting } = agent ? admissionSwitches.agent : admissionSwitches.visitor;
    pendingAdmission = null;
    if (lastState) lastState.settings = { ...lastState.settings, [setting]: m.enabled };
    renderAdmission(); notice(agent ? 'Agent 加入设置已保存' : '访客加入设置已保存'); return;
  }
  if (m.type === 'message-approval-result') {
    pendingMessageApproval = null;
    if (lastState) lastState.settings = { ...lastState.settings, messageApproval: m.messageApproval };
    renderMessageApproval(m.messageApproval);
    notice('消息审批设置已保存'); return;
  }
  if (m.type === 'network-result') {
    networkDirty = false; networkSaving = false; networkDraft = null; networkStatus = '内网地址已保存';
    if (lastState) { lastState = { ...lastState, network: m.network }; renderRooms(lastState); }
    if (m.moved) { selectTab('shared', true); notice('内网地址已更新，请复制新邀请。访客打开后，页面会自动连接。'); }
    else notice('内网地址已保存');
    return;
  }
  if (m.type === 'connection-result') {
    const lan = m.intranetOnly ?? connectionAction?.lan ?? defaultLan(), current = connectionFor(lan);
    connectionAction = null; if (lastState) renderRooms(lastState);
    if (m.rebuilt) notice(lan ? '内网入口已更新，请重新分享并发送新邀请' : '公网入口已重建，请重新分享并发送新公网邀请');
    else if (['online', 'local'].includes(current?.state)) notice(lan ? '本机内网入口可用。请用同网设备打开邀请，确认访客可以访问。' : '检查完成，公网入口连接正常');
    else if (!lan && current?.reason && current.message) notice(current.message, 'error');
    else notice(lan ? '检查完成，内网入口仍不可用，请检查网络或更新入口。' : '检查完成，公网入口仍不可用，请检查网络或重建入口。', 'error');
    return;
  }
  if (m.type === 'desktop-result') {
    if (refreshingForkBridge) {
      desktopReconnectBusy = refreshingForkBridge = false;
      if (lastState) renderRooms(lastState);
      if (lastState?.desktop?.forkSupport === 'legacy') notice('已请求打开新版桥接插件。');
      else if (lastState?.desktop?.connected) notice('Codex 已连接');
      return;
    }
    desktopReconnectBusy = false; if (lastState) renderRooms(lastState);
    if (lastState?.desktop?.connected === true || lastState?.attached === true && lastState.desktop == null && m.connected === true) {
      notice(lastState?.desktop?.state ? 'Codex 已连接；已停止的共享需重新分享，已发送的消息不会重发。'
        : 'Codex 已重新连接；已发送的消息不会重发。');
      refreshDesktopCatalog();
    }
    else if (lastState?.desktop?.state === 'retrying') notice(desktopConnectionLabels.retrying);
    else notice('Codex 未连接，共享已暂停', 'error');
    return;
  }
  if (m.type === 'share-result') {
    shareLimitAlert = null; renderShareLimit();
    if (scopeDraft?.threadId === (m.sourceId ?? m.threadId)) scopeDraft = null;
    pendingShare = modeDraft = forkQuery = null; updateShare(); if (lastState) renderRooms(lastState);
    selectTab('shared', true); $('#rooms').scrollTop = 0;
    const input = invitationInputs.get(m.roomId);
    if (input) {
      notice('邀请已生成，可以发送给同伴');
      if (m.restored) copyInvite(input.value);
    }
    return;
  }
  if (m.type === 'threads') {
    const settled = settleThreadRequest(m);
    if (!settled) return;
    const { source, list } = settled;
    list.error = '';
    const existing = m.cursor ? list.threads : [];
    list.threads = [...new Map([...existing, ...m.threads].map(thread => [thread.id, thread])).values()];
    list.nextCursor = m.nextCursor ?? null;
    list.total = m.total ?? Math.max(m.cursor ? list.total ?? 0 : 0, list.threads.length);
    list.resultSearch = list.search;
    list.loadedMore = Boolean(m.cursor);
    list.attached = Boolean(m.attached);
    if (!list.threads.some(thread => thread.id === list.selectedId)) {
      list.selectedId = list.threads[0]?.id ?? '';
      list.explicitSelection = false;
    }
    if (lastState && source === 'codex') renderDesktopConnection(lastState);
    if (source !== threadSource) return;
    if (modeDraft?.threadId !== list.selectedId) modeDraft = null;
    if (!m.cursor) forkQuery = null;
    closeMenu(); renderThreads(); updateThreadHint();
    if (!pendingShare) notice('会话列表已更新');
    return;
  }
  if (m.type !== 'state') return;
  const reported = Array.isArray(m.threadSources) ? m.threadSources.filter(source => typeof source?.id === 'string' && typeof source?.name === 'string') : [];
  const sources = reported.some(source => source.id === 'codex') ? reported : [{ id: 'codex', name: 'Codex' }, ...reported];
  for (const source of sources) knownSourceNames.set(source.id, source.name);
  for (const room of m.rooms) if (typeof room.source === 'string' && typeof room.sourceName === 'string') knownSourceNames.set(room.source, room.sourceName);
  const tabsChanged = sources.length !== threadSources.length || sources.some((source, index) =>
    source.id !== threadSources[index].id || source.name !== threadSources[index].name);
  const previousPluginStatus = currentPluginStatus();
  threadSources = sources;
  if (tabsChanged) {
    for (const [source, list] of threadLists) {
      if (sources.some(item => item.id === source)) continue;
      clearTimeout(list.searchTimer);
      if (list.request) pendingThreadRequests.delete(list.request.id);
      threadLists.delete(source);
    }
    renderThreadSources();
    if (!threadSources.some(source => source.id === threadSource)) selectThreadSource('codex');
  }
  if (previousPluginStatus !== currentPluginStatus()) updateThreadHint();
  if (noticeState.text === desktopConnectionLabels.retrying && ['connect-required', 'retry-required'].includes(m.desktop?.state)) {
    notice('Codex 未连接，共享已暂停', 'error');
  }
  const desktopRecovered = lastState?.desktop?.connected === false && m.desktop?.connected === true;
  const previousProgress = publicProgress(lastState), progress = publicProgress(m);
  if (m.desktop?.connected === false) desktopRefreshRequested = false;
  if (!nativeUpdates && m.appInfo) { appInfo = m.appInfo; renderAbout(); }
  renderRooms(m);
  if (desktopRecovered) {
    notice(m.desktop.state ? 'Codex 已连接；已停止的共享需重新分享，已发送的消息不会重发。' : 'Codex 已连接');
    refreshDesktopCatalog();
  }
  if (m.desktop?.forkSupport === 'native' && noticeState.text === '已请求打开新版桥接插件。') notice('Codex 已连接');
  if ((pendingShare || connectionAction) && previousProgress !== progress) {
    const current = connectionFor(false, m);
    if (progress && current?.stage === 'dns-check') {
      notice('本机暂时查不到新域名，正在向 Cloudflare 复查…');
    } else if (progress && current?.stage === 'dns-retry') {
      notice('临时域名解析失败，正在换一个公网入口重试…');
    } else if (progress && current?.stage === 'health') {
      notice(current.dnsRetry ? '正在检查新入口，最多等待 {seconds} 秒…' : '正在检查公网入口，最多等待 {seconds} 秒…',
        'ready', { seconds: Math.ceil(current.timeoutMs / 1000) });
    } else if (progress) notice(progress);
    else if (pendingShare && current?.state === 'online') notice('正在生成邀请…');
  }
};
function renderRoomPolicies(rooms) {
  const groups = [];
  let restoreFocus;
  function addGroup(items, { id, heading, hint, operation, label, state }) {
    if (!items.length) return;
    const section = el('section', null, 'policy-group');
    const title = el('h3', heading), description = el('p', hint, 'muted'), list = el('ul', null, 'policy-list');
    title.id = id + '-heading';
    description.id = id + '-hint';
    list.setAttribute('role', 'list');
    list.setAttribute('aria-labelledby', title.id);
    for (const room of items) {
      const row = el('li', null, 'policy-row'), identity = el('div', null, 'policy-identity');
      const scope = scopeBadge(room.intranetOnly);
      identity.append(el('bdi', room.title, 'policy-title'), scope);
      markBranch(identity, room.threadId);
      if (sourceOfRoom(room) !== 'codex') identity.append(hostBadge(room));
      const { enabled, disabled, unavailable } = state(room);
      const toggle = el('input', null, 'switch');
      toggle.type = 'checkbox';
      toggle.id = id + '-' + room.roomId;
      toggle.setAttribute('role', 'switch');
      toggle.setAttribute('aria-label', label([...identity.children].map(part => part.textContent).join(' · ')));
      toggle.setAttribute('aria-describedby', description.id);
      toggle.checked = enabled;
      toggle.disabled = disconnected || disabled;
      if (unavailable) {
        const reason = el('span', unavailable, 'muted');
        reason.id = toggle.id + '-reason';
        identity.append(reason);
        toggle.setAttribute('aria-describedby', reason.id);
      }
      toggle.onchange = () => {
        // Only show a permission change once the host confirms it for this invitation.
        toggle.checked = enabled;
        if (!toggle.disabled) send({ type: operation, roomId: room.roomId, enabled: !enabled });
      };
      if (document.activeElement?.id === toggle.id && !toggle.disabled) restoreFocus = toggle;
      row.append(identity, toggle);
      list.append(row);
    }
    section.append(title, description, list);
    groups.push(section);
  }
  addGroup(rooms.filter(room => room.canConfigureDesktopUploads === false
    || room.canConfigureDesktopUploads === true && typeof room.desktopUploads === 'boolean'), {
    id: 'desktop-upload', operation: 'set-desktop-uploads',
    heading: t('允许访客发送截图/附件'),
    hint: t('访客上传的截图和文件会保存到你的电脑。每条邀请单独设置，关闭后访客只能发送文字。'),
    label: title => t('{title}：允许访客发送截图/附件', { title }),
    state: room => ({
      enabled: room.canConfigureDesktopUploads && room.desktopUploads === true,
      disabled: !room.canConfigureDesktopUploads || room.state !== 'online',
      unavailable: !room.canConfigureDesktopUploads && t('此会话的执行环境或连接不支持访客附件。'),
    }),
  });
  addGroup(rooms.filter(room => room.canConfigureSource === true), {
    id: 'source', operation: 'set-source-access',
    heading: t('允许查看源码'),
    hint: t('浏览器访客可查看助手引用的项目代码和配置文件全文。关闭后无法收回已查看的内容。'),
    label: title => t('{title}：允许查看源码', { title }),
    state: room => ({
      enabled: room.sourceEnabled === true,
      disabled: room.sourceEnabled !== true && room.state !== 'online',
    }),
  });
  $('#room-policies').replaceChildren(...groups);
  restoreFocus?.focus({ preventScroll: true });
}
function renderRoomSources(m, active) {
  const shown = roomTabsShown(m), ids = roomSources(m);
  $('#room-sources').hidden = !shown;
  if (!shown) return;
  if (!ids.includes(roomSource)) roomSource = 'codex';
  const move = step => {
    const index = ids.indexOf(roomSource) + step;
    selectRoomSource(ids[(index + ids.length) % ids.length], true);
  };
  $('#room-sources').replaceChildren(...ids.map(id => {
    const rooms = active.filter(room => sourceOfRoom(room) === id);
    const tab = sourceTab(id, id === roomSource, selectRoomSource, move);
    tab.append(el('span', sourceName(id)), el('span', threadCount(rooms), 'count'));
    // A waiting decision in the other tab stays visible from this one.
    if (rooms.some(room => room.guests.some(guest => guest.status === 'pending') || room.proposals.some(p => p.status === 'pending'))) {
      const dot = el('span', null, 'source-pending'); dot.setAttribute('aria-label', t('有待处理事项')); dot.setAttribute('title', t('有待处理事项')); tab.append(dot);
    }
    return tab;
  }));
}
function selectRoomSource(source, focus = false) {
  if (focus) [...$('#room-sources').children].find(tab => tab.dataset.source === source)?.focus();
  if (source === roomSource) return;
  roomSource = source;
  if (lastState) renderRooms(lastState);
}
function additionalInvite(room) {
  const lan = !room.intranetOnly;
  const previous = lastState.history?.some(entry => entry.threadId === room.threadId && entry.intranetOnly === lan && !entry.localOnly);
  const row = el('div', null, 'additional-invite');
  const add = button(lan ? '添加内网邀请' : '添加公网邀请', () => {
    if (shareBlocked(lan) || activeRoom(room.threadId, lan) || activeRoom(room.threadId, !lan)?.roomId !== room.roomId) return;
    if (previous) return reshare(room.threadId, lan);
    chooseInviteLifetime({ type: 'share', threadId: room.threadId, intranetOnly: lan, ownerName: room.ownerName }, lan);
  }, 'add-invite-button');
  const hint = el('span', t('两种邀请的访客可看到同一会话，原链接保持有效。'), 'muted');
  hint.id = 'add-invite-hint-' + room.roomId;
  add.setAttribute('aria-describedby', hint.id);
  add.disabled = shareBlocked(lan);
  row.append(add, hint);
  return row;
}
function appendAdmissionWarning(parent, settings) {
  if (!settings?.autoAdmitVisitors && !settings?.autoAdmitAgents) return;
  const warning = settings.autoAdmitAgents
    ? (settings.autoAdmitVisitors ? t('访客和 Agent 均可免审批加入。仅将邀请发给信任的人。') : t('Agent 可免审批加入。仅将邀请发给信任的人。'))
    : t('访客可免审批加入。仅将邀请发给信任的人。');
  parent.append(el('p', warning, 'muted'));
}
function roomInvitation(room, m, dual) {
  const invite = el('div', null, 'invite'), row = el('div', null, 'invite-row');
  const lanReady = room.intranetOnly !== true || currentLanInvite(room, m);
  if (room.apiShare) {
    row.append(el('p', t('API 专属 Fork · 每份邀请仅限一次访问，空闲 30 分钟后停止共享。'), 'muted'),
      button('停止共享', () => send({ type: 'revoke', roomId: room.roomId }), 'danger'));
    invite.append(row);
    return invite;
  }
  if (dual) {
    row.append(scopeBadge(room.intranetOnly));
    if (!lanReady || room.state !== 'online') row.append(badge(lanReady ? room.state : 'offline'));
    attentionTargets.set(room.roomId, invite);
  }
  if (lanReady) {
    const copy = !dual ? '复制邀请' : room.intranetOnly ? '复制内网邀请' : m.network?.localOnly ? '复制本机邀请' : '复制公网邀请';
    const input = inviteInput(room.roomId, room.inviteUrl);
    if (dual) input.setAttribute('aria-label', t(copy));
    row.append(input, button(copy, () => copyInvite(room.inviteUrl)));
  } else {
    invite.append(el('p', t('共享已暂停，正在等待内网地址和 Desktop 可用。'), 'muted'));
    row.append(button('选择内网地址', openLanAddressPicker));
  }
  const stop = !dual ? '停止共享' : room.intranetOnly ? '停止内网共享' : m.network?.localOnly ? '停止本机共享' : '停止公网共享';
  row.append(button(stop, () => send({ type: 'revoke', roomId: room.roomId }), 'danger'));
  if (room.state === 'offline') {
    if (lanReady) invite.append(el('p', t('连接中断，正在恢复原邀请；也可重新分享，新邀请需重新发送。'), 'muted'));
    if (room.threadId && (m.history ?? []).some(entry => entry.threadId === room.threadId
      && (entry.intranetOnly === undefined || entry.intranetOnly === Boolean(room.intranetOnly)))) {
      row.append(reshareButton(room.threadId, '', room.intranetOnly === true));
    }
  }
  invite.append(row);
  if (!dual && lanReady) appendAdmissionWarning(invite, m.settings);
  if (room.intranetOnly === true && lanReady && m.network.guestOrigin) {
    invite.append(el('p', m.network.hostnameAvailable
      ? t('邀请先通过 IP 打开。访客浏览器能连接主机名时会自动切换，否则继续使用 IP。')
      : t('当前使用 IP 邀请。地址变更后，访客可能需要导入原身份或重新申请。'), 'muted'));
  }
  if (room.intranetOnly === true) {
    invite.append(el('p', room.inviteExpiresAt === null
      ? t('不设固定到期时间 · 包含本会话中已展示的文本记录')
      : t('有效至 {time} · 到期后自动结束共享', { time: new Date(room.inviteExpiresAt).toLocaleString(i18n.language) }), 'muted'));
    if (m.network?.restartRecoverySupported === false) invite.append(el('p', t(restartInviteHint), 'muted'));
    else if (room.inviteExpiresAt === null) invite.append(el('p', t('不设固定到期时间；停止共享会撤销邀请。重启恢复取决于后台运行设置及原地址是否可用。'), 'muted'));
  } else {
    invite.append(el('p', t('有效至 {time} · 包含本会话中已展示的文本记录', { time: new Date(room.expiresAt).toLocaleTimeString(i18n.language) }), 'muted'));
    if (room.renewalSupported === true) invite.append(el('p', t('连接正常时自动续期'), 'muted'));
    else if (room.renewalSupported === false) invite.append(el('p', t('当前中继不支持自动续期'), 'muted'));
  }
  if (perShare() && !m.network.localOnly && !dual && room.threadId && room.state === 'online' && !activeRoom(room.threadId, !room.intranetOnly)) {
    invite.append(additionalInvite(room));
  }
  return invite;
}
function renderRooms(m) {
  if (lastState && JSON.stringify(lastState.settings?.exportPolicy) !== JSON.stringify(m.settings?.exportPolicy)) window.Co2Export?.close();
  const branchesChanged = JSON.stringify(lastState?.forks) !== JSON.stringify(m.forks)
    || JSON.stringify(lastState?.apiForks) !== JSON.stringify(m.apiForks);
  // A live plugin can be replaced while the Desktop stays connected. Drop
  // stale results (including a previously successful probe) before rendering.
  if (threadSource === 'codex' && (lastState?.desktop?.connected !== m.desktop?.connected
    || lastState?.desktop?.forkSupport !== m.desktop?.forkSupport)) forkQuery = null;
  lastState = m;
  if (branchesChanged) { indexBranches(m.forks, m.apiForks); renderThreads(); }
  updateThreadHint();
  for (const requestId of recoveryDecisions.keys()) {
    const request = (m.recoveryRequests ?? []).find(item => recoveryKey(item) === requestId);
    if (!request || !['pending', 'failed'].includes(request.status)) recoveryDecisions.delete(requestId);
  }
  if (pendingInviteLifetime && (!scopeAllowed(true) || pendingInviteLifetime.lanAddress !== m.network.lanAddress
    || (pendingInviteLifetime.lanAddress && !lanCandidates().has(pendingInviteLifetime.lanAddress)))) {
    cancelInviteLifetime(); notice('访问范围已变更，请重新生成邀请。');
  }
  const currentLan = pendingInviteLifetime && activeRoom(inviteTarget(pendingInviteLifetime.request), true);
  if (currentLan && currentLan.roomId !== pendingInviteLifetime.activeRoomId) {
    cancelInviteLifetime(); notice('此会话已在共享，请在「共享会话」中查看邀请。');
  }
  updateShare();
  renderShareLimit(m.settings);
  renderShareApi();
  renderExportSettings();
  renderAdmission();
  renderMessageApproval(m.settings?.messageApproval);
  attentionTargets.clear(); renderAttention(m);
  renderConnection(m);
  renderDesktopConnection(m);
  renderUsageTips();
  const expandedProposals = new Set([...document.querySelectorAll('.proposal-review[open]')].map(node => node.dataset.proposal));
  proposalPreviewObserver?.disconnect();
  $('#rooms').replaceChildren();
  invitationInputs.clear();
  const active = m.rooms.filter(room => room.state !== 'revoked');
  renderRoomSources(m, active);
  $('#room-count').textContent = threadCount(active.filter(room => inRoomSource(m, sourceOfRoom(room))));
  $('#active-count').textContent = threadCount(active);
  $('#guest-count').textContent = active.reduce((n, room) => n + room.guests.filter(guest => guest.status === 'admitted').length, 0);
  const pending = active.reduce((n, room) => n + room.guests.filter(guest => guest.status === 'pending').length + room.proposals.filter(p => p.status === 'pending').length, 0)
    + (m.recoveryRequests ?? []).filter(request => ['pending', 'failed'].includes(request.status)).length;
  $('#nav-pending').textContent = pending;
  $('#nav-pending').hidden = pending === 0;
  $('#workspace').dataset.sharing = m.rooms.some(room => room.state !== 'revoked') ? 'true' : 'false';
  const hasRecoveryRequests = renderRecoveryRequests(m);
  const waiting = m.waitingLanRooms ?? [];
  for (const room of waiting) {
    const card = el('section', null, 'room');
    attentionTargets.set(room.roomId, card);
    const title = el('h2', room.title); title.append(scopeBadge(true)); markBranch(title, room.threadId);
    card.append(title, el('p', t('共享已暂停，正在等待内网地址和 Desktop 可用。'), 'muted'),
      button('选择内网地址', openLanAddressPicker),
      button('停止共享', () => send({ type: 'stop-waiting-lan-room', roomId: room.roomId }), 'danger'));
    $('#rooms').append(card);
  }
  const current = m.rooms.filter(room => !waiting.some(saved => saved.roomId === room.roomId));
  // Settings lists all active invitations, independent of the selected shared-room tab.
  renderRoomPolicies(current.filter(room => room.state !== 'revoked'));
  const visible = current.filter(room => (room.state !== 'revoked' || (m.attention ?? []).some(item => item.roomId === room.roomId))
    && inRoomSource(m, sourceOfRoom(room)));
  const grouped = new Map();
  for (const room of visible) {
    // An ended entrance can still have its own alert and dismissal action.
    const key = room.state === 'revoked' || !room.threadId ? room : room.threadId;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(room);
  }
  if (!visible.length) {
    if (!hasRecoveryRequests && !waiting.length) {
      $('#rooms').append(emptyState.cloneNode(true)); i18n.apply();
      $('#empty-browse').onclick = () => selectTab('sessions', true);
    }
    renderHistory(m);
    if (m.historyFailed) $('#rooms').append(el('p', t('分享历史未能保存，请检查本机运行目录权限。'), 'muted'));
    if (m.authorHistoryFailed) $('#rooms').append(el('p', t('消息作者信息未能保存，重新分享后部分署名可能无法恢复。'), 'muted'));
    return;
  }
  for (const entrances of grouped.values()) {
    const [room] = entrances, dual = entrances.length > 1;
    const section = el('section', null, 'room'), heading = el('div', null, 'room-heading'), title = el('div'), identity = el('div', null, 'room-identity');
    attentionTargets.set(room.roomId, section);
    section.dataset.state = room.state;
    const mark = el('span', '↗', 'session-icon'); mark.setAttribute('aria-hidden', 'true');
    const roomHeading = el('h2', room.title);
    markBranch(roomHeading, room.threadId);
    if (!dual) roomHeading.append(scopeBadge(room.intranetOnly === true));
    if (room.state === 'revoked') roomHeading.append(badge(room.state));
    if (sourceOfRoom(room) !== 'codex') roomHeading.append(hostBadge(room));
    title.append(roomHeading, el('p', t('分享者：{name}', { name: room.ownerName || t('分享者') }), 'muted'));
    identity.append(mark, title); heading.append(identity);
    const lanReady = room.intranetOnly !== true || currentLanInvite(room, m);
    if (room.state === 'revoked') {
      heading.append(button('我知道了', () => send({ type: 'dismiss-room', roomId: room.roomId })));
    } else if (!dual) heading.append(badge(lanReady ? room.state : 'offline'));
    else if (entrances.every(entry => entry.state === 'online' && (!entry.intranetOnly || currentLanInvite(entry, m)))) {
      heading.append(badge('online'));
    }
    section.append(heading);
    if (room.historyTruncated === true) section.append(el('p', t('当前仅显示部分历史记录。'), 'muted'));
    if (room.state !== 'revoked') {
      if (dual) appendAdmissionWarning(section, m.settings);
      for (const entry of entrances) section.append(roomInvitation(entry, m, dual));
    }
    const body = el('div', null, 'room-body');
    const guests = entrances.flatMap(entry => entry.guests.map(guest => guestCard(entry, guest, dual)));
    const proposals = entrances.flatMap(entry => entry.proposals.map(proposal => ({ entry, proposal })))
      .reverse().sort((a, b) => b.proposal.createdAt - a.proposal.createdAt);
    body.append(group('访客', guests, card => card, room.state === 'revoked' ? '访客访问已结束' : '等待访客申请加入'),
      group('协作建议', proposals, ({ entry, proposal }) => proposalCard(entry, proposal, expandedProposals, dual),
        room.state === 'revoked' ? '此共享已结束' : '暂无协作消息'));
    section.append(body);
    if (entrances.some(entry => entry.approvalPending)) {
      const tool = el('p', t('{host} 发起了工具审批，请在原生会话中处理。', { host: roomHostName(room) }), 'tool-notice');
      for (const entry of entrances) attentionTargets.set(`${entry.roomId}:tool:tool`, tool);
      section.append(tool);
    }
    if (room.endReason === 'expired') section.append(el('p', t('邀请已到期，请从分享历史重新分享。'), 'tool-notice'));
    if (room.lastError) section.append(el('p', t(room.lastError), 'tool-notice'));
    $('#rooms').append(section);
  }
  renderHistory(m);
  if (m.historyFailed) $('#rooms').append(el('p', t('分享历史未能保存，请检查本机运行目录权限。'), 'muted'));
  if (m.authorHistoryFailed) $('#rooms').append(el('p', t('消息作者信息未能保存，重新分享后部分署名可能无法恢复。'), 'muted'));
};

const claudePluginHints = new Map([
  ['checking', '正在检查 Claude Code 的 co2 插件…'],
  ['ready', 'Claude Code 的 co2 插件已安装并启用。最近会话按页加载，待打开的会话需先在 Claude Desktop 中打开。'],
  ['installed', 'co2 插件已安装。在已打开的 Claude Code 会话中运行 /reload-plugins，或新开一条会话。'],
  ['updated', 'co2 插件已更新。在已打开的 Claude Code 会话中运行 /reload-plugins，或新开一条会话。'],
  ['missing', '找不到 Claude Code 命令行。安装后点「刷新会话」重试，也可以在 Claude Code 中手动安装 co2 插件。'],
  ['disabled', 'co2 插件已停用。在 Claude Code 的 /plugin 中启用后，点「刷新会话」。'],
  ['manual', '在 Claude Code 的 /plugin 中更新 codex-co2 市场，再安装或更新 co2 插件。完成后点「刷新会话」。'],
  ['conflict', '请在 Claude Code 的 /plugin 中核对 co2 插件的来源和版本，再点「刷新会话」。'],
  ['failed', 'co2 插件自动安装未完成。点「刷新会话」重试，或在 Claude Code 中手动安装。'],
]);
const codexAgentHints = new Map([
  ['checking', '正在检查 Codex 的 co2-agent 插件…'],
  ['ready', 'Codex 的 co2-agent 插件已安装并启用，可用邀请链接加入共享。'],
  ['disabled', 'co2-agent 已停用。要用 Codex 加入共享，请在 Codex 的插件管理中启用它。'],
  ['external', 'co2-agent 已从其他市场安装，可在 Codex 的插件管理中查看。'],
  ['conflict', '请在 Codex 的插件管理中核对 co2-agent 的来源，再点「刷新会话」。'],
  ['unavailable', '找不到 Codex Desktop 的插件安装工具。安装 Codex Desktop 后，点「刷新会话」重试。'],
  ['failed', 'co2-agent 自动安装未完成。点「刷新会话」重试。'],
]);
const harnessPluginHints = new Map([
  ['checking', '正在检查 DeepSeek Harness 的 Co² 插件…'],
  ['ready', 'Harness 插件已安装。打开 Harness 并启用插件后，这里会列出已打开的顶层会话。'],
  ['installed', 'Harness 插件已自动安装。请在 Harness 中打开要分享的会话；若插件已停用，请在插件页启用。'],
  ['updated', 'Harness 插件已更新。若会话未出现，请检查 Harness 插件状态，再点「刷新会话」。'],
  ['missing', '找不到 DeepSeek Harness 的随包安装工具。安装 Harness 后，点「刷新会话」重试。'],
  ['initialize', '请先打开一次 DeepSeek Harness 完成初始化，再点「刷新会话」安装插件。'],
  ['incompatible', '当前 Harness 版本与随包插件不兼容，未执行安装。请查看使用指南中的支持版本。'],
  ['disabled', 'Harness 的 Co² 插件已停用，自动安装会保留此设置。请在 Harness 插件页启用后刷新。'],
  ['conflict', 'Harness 中存在其他来源的 Co² 插件。请在 Harness 插件页核对来源后刷新。'],
  ['failed', 'Harness 插件自动安装未完成。请检查 Harness 插件管理，再点「刷新会话」重试。'],
]);
function updateThreadHint() {
  const { threads, selectedId } = threadList();
  if (threads.find(thread => thread.id === selectedId)?.available === false) {
    $('#thread-hint').textContent = t('请先在 Claude Desktop 或命令行中打开这条会话，再刷新列表后分享。'); return;
  }
  const hints = threadSource === 'codex' ? codexAgentHints : threadSource === 'claude-code' ? claudePluginHints : threadSource === 'deepseek-harness' ? harnessPluginHints : null;
  if (threadSource === 'codex' && currentPluginStatus() === 'ready'
    && lastState?.desktop?.transport === 'desktop-app-tools' && lastState.desktop.connected !== true) {
    $('#thread-hint').textContent = t('加入共享的 co2-agent 插件已就绪；分享本机会话还需完成上方桥接连接。'); return;
  }
  const pluginHint = hints?.get(currentPluginStatus());
  if (pluginHint) { $('#thread-hint').textContent = t(pluginHint); return; }
  const { attached } = threadList();
  if (threadSource === 'claude-code') {
    $('#thread-hint').textContent = t('最近会话按页加载，点击「加载更多会话」查看更早的会话。待打开的会话需先在 Claude Desktop 中打开。'); return;
  }
  $('#thread-hint').textContent = pluginSource()
    ? t('这里列出 {name} 插件当前提供的会话，右键可快捷分享。', { name: sourceName(threadSource) })
    : attached === undefined ? t('选择会话后生成邀请，也可右键快捷分享。')
    : attached
    ? t('已加载 {count} 条会话，按项目分组。右键分享后自动接入；新会话先正常发出首条消息。', { count: threads.length })
    : t('独立实验环境中的会话。右键选择「分享会话」。');
}
function updateLanguage() {
  i18n.apply(); $('#language').value = i18n.language;
  selectTab(activeTab); updateProfileName(); $('#name-hint').textContent = t(nameHint);
  updateShare(); updateThreadHint();
  renderInviteLifetimeHint();
  renderShareLimit();
  renderAbout();
  renderBackground();
  renderDiagnostics();
  const { threads, attached, error } = threadList();
  if (threads.length || attached !== undefined || error) {
    const scroll = document.querySelector('.catalog-scroll'); const top = scroll?.scrollTop;
    renderThreads(); if (scroll) scroll.scrollTop = top;
  }
  if (lastState) { const top = $('#rooms').scrollTop; renderRooms(lastState); $('#rooms').scrollTop = top; }
  notice(noticeState.text, noticeState.tone, noticeState.values);
  if (disconnected) disableDisconnectedControls();
}
i18n.onChange(updateLanguage);
$('#language').onchange = () => {
  if (i18n.setLanguage($('#language').value)) window.webkit?.messageHandlers?.languagePreference?.postMessage(i18n.language);
};
updateLanguage();
