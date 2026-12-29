import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// Synthetic DOM and transport verify local decisions, never native rendering or a real share.
const html = fs.readFileSync(new URL('../owner/index.html', import.meta.url), 'utf8');
const script = fs.readFileSync(new URL('../owner/owner.js', import.meta.url), 'utf8');
const languageScript = fs.readFileSync(new URL('../owner/i18n.js', import.meta.url), 'utf8');
const messages = JSON.parse(fs.readFileSync(new URL('../owner/locales.json', import.meta.url), 'utf8'));
class Element {
  constructor(tag = 'div') { Object.assign(this, { tag, children: [], dataset: {}, style: {}, value: '', textContent: '', disabled: false, checked: false }); }
  set innerHTML(_) { throw new Error('Untrusted collaboration text must stay plain text'); }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; if (this.tag === 'select') this.value = children[0]?.value ?? ''; }
  get firstElementChild() { return this.children[0]; }
  cloneNode() { const copy = new Element(this.tag); copy.textContent = this.textContent; return copy; }
  setAttribute(name, value) { this[name] = value; }
  getAttribute(name) { return this[name]; }
  removeAttribute(name) { delete this[name]; }
  addEventListener(name, fn) { this[`on${name}`] = fn; }
  focus() { this.focused = true; if (this.document) this.document.activeElement = this; }
  showModal() { assert.ok(!this.open, 'a second modal must not be opened'); this.open = true; }
  close() { this.open = false; this.onclose?.(); }
  scrollIntoView() { this.scrolledIntoView = true; }
  select() { this.selected = true; }
  contains(node) { return this === node || this.children.some(c => c.contains(node)); }
}
function browser({ storage = new Map(), nativeLanguage, nativeCopy = 'success', browserClipboard, nativeUpdater = false, nativeBackground = false, backgroundState, appInfo, updateState, reducedMotion = false, nativeNotifications = false, nativeDiagnostics = false } = {}) {
  const elements = Object.fromEntries([...html.matchAll(/<(\w+)[^>]*\bid="([^"]+)"[^>]*>/g)].map(m => {
    const node = new Element(m[1]); node.id = m[2];
    for (const attr of m[0].matchAll(/([\w-]+)="([^"]*)"/g)) node.setAttribute(attr[1], attr[2]);
    node.hidden = /\shidden[\s>]/.test(m[0]);
    return [m[2], node];
  }));
  elements.rooms.append(new Element());
  const connection = new Element(), sent = [], copies = [], copyRequests = [], copyTimeouts = new Map(), tipTimeouts = new Map(), searchTimeouts = new Map(), preferences = [], updates = [], links = [], background = [], diagnostics = [];
  let timerSequence = 0;
  let socket, redacted;
  class Socket {
    static OPEN = 1;
    constructor() { socket = this; this.readyState = 0; }
    send(data) { sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; this.onclose(); }
  }
  const descendants = e => [e, ...e.children.flatMap(descendants)];
  for (const match of html.matchAll(/<select[^>]*\bid="([^"]+)"[^>]*>(.*?)<\/select>/gs)) {
    for (const option of match[2].matchAll(/<option\b([^>]*)>([^<]*)<\/option>/g)) {
      const node = new Element('option'); node.textContent = option[2];
      for (const attr of option[1].matchAll(/([\w-]+)="([^"]*)"/g)) node.setAttribute(attr[1], attr[2]);
      elements[match[1]].append(node);
    }
  }
  const document = {
    documentElement: new Element('html'), activeElement: null,
    querySelector: s => s === '.connection' ? connection : elements[s.slice(1)],
    querySelectorAll: selector => {
      const all = Object.values(elements).flatMap(descendants);
      if (selector === 'button') return all.filter(e => e.tag === 'button');
      const attribute = selector.match(/^\[([^\]]+)\]$/)?.[1];
      return attribute ? all.filter(e => e.getAttribute(attribute) != null) : [];
    },
    createElement: tag => { const node = new Element(tag); node.document = document; return node; },
    createElementNS: (_namespace, tag) => document.createElement(tag),
    addEventListener() {},
  };
  for (const node of Object.values(elements).flatMap(descendants)) node.document = document;
  const window = { Co2Messages: messages, co2Language: nativeLanguage, co2AppInfo: appInfo, co2UpdateState: updateState, co2BackgroundState: backgroundState,
    innerWidth: 1024, innerHeight: 768, addEventListener() {}, matchMedia: () => ({ matches: reducedMotion, addEventListener() {} }), open: (...args) => links.push(args), webkit: { messageHandlers: {
    copyInvite: { postMessage: value => {
      copyRequests.push(JSON.parse(JSON.stringify(value)));
      if (nativeCopy === 'throw') throw new Error('Synthetic native bridge failure');
      copies.push(value.url);
      if (nativeCopy === 'success') window.co2InviteCopyResult({ requestId: value.requestId, ok: true });
    } }, languagePreference: { postMessage: value => preferences.push(value) },
  } } };
  if (nativeCopy === false) delete window.webkit.messageHandlers.copyInvite;
  if (nativeUpdater) window.webkit.messageHandlers.appUpdates = { postMessage: value => updates.push(JSON.parse(JSON.stringify(value))) };
  if (nativeBackground) window.webkit.messageHandlers.backgroundService = { postMessage: value => background.push(JSON.parse(JSON.stringify(value))) };
  if (nativeNotifications) window.webkit.messageHandlers.notificationSettings = { postMessage() {} };
  if (nativeDiagnostics) window.webkit.messageHandlers.diagnosticLogs = { postMessage: value => diagnostics.push(JSON.parse(JSON.stringify(value))) };
  vm.runInNewContext(languageScript + '\n' + script, {
    document,
    WebSocket: Socket, URL, URLSearchParams, location: { hash: '#owner=synthetic-only', pathname: '/' },
    history: { replaceState(_state, _title, url) { redacted = url; } },
    window, navigator: browserClipboard ? { clipboard: browserClipboard } : {},
    setTimeout: (fn, delay) => {
      const timers = delay === 3000 ? copyTimeouts : delay === 8000 ? tipTimeouts : delay === 200 ? searchTimeouts : null;
      if (!timers) return setTimeout(fn, delay);
      const id = `synthetic-timer-${++timerSequence}`; timers.set(id, fn); return id;
    },
    clearTimeout: id => { if (!copyTimeouts.delete(id) && !tipTimeouts.delete(id) && !searchTimeouts.delete(id)) clearTimeout(id); },
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
  });
  socket.readyState = 1; socket.onopen();
  assert.equal(redacted, '/');
  const receive = m => socket.onmessage({ data: JSON.stringify(m) });
  const nodes = () => [...descendants(elements.rooms), ...descendants(elements['room-policies'])];
  const click = text => { const b = nodes().find(e => e.tag === 'button' && e.textContent === text); assert.ok(b, `Missing ${text}`); b.onclick(); };
  const threadRows = () => descendants(elements.threads).filter(e => e.className === 'thread-row');
  return { elements, socket, sent, copies, copyRequests, copyTimeouts, tipTimeouts, preferences, updates, links, background, diagnostics, receive, nodes, click, threadRows, window,
    flushSearches() { for (const [id, fn] of [...searchTimeouts]) { searchTimeouts.delete(id); fn(); } },
    expireCopies() { for (const [id, fn] of [...copyTimeouts]) { copyTimeouts.delete(id); fn(); } },
    acknowledgeCopy(ok, request = copyRequests.at(-1)) { window.co2InviteCopyResult({ requestId: request.requestId, ok }); } };
}
const room = () => ({ roomId: 'room-1', title: '<script>synthetic title</script>', ownerName: 'A', state: 'online',
  expiresAt: Date.now() + 3600000, inviteUrl: 'https://example.invalid/#invite=synthetic',
  guests: [{ id: 'guest-1', name: '<img onerror=synthetic>', status: 'pending' }],
  proposals: [{ id: 'proposal-1', name: 'B', status: 'pending', text: '<script>synthetic proposal</script>' }], approvalPending: false });
test('export options follow host settings, restore failed toggles and dismiss disabled destinations without a thread refresh', () => {
  const page = browser(), e = page.elements;
  const state = { type: 'state', rooms: [], settings: { shareLimit: 10 } };
  page.receive(state);
  page.receive({ type: 'threads', threads: [{ id: 'synthetic', name: 'session' }] });
  const options = Object.values(e).filter(node => node.getAttribute('data-export-group'));
  assert.equal(options.length, 11);
  assert.ok(options.every(node => node.checked && !node.disabled));
  assert.equal(e['export-thread'].disabled, false);
  const archive = e['export-archive'];
  archive.checked = false; archive.onchange();
  assert.deepEqual(page.sent.at(-1), { type: 'set-export-option', group: 'attachments', option: 'archive', enabled: false });
  assert.ok(options.every(node => node.disabled));
  page.receive({ type: 'error', operation: 'set-export-option', message: 'disk failure' });
  assert.ok(archive.checked && !archive.disabled);
  let closed = 0;
  page.window.Co2Export = { close() { closed++; } };
  const restrict = formats => page.receive({ ...state, settings: { ...state.settings, exportPolicy: { formats, attachments: [] } } });
  restrict([]);
  assert.equal(closed, 1);
  assert.ok(e['export-thread'].hidden && e['export-thread'].disabled);
  assert.match(e['export-setting-status'].textContent, /关闭所有/);
  restrict(['md']);
  assert.equal(closed, 2);
  assert.ok(!e['export-thread'].hidden && !e['export-thread'].disabled);
  assert.deepEqual(options.filter(node => node.checked).map(node => node.value), ['md']);
  assert.match(e['export-setting-status'].textContent, /不含附件/);
  page.socket.close();
  assert.ok(options.every(node => node.disabled));
});

test('catalog failure replaces loading with an alert and a successful refresh clears it', () => {
  const page = browser();
  const message = 'Synthetic Desktop connection refused';
  page.receive({ type: 'error', operation: 'threads', message });
  assert.equal(page.elements.threads.children[0].textContent, message);
  assert.equal(page.elements.threads.children[0].getAttribute('role'), 'alert');
  assert.equal(page.elements.share.disabled, true);
  page.elements.refresh.onclick();
  assert.equal(page.sent.at(-1).type, 'threads');
  page.receive({ type: 'threads', threads: [{ id: 'synthetic-thread', name: 'Synthetic session' }] });
  assert.equal(page.threadRows().length, 1);
  assert.ok(page.elements.threads.children.every(e => e.getAttribute('role') !== 'alert'));
  page.receive({ type: 'error', operation: 'threads', message });
  assert.equal(page.threadRows().length, 1, 'Previously loaded rows survive a failed refresh');
  assert.equal(page.elements.threads.children[0].textContent, message);
});
const tab = (container, source) => container.children.find(child => child.dataset.source === source);
function expectThreadRequest(message, expected) {
  const { requestId, ...request } = message;
  assert.ok(Number.isSafeInteger(requestId) && requestId > 0);
  assert.deepEqual(request, { type: 'threads', ...expected });
  return requestId;
}
test('Codex and Claude Code sessions use separate tabs with their own list, count and selection', () => {
  const page = browser();
  page.receive({ type: 'state', rooms: [], connection: { state: 'local' } });
  assert.equal(page.elements['thread-sources'].hidden, true, 'no tabs without Claude Code');
  page.receive({ type: 'threads', threads: [{ id: 'codex-1', name: 'Codex session', cwd: '/p' }], total: 7 });
  page.receive({ type: 'state', rooms: [], connection: { state: 'local' }, threadSources: [{ id: 'codex', name: 'Codex' }, { id: 'claude-code', name: 'Claude Code' }] });
  assert.equal(page.elements['thread-sources'].hidden, false);
  assert.equal(tab(page.elements['thread-sources'], 'codex')['aria-selected'], 'true');
  assert.equal(tab(page.elements['thread-sources'], 'claude-code').children[0].textContent, 'Claude Code', 'the tab shows the name the plugin reported');
  assert.equal(page.elements['thread-count'].textContent, 7);

  tab(page.elements['thread-sources'], 'claude-code').onclick();
  expectThreadRequest(page.sent.at(-1), { search: '', source: 'claude-code' });
  assert.equal(tab(page.elements['thread-sources'], 'claude-code')['aria-selected'], 'true');
  assert.equal(page.threadRows().length, 0, 'the Codex rows are not reused');
  page.receive({ type: 'threads', threads: [{ id: 'codex-late', name: 'Late Codex page' }] });
  assert.equal(page.threadRows().length, 0, 'a late Codex reply does not fill the Claude Code tab');
  page.receive({ type: 'threads', source: 'claude-code', attached: true, threads: [{ id: 'claude-code:1', name: 'Claude session', cwd: '/p', source: 'claude-code' }], total: 1 });
  assert.equal(page.threadRows().length, 1);
  assert.equal(page.threadRows()[0].dataset.threadId, 'claude-code:1');
  assert.equal(page.elements['thread-count'].textContent, 1);
  assert.equal(page.elements.notice.textContent, '会话列表已更新');
  page.elements.refresh.onclick();
  expectThreadRequest(page.sent.at(-1), { search: '', source: 'claude-code' });

  tab(page.elements['thread-sources'], 'codex').onclick();
  expectThreadRequest(page.sent.at(-1), { search: '' });
  page.receive({ type: 'state', rooms: [], connection: { state: 'local' }, threadSources: [{ id: 'codex', name: 'Codex' }] });
  assert.equal(page.elements['thread-sources'].hidden, true);
});
test('Claude plugin status updates in place and only explicit refresh retries installation', () => {
  const page = browser(), e = page.elements;
  const state = pluginStatus => page.receive({ type: 'state', rooms: [], threadSources: [
    { id: 'claude-code', name: 'Claude Code', pluginStatus },
  ] });
  state('checking');
  const hint = e['thread-hint'], codexHint = hint.textContent;
  tab(e['thread-sources'], 'claude-code').onclick();
  expectThreadRequest(page.sent.at(-1), { source: 'claude-code', search: '' });
  assert.match(hint.textContent, /正在检查 Claude Code/);
  const sends = page.sent.length;
  for (const [status, text] of [
    ['missing', /找不到 Claude Code 命令行/], ['disabled', /已停用/], ['conflict', /来源和版本/], ['manual', /更新 codex-co2 市场/],
    ['failed', /刷新会话/], ['installed', /已安装。.*\/reload-plugins/], ['updated', /已更新。.*\/reload-plugins/],
    ['ready', /Claude Code 的 co2 插件已安装并启用/],
  ]) {
    state(status);
    assert.match(hint.textContent, text);
  }
  assert.equal(page.sent.length, sends, 'state broadcasts never launch another install');
  e.refresh.onclick();
  expectThreadRequest(page.sent.at(-1), { source: 'claude-code', search: '', verifyInstallation: true });
  e['thread-search'].value = 'test'; e['thread-search'].oninput(); page.flushSearches();
  const requestId = expectThreadRequest(page.sent.at(-1), { source: 'claude-code', search: 'test' });
  page.receive({ type: 'threads', requestId, source: 'claude-code', search: 'test', threads: [], total: 2, nextCursor: 1 });
  e['load-more'].onclick();
  expectThreadRequest(page.sent.at(-1), { source: 'claude-code', search: 'test', cursor: 1 });
  tab(e['thread-sources'], 'codex').onclick();
  assert.equal(hint.textContent, codexHint);
  state('failed');
  assert.equal(hint.textContent, codexHint);
});
test('Harness installation states are distinct, localized, and only explicit refresh retries', () => {
  for (const language of ['zh-CN', 'zh-TW', 'en']) {
    const page = browser({ nativeLanguage: language }), e = page.elements;
    const state = pluginStatus => page.receive({ type: 'state', rooms: [], threadSources: [
      { id: 'deepseek-harness', name: 'DeepSeek Harness', pluginStatus },
    ] });
    state('checking'); tab(e['thread-sources'], 'deepseek-harness').onclick();
    const count = page.sent.length, hints = new Set();
    for (const status of ['checking', 'missing', 'initialize', 'incompatible', 'disabled', 'conflict', 'failed', 'installed', 'updated', 'ready']) {
      state(status); assert.ok(e['thread-hint'].textContent); hints.add(e['thread-hint'].textContent);
    }
    assert.equal(hints.size, 10); assert.equal(page.sent.length, count);
    if (language === 'en') assert.match(e['thread-hint'].textContent, /Harness plugin is installed/);
    e.refresh.onclick();
    expectThreadRequest(page.sent.at(-1), { source: 'deepseek-harness', search: '', verifyInstallation: true });
  }
});

test('recent Claude sessions load more while unopened rows explain how to share and become available after refresh', () => {
  const page = browser(), e = page.elements;
  page.receive({ type: 'state', rooms: [], threadSources: [{ id: 'claude-code', name: 'Claude Code' }] });
  tab(e['thread-sources'], 'claude-code').onclick();
  const thread = { id: 'claude-code:recent', name: 'Recent unopened session', cwd: '/synthetic/project', available: false };
  page.receive({ type: 'threads', requestId: page.sent.at(-1).requestId, source: 'claude-code', threads: [thread], nextCursor: 30 });
  assert.ok(page.threadRows()[0].firstElementChild.children[1].children.some(node => node.textContent.includes('待打开')));
  assert.match(e['thread-hint'].textContent, /请先在 Claude Desktop/);
  assert.equal(e.share.disabled, true);
  assert.equal(e['load-more'].hidden, false);
  e['load-more'].onclick();
  expectThreadRequest(page.sent.at(-1), { source: 'claude-code', search: '', cursor: 30 });
  page.receive({ type: 'threads', requestId: page.sent.at(-1).requestId, source: 'claude-code', cursor: 30,
    threads: [{ ...thread, id: 'claude-code:older', name: 'Older unopened session' }], total: 2, nextCursor: null });
  assert.equal(page.threadRows().length, 2); assert.equal(e['load-more'].hidden, true);
  e.refresh.onclick();
  page.receive({ type: 'threads', requestId: page.sent.at(-1).requestId, source: 'claude-code', threads: [{ ...thread, available: true }], total: 1, nextCursor: null });
  assert.equal(e.share.disabled, false); assert.match(e['thread-hint'].textContent, /最近会话按页加载/);
  assert.ok(!page.sent.some(message => message.type === 'share'), 'listing and refresh never start sharing or open a native session');
});
test('Codex Agent setup failures can be retried from the Codex tab', () => {
  const page = browser(), e = page.elements;
  const state = pluginStatus => page.receive({ type: 'state', rooms: [],
    threadSources: [{ id: 'codex', name: 'Codex', pluginStatus }] });
  for (const [status, text] of [
    ['checking', /正在检查 Codex/], ['disabled', /co2-agent 已停用/], ['conflict', /核对 co2-agent 的来源/],
    ['external', /其他市场/], ['unavailable', /找不到 Codex Desktop/], ['failed', /co2-agent 自动安装未完成/],
  ]) {
    state(status);
    assert.match(e['thread-hint'].textContent, text);
  }
  assert.equal(page.sent.filter(message => message.verifyInstallation).length, 1);
  e.refresh.onclick();
  expectThreadRequest(page.sent.at(-1), { search: '', verifyInstallation: true });
  state('ready');
  assert.match(e['thread-hint'].textContent, /Codex 的 co2-agent 插件已安装并启用/);
  page.receive({ type: 'state', rooms: [], threadSources: [
    { id: 'codex', name: 'Codex', pluginStatus: 'failed' }, { id: 'claude-code', name: 'Claude Code', pluginStatus: 'ready' },
  ] });
  assert.match(e['thread-hint'].textContent, /co2-agent 自动安装未完成/);
  tab(e['thread-sources'], 'claude-code').onclick();
  assert.match(e['thread-hint'].textContent, /Claude Code 的 co2 插件已安装并启用/);
});
test('source tabs retain their own search, loaded pages and selected session', () => {
  const page = browser(), e = page.elements;
  const codex = { id: 'codex-1', name: 'Codex Alpha' };
  const secondCodex = { id: 'codex-2', name: 'Second Codex Alpha' };
  const claude = { id: 'claude-code:1', name: 'Claude Beta' };
  const reply = (requestId, fields) => page.receive({ type: 'threads', requestId, ...fields });
  const selectSource = source => tab(e['thread-sources'], source).onclick();
  page.receive({ type: 'state', rooms: [], threadSources: [{ id: 'claude-code', name: 'Claude Code' }] });
  const initial = page.sent.at(-1).requestId;

  e['thread-search'].value = 'alpha '; e['thread-search'].oninput();
  selectSource('claude-code');
  assert.equal(e['thread-search'].value, '');
  const claudeInitial = expectThreadRequest(page.sent.at(-1), { source: 'claude-code', search: '' });
  page.flushSearches();
  const codexSearch = expectThreadRequest(page.sent.at(-1), { search: 'alpha' });
  reply(claudeInitial, { source: 'claude-code', threads: [claude], total: 1 });
  reply(codexSearch, { search: 'alpha', threads: [codex], total: 4, nextCursor: 1 });
  reply(initial, { threads: [], total: 0 });
  assert.equal(e['thread-count'].textContent, 1);
  assert.equal(e['selected-title'].textContent, claude.name);

  e['thread-search'].value = 'beta'; e['thread-search'].oninput(); page.flushSearches();
  const claudeSearch = expectThreadRequest(page.sent.at(-1), { source: 'claude-code', search: 'beta' });
  reply(claudeSearch, { source: 'claude-code', search: 'beta', threads: [claude], total: 1 });
  selectSource('codex');
  const codexRefresh = expectThreadRequest(page.sent.at(-1), { search: 'alpha' });
  assert.equal(e['thread-search'].value, 'alpha ');
  assert.equal(e['thread-count'].textContent, 4);
  reply(codexRefresh, { search: 'alpha', threads: [codex], total: 4, nextCursor: 1 });
  e['load-more'].onclick();
  const codexPage = expectThreadRequest(page.sent.at(-1), { search: 'alpha', cursor: 1 });
  selectSource('claude-code');
  const claudeRefresh = expectThreadRequest(page.sent.at(-1), { source: 'claude-code', search: 'beta' });
  assert.equal(e['thread-search'].value, 'beta');
  reply(codexPage, { search: 'alpha', cursor: 1, threads: [secondCodex], total: 4, nextCursor: 2 });
  assert.equal(e['selected-title'].textContent, claude.name);
  page.receive({ type: 'error', operation: 'threads', requestId: claudeRefresh, message: 'Claude catalog temporarily unavailable' });
  assert.equal(e.threads.children[0].textContent, 'Claude catalog temporarily unavailable');

  selectSource('codex');
  assert.equal(e['thread-search'].value, 'alpha ');
  assert.equal(e['thread-count'].textContent, 4);
  assert.equal(page.threadRows().length, 2);
  page.threadRows()[1].firstElementChild.onclick();
  selectSource('claude-code');
  assert.equal(e['selected-title'].textContent, claude.name);
  selectSource('codex');
  assert.equal(e['selected-title'].textContent, secondCodex.name);
  assert.equal(e['load-more'].hidden, false);
  e['load-more'].onclick();
  expectThreadRequest(page.sent.at(-1), { search: 'alpha', cursor: 2 });
});
test('a newer source refresh discards stale pages, responses and errors', () => {
  const page = browser(), e = page.elements;
  const fresh = { id: 'codex-new', name: 'Fresh' };
  page.receive({ type: 'state', rooms: [], threadSources: [{ id: 'claude-code', name: 'Claude Code' }] });
  page.receive({ type: 'threads', requestId: page.sent.at(-1).requestId, threads: [fresh], total: 3, nextCursor: 1 });
  e['load-more'].onclick();
  const pageRequest = expectThreadRequest(page.sent.at(-1), { search: '', cursor: 1 });
  e.refresh.onclick();
  const staleRefresh = expectThreadRequest(page.sent.at(-1), { search: '' });
  e.refresh.onclick();
  const currentRefresh = expectThreadRequest(page.sent.at(-1), { search: '' });
  tab(e['thread-sources'], 'claude-code').onclick();
  const claudeRequest = expectThreadRequest(page.sent.at(-1), { source: 'claude-code', search: '' });
  tab(e['thread-sources'], 'codex').onclick();
  page.receive({ type: 'threads', requestId: currentRefresh, threads: [fresh], total: 1 });
  page.receive({ type: 'threads', requestId: pageRequest, cursor: 1, threads: [{ id: 'old-page', name: 'Old page' }], total: 3 });
  page.receive({ type: 'threads', requestId: staleRefresh, threads: [], total: 0 });
  page.receive({ type: 'error', operation: 'threads', requestId: staleRefresh, message: 'Stale Codex error' });
  page.receive({ type: 'error', operation: 'threads', requestId: claudeRequest, message: 'Claude catalog is offline' });
  assert.equal(e['selected-title'].textContent, fresh.name);
  assert.equal(e['thread-count'].textContent, 1);
  assert.equal(page.threadRows().length, 1);
  assert.equal(e['load-more'].hidden, true);
  assert.ok(e.threads.children.every(item => item.getAttribute('role') !== 'alert'));
  tab(e['thread-sources'], 'claude-code').onclick();
  assert.equal(e.threads.children[0].textContent, 'Claude catalog is offline');
});
test('shared rooms and share history split into Codex and Claude Code tabs without hiding pending decisions', () => {
  const page = browser(), e = page.elements;
  const codexRoom = { ...room(), roomId: 'codex-room', title: 'Codex share', threadId: 'codex-thread', guests: [], proposals: [] };
  const claudeRoom = { ...room(), roomId: 'claude-room', title: 'Claude share', threadId: 'claude-code:1', source: 'claude-code' };
  const history = [{ threadId: 'codex-past', title: 'Codex history', lastSharedAt: 1 }, { threadId: 'claude-code:2', title: 'Claude history', lastSharedAt: 2 }];
  const titles = () => page.nodes().filter(n => ['h2', 'strong'].includes(n.tag)).map(n => n.textContent);
  page.receive({ type: 'state', rooms: [codexRoom], connection: { state: 'local' }, history: [history[0]] });
  assert.equal(e['room-sources'].hidden, true, 'no tabs while only Codex is involved');
  page.receive({ type: 'state', rooms: [codexRoom, claudeRoom], connection: { state: 'local' }, history, threadSources: [{ id: 'codex', name: 'Codex' }, { id: 'claude-code', name: 'Claude Code' }] });
  assert.equal(e['room-sources'].hidden, false);
  assert.ok(titles().includes('Codex share') && titles().includes('Codex history'));
  assert.ok(!titles().includes('Claude share') && !titles().includes('Claude history'));
  assert.equal(e['room-count'].textContent, 1);
  assert.ok(tab(e['room-sources'], 'claude-code').children.some(n => n.className === 'source-pending'), 'a pending guest in the other tab is flagged');
  assert.equal(e['nav-pending'].textContent, 2, 'the navigation count still covers both sources');

  tab(e['room-sources'], 'claude-code').onclick();
  assert.equal(tab(e['room-sources'], 'claude-code')['aria-selected'], 'true');
  assert.ok(titles().includes('Claude share') && titles().includes('Claude history'));
  assert.ok(!titles().includes('Codex share') && !titles().includes('Codex history'));
});
const recoveryRequest = (overrides = {}) => ({ requestId: 'request-1', roomId: 'ended-room', threadId: 'synthetic-thread',
  title: '<script>synthetic old conversation</script>', name: '<img onerror=synthetic requester>',
  createdAt: Date.now() - 60000, expiresAt: Date.now() + 3600000, status: 'pending', ...overrides });
const network = (overrides = {}) => ({ perShare: overrides.configurable !== false, intranetOnly: false, lanAddress: null, configurable: true,
  interfaces: [{ name: 'synthetic-en0', address: '192.168.40.20' }], ...overrides });
const lanState = (overrides = {}) => ({ type: 'state', rooms: [], connection: { state: 'local' },
  network: network({ intranetOnly: true, lanAddress: '192.168.40.20' }), ...overrides });
function lifetimePage(options) {
  const page = browser(options);
  page.receive(lanState());
  page.receive({ type: 'threads', threads: [{ id: 'synthetic-thread', name: 'Synthetic session' }] });
  page.elements['owner-name'].value = 'A';
  return page;
}
const selectedLifetime = page => ['1h', '1d', '7d', 'permanent'].find(value => page.elements[`invite-lifetime-${value}`].checked);

test('Desktop reconnect is scoped to the new transport, allows a disconnected Desktop and never resends messages', () => {
  const page = browser(), e = page.elements;
  page.receive(lanState());
  assert.equal(e['desktop-connection'].hidden, true);
  e['reconnect-desktop'].onclick();
  assert.equal(page.sent.filter(m => m.type === 'reconnect-desktop').length, 0);
  const state = lanState({ desktop: { transport: 'desktop-app-tools', connected: false } });
  page.receive(state);
  assert.equal(e['desktop-connection'].hidden, false);
  assert.equal(e['desktop-status'].textContent, 'Codex 未连接，共享已暂停');
  assert.equal(e['reconnect-desktop'].hidden, false);
  assert.equal(e['reconnect-desktop'].textContent, '重试');
  assert.equal(e['reconnect-desktop'].disabled, false);
  e['reconnect-desktop'].onclick(); e['reconnect-desktop'].onclick();
  assert.equal(page.sent.filter(m => m.type === 'reconnect-desktop').length, 1);
  assert.equal(e['reconnect-desktop'].disabled, true);
  page.receive({ type: 'error', operation: 'reconnect-desktop', message: 'Synthetic connection failure' });
  assert.equal(e['reconnect-desktop'].disabled, false);
  assert.equal(e.notice.textContent, 'Synthetic connection failure');
  e['reconnect-desktop'].onclick();
  page.receive({ type: 'desktop-result' });
  assert.equal(e['desktop-status'].textContent, 'Codex 未连接，共享已暂停');
  assert.equal(e.notice.textContent, 'Codex 未连接，共享已暂停', 'a result without connected state is not a successful connection');
  e['reconnect-desktop'].onclick();
  page.receive({ ...state, desktop: { ...state.desktop, connected: true } });
  page.receive({ type: 'desktop-result' });
  assert.equal(e['desktop-status'].textContent, 'Codex 已连接');
  assert.equal(e['reconnect-desktop'].hidden, true);
  e['reconnect-desktop'].onclick();
  assert.equal(page.sent.filter(m => m.type === 'reconnect-desktop').length, 3);
  assert.equal(e.notice.textContent, 'Codex 已重新连接；已发送的消息不会重发。');
  assert.equal(page.sent.some(m => ['proposal', 'approve', 'share', 'reshare'].includes(m.type)), false);
  page.socket.close();
  assert.equal(e['reconnect-desktop'].disabled, true);
});

test('Desktop status, retry and queued proposals are translated without claiming completion', () => {
  const page = browser(), e = page.elements;
  const queuedRoom = room(); queuedRoom.proposals[0].status = 'queued';
  queuedRoom.proposals[0].preview = queuedRoom.proposals[0].text;
  queuedRoom.proposals[0].text = '';
  for (const connected of [true, false]) {
    page.receive(lanState({ rooms: [queuedRoom], desktop: { transport: 'desktop-app-tools', connected } }));
    for (const language of ['zh-CN', 'zh-TW', 'en']) {
      e.language.value = language; e.language.onchange();
      assert.equal(e['desktop-status'].textContent, messages[language][connected ? 'Codex 已连接' : 'Codex 未连接，共享已暂停']);
      assert.equal(e['reconnect-desktop'].hidden, connected);
      assert.equal(e['reconnect-desktop'].textContent, messages[language]['重试']);
      assert.ok(page.nodes().some(n => n.dataset.state === 'queued' && n.textContent === messages[language]['已提交到 Agent 队列']));
      assert.equal(page.nodes().find(n => n.className === 'proposal-preview').firstElementChild.textContent, queuedRoom.proposals[0].preview);
      assert.equal(page.nodes().some(n => n.textContent === messages[language]['提交结果不确定。请在 Codex 确认是否已执行；不会自动重试。']), false);
    }
  }
});

test('bridge clicks distinguish a manual Codex selection from an automatic first row', () => {
  for (const pick of ['default', 'first', 'second', 'removed']) {
    const page = browser(), e = page.elements;
    const threads = [{ id: 'first', name: 'First' }, { id: 'second', name: 'Second' }];
    page.receive(lanState({ desktop: { transport: 'desktop-app-tools', connected: false, state: 'connect-required' } }));
    page.receive({ type: 'threads', threads });
    if (pick !== 'default') page.threadRows()[pick === 'first' ? 0 : 1].firstElementChild.onclick();
    if (pick === 'removed') {
      e.refresh.onclick();
      page.receive({ type: 'threads', threads: threads.slice(0, 1) });
    }
    const explicit = ['first', 'second'].includes(pick);
    assert.equal(e['desktop-status'].textContent, explicit ? '连接 Codex 后，将尝试打开你选中的会话。' : '连接 Codex 后，将尝试打开最近更新的会话。');
    e['open-bridge'].onclick();
    assert.deepEqual(page.sent.at(-1), { type: 'reconnect-desktop', openBridge: true, ...(explicit && { returnThreadId: pick }) });
  }
});

test('passive Desktop states present localized user actions without opening or retrying automatically', () => {
  const page = browser(), e = page.elements;
  const cases = [
    ['install-required', '分享 Codex 会话需要安装桥接插件', '安装插件', false],
    ['update-required', 'Co² 桥接插件需要更新', '更新插件', false],
    ['connect-required', '连接 Codex 后，将尝试打开最近更新的会话。', '打开桥接页', false],
    ['retry-required', '插件仍保留连接信息。请稍后在后台重试。', '后台重试', false],
    ['disabled', 'Co² 桥接插件已停用，请在 Codex 中启用后检查连接', '检查连接', false],
    ['unavailable', '无法检查 Codex 连接，请重试', '重试', false],
    ['checking', '正在检查 Codex 连接…', '重试', true],
    ['recovering', '正在后台恢复 Codex 连接…', '重试', true],
    ['retrying', '正在后台恢复 Codex 连接…', '后台重试', true],
    ['installing', '请在 Codex 中完成插件安装或更新', '重试', true],
  ];
  for (const [state, label, action, busy] of cases) {
    page.receive(lanState({ desktop: { transport: 'desktop-app-tools', connected: false, state } }));
    for (const language of ['zh-CN', 'zh-TW', 'en']) {
      e.language.value = language; e.language.onchange();
      assert.equal(e['desktop-status'].textContent, messages[language][label]);
      const needsPage = state === 'connect-required';
      const button = e[needsPage ? 'open-bridge' : 'reconnect-desktop'];
      assert.equal(button.textContent, messages[language][action]);
      assert.equal(button.disabled, busy);
      assert.equal(e['reconnect-desktop'].hidden, needsPage || busy);
      assert.equal(e['open-bridge'].hidden, !needsPage);
      assert.equal(e['open-bridge'].disabled, !needsPage);
    }
  }
  assert.equal(page.sent.some(m => m.type === 'reconnect-desktop'), false);
  page.receive(lanState({ desktop: { transport: 'desktop-app-tools', connected: false, state: 'retry-required' } }));
  e['open-bridge'].onclick();
  e['reconnect-desktop'].onclick(); e['reconnect-desktop'].onclick();
  assert.deepEqual(page.sent.filter(m => m.type === 'reconnect-desktop'), [{ type: 'reconnect-desktop' }]);
  page.receive(lanState({ desktop: { transport: 'desktop-app-tools', connected: false, state: 'retrying' } }));
  page.receive({ type: 'desktop-result', connected: false });
  e['open-bridge'].onclick();
  assert.equal(page.sent.filter(m => m.type === 'reconnect-desktop').length, 1);
  assert.equal(e.notice.textContent, messages.en['正在后台恢复 Codex 连接…']);
  page.receive(lanState({ desktop: { transport: 'desktop-app-tools', connected: false, state: 'connect-required' } }));
  assert.equal(e.notice.textContent, messages.en['Codex 未连接，共享已暂停']);
  e['reconnect-desktop'].onclick();
  e['open-bridge'].onclick(); e['open-bridge'].onclick();
  assert.deepEqual(page.sent.filter(m => m.type === 'reconnect-desktop'), [
    { type: 'reconnect-desktop' }, { type: 'reconnect-desktop', openBridge: true },
  ]);
  page.receive(lanState({ desktop: { transport: 'desktop-app-tools', connected: true, state: 'connected' } }));
  page.receive({ type: 'desktop-result', connected: true });
  assert.equal(e.notice.textContent, messages.en['Codex 已连接；已停止的共享需重新分享，已发送的消息不会重发。']);
  assert.equal(e['reconnect-desktop'].hidden, true);
  assert.equal(page.sent.some(m => ['share', 'reshare', 'proposal', 'approve'].includes(m.type)), false);
});

test('pending proposal previews keep the complete input available before approval', () => {
  const page = browser(), proposal = room().proposals[0];
  proposal.preview = 'First line....';
  proposal.text = 'First line\n<script>synthetic second line</script>';
  page.receive(lanState({ rooms: [{ ...room(), proposals: [proposal] }] }));
  const details = page.nodes().find(node => node.className === 'proposal-review');
  assert.equal(details.open, false);
  assert.equal(details.children[0].firstElementChild.firstElementChild.textContent, proposal.preview);
  assert.equal(details.children[1].textContent, proposal.text);
  assert.ok(page.nodes().some(node => node.textContent === '确认并交给 Agent'));
});

test('usage tips rotate only through available settings and pause for reading', () => {
  const page = browser({ nativeBackground: true, nativeNotifications: true, backgroundState: { supported: true, enabled: true, status: 'running' } });
  const e = page.elements;
  const current = () => Object.values(e).find(node => node.dataset.current === 'true');
  const tick = () => { assert.equal(page.tipTimeouts.size, 1); page.tipTimeouts.values().next().value(); };
  page.receive(lanState({ desktop: { transport: 'desktop-app-tools', connected: true, capabilities: { uploads: true } } }));
  assert.equal(current().id, 'usage-tip-approval');
  tick();
  assert.equal(current().id, 'usage-tip-uploads');
  e['usage-tips'].onmouseenter();
  assert.equal(page.tipTimeouts.size, 0);
  e['usage-tip-next'].onclick();
  assert.equal(current().id, 'usage-tip-network');
  e['usage-tips'].onmouseleave();
  e['usage-tips'].onfocusin();
  assert.equal(page.tipTimeouts.size, 0);
  e['usage-tips'].onfocusout({ relatedTarget: null });
  tick();
  assert.equal(current().id, 'usage-tip-background');
  tick();
  assert.equal(current().id, 'usage-tip-notification');
  tick();
  assert.equal(current().id, 'usage-tip-share-limit');
  tick();
  assert.equal(current().id, 'usage-tip-approval');
  page.window.receiveCo2BackgroundState({ supported: true, enabled: true, status: 'foreground', foregroundOnly: true });
  assert.equal(e['usage-tip-background'].hidden, true);
  assert.equal(current().id, 'usage-tip-approval');
  e['usage-tip-pause'].onclick();
  assert.equal(e['usage-tip-pause'].getAttribute('aria-pressed'), 'true');
  assert.equal(page.tipTimeouts.size, 0);
  e['usage-tip-pause'].onclick();
  e['tab-settings'].onclick();
  assert.equal(e['usage-tips'].hidden, true);
  assert.equal(page.tipTimeouts.size, 0);
  e['tab-sessions'].onclick();
  assert.equal(e['usage-tips'].hidden, false);
  assert.equal(page.tipTimeouts.size, 1);
  page.receive(lanState({ network: network({ configurable: false }) }));
  assert.equal(e['usage-tip-uploads'].hidden, true);
  assert.equal(e['usage-tip-network'].hidden, true);
  tick();
  assert.equal(current().id, 'usage-tip-notification');
  tick();
  assert.equal(current().id, 'usage-tip-share-limit');
});

test('reduced motion keeps tips manually accessible without automatic rotation', () => {
  const page = browser({ reducedMotion: true }), e = page.elements;
  page.receive(lanState());
  assert.equal(e['usage-tip-controls'].hidden, false);
  assert.equal(e['usage-tip-notification'].hidden, true);
  assert.equal(e['usage-tip-pause'].hidden, true);
  assert.equal(page.tipTimeouts.size, 0);
  e['usage-tip-next'].onclick();
  assert.equal(e['usage-tip-network'].getAttribute('aria-hidden'), 'false');
  assert.equal(e['usage-tip-approval'].getAttribute('aria-hidden'), 'true');
});

test('both native reopen and first page load request installation verification', () => {
  const page = browser();
  const startup = { search: '', verifyInstallation: true };
  const first = expectThreadRequest(page.sent.at(-1), startup);
  page.window.co2ManagerOpened();
  assert.ok(expectThreadRequest(page.sent.at(-1), startup) > first);
  page.elements.refresh.onclick();
  expectThreadRequest(page.sent.at(-1), { search: '' });
});

test('a failed first Desktop connection retains an explicit retry before its transport is known', () => {
  const page = browser(), e = page.elements;
  const pending = lanState({ attached: true, desktop: { transport: null, connected: false, canReconnect: true } });
  page.receive(pending);
  assert.equal(e['desktop-status'].textContent, '正在连接 Codex…');
  assert.equal(e['reconnect-desktop'].hidden, true);
  page.receive({ type: 'error', operation: 'threads', message: 'desktop_bridge_connect_timeout' });
  assert.equal(e['desktop-connection'].hidden, false);
  assert.equal(e['usage-tip-uploads'].hidden, true, 'do not claim a transport capability before connection');
  assert.equal(e['reconnect-desktop'].hidden, false);
  assert.equal(e['reconnect-desktop'].disabled, false);
  e['reconnect-desktop'].onclick();
  assert.equal(page.sent.at(-1).type, 'reconnect-desktop');
  assert.equal(e['reconnect-desktop'].disabled, true);
  page.receive({ type: 'error', operation: 'reconnect-desktop', message: 'desktop_bridge_connect_timeout' });
  assert.equal(e['reconnect-desktop'].disabled, false);
  e['reconnect-desktop'].onclick();
  page.receive({ ...pending, desktop: { transport: 'desktop-app-tools', connected: true } });
  page.receive({ type: 'desktop-result', connected: true });
  assert.equal(e['desktop-status'].textContent, 'Codex 已连接');
  assert.equal(e['reconnect-desktop'].hidden, true);
  expectThreadRequest(page.sent.at(-1), { search: '' });
  page.receive({ type: 'threads', attached: true, threads: [{ id: 'synthetic-thread', name: 'Recovered session' }] });
  assert.equal(page.threadRows().length, 1);
  assert.ok(e.threads.children.every(node => node.getAttribute('role') !== 'alert'));
  assert.equal(page.sent.filter(m => m.type === 'reconnect-desktop').length, 2);
  assert.equal(page.sent.some(m => ['proposal', 'share', 'reshare'].includes(m.type)), false);
});

test('a deferred retry that finds legacy Desktop refreshes its catalog without showing new transport limits', () => {
  const page = browser(), e = page.elements;
  page.receive(lanState({ attached: true, desktop: { transport: null, connected: false, canReconnect: true } }));
  page.receive({ type: 'error', operation: 'threads', message: 'Synthetic first connection failure' });
  e['reconnect-desktop'].onclick();
  page.receive(lanState({ attached: true, desktop: null }));
  page.receive({ type: 'desktop-result', connected: true });
  assert.equal(e['desktop-connection'].hidden, true);
  assert.equal(e['usage-tip-uploads'].hidden, true);
  assert.equal(e.notice.textContent, 'Codex 已重新连接；已发送的消息不会重发。');
  expectThreadRequest(page.sent.at(-1), { search: '' });
});

test('Desktop handshake timeout explains retry in all manager languages without showing protocol codes', () => {
  const page = browser(), e = page.elements;
  const guidance = 'Codex 尚未连接桥接。请在 Codex 插件管理中确认 Co² 已安装并启用，再回 Co² 点「重试」。';
  page.receive(lanState({ attached: true, desktop: { transport: null, connected: false, canReconnect: true } }));
  page.receive({ type: 'error', operation: 'threads', message: 'desktop_bridge_connect_timeout' });
  for (const language of ['zh-CN', 'zh-TW', 'en']) {
    e.language.value = language; e.language.onchange();
    assert.equal(e.notice.textContent, messages[language][guidance]);
    assert.equal(e.threads.children[0].textContent, messages[language][guidance]);
  }
  e['reconnect-desktop'].onclick();
  page.receive({ type: 'error', operation: 'reconnect-desktop', code: 'desktop_bridge_connect_timeout', message: 'opaque error' });
  assert.equal(e.notice.textContent, messages.en[guidance]);
  assert.equal(e['reconnect-desktop'].disabled, false);
});

test('a state-only Desktop recovery refreshes the failed catalog once across manager windows', () => {
  const page = browser(), e = page.elements;
  const offline = lanState({ attached: true, desktop: { transport: 'desktop-app-tools', connected: false } });
  const online = { ...offline, desktop: { ...offline.desktop, connected: true } };
  page.receive(offline);
  page.receive({ type: 'error', operation: 'threads', message: 'desktop_bridge_connect_timeout' });
  const before = page.sent.filter(m => m.type === 'threads').length;
  page.receive(online);
  assert.equal(e.notice.textContent, 'Codex 已连接');
  assert.equal(page.sent.filter(m => m.type === 'threads').length, before + 1);
  page.receive(online); page.receive({ type: 'desktop-result', connected: true });
  assert.equal(page.sent.filter(m => m.type === 'threads').length, before + 1, 'state and action result share one refresh');
  page.receive({ type: 'threads', attached: true, threads: [{ id: 'synthetic-thread', name: 'Recovered session' }] });
  assert.ok(e.threads.children.every(node => node.getAttribute('role') !== 'alert'));
  assert.equal(e.notice.textContent, '会话列表已更新');
  page.receive(offline);
  assert.equal(page.sent.filter(m => m.type === 'threads').length, before + 1, 'disconnect only updates state');
  page.receive(online);
  assert.equal(page.sent.filter(m => m.type === 'threads').length, before + 2, 'a later real recovery gets one fresh catalog');
  assert.equal(page.sent.some(m => ['proposal', 'approve', 'share', 'reshare'].includes(m.type)), false);
});

test('an initial catalog request waiting for Desktop is reused by its connected state update', () => {
  const page = browser();
  page.receive(lanState({ attached: true, desktop: { transport: null, connected: false, canReconnect: true } }));
  const before = page.sent.filter(m => m.type === 'threads').length;
  page.receive(lanState({ attached: true, desktop: { transport: 'desktop-app-tools', connected: true } }));
  assert.equal(page.sent.filter(m => m.type === 'threads').length, before);
  page.receive({ type: 'threads', attached: true, threads: [] });
  assert.equal(page.elements.notice.textContent, '会话列表已更新');
});
function chooseLifetime(page, value) {
  for (const option of ['1h', '1d', '7d', 'permanent']) page.elements[`invite-lifetime-${option}`].checked = option === value;
  page.elements[`invite-lifetime-${value}`]?.onchange();
}

test('each intranet invitation lifetime requires confirmation and sends its exact value once', () => {
  for (const lifetime of ['1h', '1d', '7d', 'permanent']) {
    const page = lifetimePage(), e = page.elements;
    e.share.focus(); e.share.onclick();
    assert.equal(e['invite-lifetime-dialog'].open, true);
    assert.equal(e['invite-lifetime-dialog'].getAttribute('aria-labelledby'), 'invite-lifetime-title');
    assert.equal(e['invite-lifetime-dialog'].getAttribute('aria-describedby'), 'invite-lifetime-description');
    assert.equal(e['invite-lifetime'].getAttribute('aria-describedby'), 'invite-lifetime-hint');
    assert.equal(selectedLifetime(page), '1h');
    assert.equal(e['invite-lifetime-1h'].focused, true);
    assert.equal(e.share.disabled, true); assert.equal(e['scope-lan'].disabled, true);
    assert.equal(page.sent.some(m => m.type === 'share'), false);
    e.share.onclick();
    chooseLifetime(page, lifetime);
    assert.ok(e['invite-lifetime-hint'].textContent.includes(lifetime === 'permanent' ? '重启恢复取决于后台运行设置及原地址是否可用' : '访客也会断开'));
    e['invite-lifetime-confirm'].onclick(); e['invite-lifetime-confirm'].onclick(); e.share.onclick();
    assert.equal(e['invite-lifetime-dialog'].open, false);
    assert.deepEqual(page.sent.filter(m => m.type === 'share'), [{ type: 'share', threadId: 'synthetic-thread',
      ownerName: 'A', inviteLifetime: lifetime, intranetOnly: true, lanAddress: '192.168.40.20' }]);
  }
});

test('cancel and Escape generate no invitation, restore focus and reset the next choice to one hour', () => {
  const page = lifetimePage(), e = page.elements;
  e.share.focus(); e.share.onclick();
  chooseLifetime(page, 'permanent');
  e['invite-lifetime-cancel'].onclick();
  assert.equal(e['invite-lifetime-dialog'].open, false); assert.equal(e.share.disabled, false);
  assert.equal(e.share.focused, true); assert.equal(e['scope-lan'].disabled, false);
  e.share.onclick(); assert.equal(selectedLifetime(page), '1h');
  let prevented = false;
  e['invite-lifetime-dialog'].oncancel({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true); assert.equal(e['invite-lifetime-dialog'].open, false);
  assert.equal(page.sent.some(m => m.type === 'share'), false);
});

test('public invite progress follows tunnel and health stages, then releases the share button on timeout', () => {
  const page = browser(), e = page.elements, state = { type: 'state', rooms: [], network: network() };
  page.receive(state);
  page.receive({ type: 'threads', threads: [{ id: 'synthetic-thread', name: 'Synthetic session' }] });
  e['owner-name'].value = 'A'; e.share.onclick();
  page.receive({ ...state, networkBusy: true, connection: { state: 'connecting', stage: 'tunnel' } });
  assert.equal(e.share.textContent, '正在建立公网入口…');
  page.receive({ ...state, networkBusy: true, connection: { state: 'connecting', stage: 'health', timeoutMs: 30000 } });
  assert.equal(e.share.textContent, '正在检查公网连接…');
  assert.match(e.notice.textContent, /最多等待 30 秒/);
  assert.equal(e.share.disabled, true);
  e.language.value = 'en'; e.language.onchange();
  assert.match(e.notice.textContent, /30 seconds/);
  page.receive({ ...state, connection: { state: 'unavailable' } });
  page.receive({ type: 'error', operation: 'share', message: '公网入口检查超时，请检查网络或切换网络后重试。' });
  assert.match(e.notice.textContent, /timed out/);
  assert.equal(e.share.disabled, false);
  assert.equal(e['check-connection'].disabled, false);
  assert.equal(page.copies.length, 0);
  assert.equal(page.sent.filter(m => m.type === 'share').length, 1);
  e.language.value = 'zh-CN'; e.language.onchange();
  e.share.onclick();
  page.receive({ ...state, networkBusy: true, connection: { state: 'online', stage: 'recheck' } });
  assert.equal(e.share.textContent, '正在检查公网连接…');
  page.receive({ ...state, networkBusy: true, connection: { state: 'online' } });
  assert.equal(e.share.textContent, '正在生成邀请…');
});

test('public share and history restore bypass the lifetime picker and omit LAN address and lifetime', () => {
  const page = browser(), e = page.elements;
  page.receive({ type: 'state', rooms: [], network: network(),
    history: [{ threadId: 'past', intranetOnly: false, title: 'Synthetic history', lastSharedAt: 1 }] });
  page.receive({ type: 'threads', threads: [{ id: 'synthetic-thread', name: 'Synthetic session' }] });
  e['owner-name'].value = 'A'; e.share.onclick();
  assert.deepEqual(page.sent.at(-1), { type: 'share', threadId: 'synthetic-thread', ownerName: 'A', intranetOnly: false });
  assert.ok(!e['invite-lifetime-dialog'].open);
  page.receive({ type: 'share-result', threadId: 'synthetic-thread' });
  page.click('重新分享并复制邀请');
  assert.deepEqual(page.sent.at(-1), { type: 'reshare', threadId: 'past', intranetOnly: false });
  assert.ok(!e['invite-lifetime-dialog'].open);
});

test('context menu, history and offline restore share the intranet lifetime picker and copy only after native acknowledgement', () => {
  for (const entry of ['context', 'history', 'offline']) {
    const page = lifetimePage({ nativeCopy: 'manual' }), e = page.elements;
    const saved = { intranetOnly: true, threadId: 'synthetic-thread', title: 'Synthetic history', lastSharedAt: 1 };
    const old = { ...room(), threadId: saved.threadId, state: 'offline', intranetOnly: true, inviteLifetime: '1h', inviteExpiresAt: Date.now() + 3600000 };
    page.receive(lanState({ rooms: entry === 'offline' ? [old] : [], history: [saved] }));
    if (entry === 'context') {
      page.threadRows()[0].oncontextmenu({ preventDefault() {}, clientX: 100, clientY: 100 });
      e['menu-share-lan'].onclick();
    } else page.click('重新分享并复制邀请');
    assert.equal(e['invite-lifetime-dialog'].open, true, entry);
    assert.equal(page.sent.some(m => ['share', 'reshare'].includes(m.type)), false, entry);
    chooseLifetime(page, '7d'); e['invite-lifetime-confirm'].onclick();
    assert.equal(page.sent.at(-1).inviteLifetime, '7d');
    assert.equal(page.sent.at(-1).threadId, saved.threadId);
    assert.equal(page.sent.at(-1).type, entry === 'context' ? 'share' : 'reshare');
    if (entry === 'context') continue;
    const fresh = { ...old, roomId: 'new-room', state: 'online', inviteLifetime: '7d', inviteExpiresAt: Date.now() + 7 * 86400000,
      inviteUrl: 'http://192.168.40.20:47830/#room=22222222-2222-4222-8222-222222222222&invite=' + 'B'.repeat(43) };
    page.receive(lanState({ rooms: [fresh], history: [saved] }));
    assert.equal(page.copyRequests.length, 0);
    page.receive({ type: 'share-result', roomId: fresh.roomId, threadId: saved.threadId, restored: true });
    assert.equal(page.copyRequests[0].url, fresh.inviteUrl);
    assert.equal(e.notice.textContent, '正在复制邀请…');
    page.acknowledgeCopy(entry === 'history');
    assert.equal(e.notice.textContent, entry === 'history' ? '邀请链接已复制' : '请手动复制链接');
    if (entry === 'offline') assert.equal(page.nodes().find(n => n.tag === 'input' && n.className === 'link').selected, true);
  }
});

test('intranet validity displays the fixed deadline or permanent state independently of rolling leases', () => {
  for (const [lifetime, duration] of [['1h', 3600000], ['1d', 86400000], ['7d', 7 * 86400000], ['permanent', null]]) {
    const page = browser(), r = { ...room(), intranetOnly: true, inviteLifetime: lifetime,
      expiresAt: Date.UTC(2030, 0, 1, 1), inviteExpiresAt: duration === null ? null : Date.UTC(2030, 0, 1) + duration,
      renewalSupported: true };
    page.receive(lanState({ rooms: [r] }));
    const expected = duration === null ? '不设固定到期时间 · 包含本会话中已展示的文本记录'
      : `有效至 ${new Date(r.inviteExpiresAt).toLocaleString('zh-CN')} · 到期后自动结束共享`;
    assert.ok(page.nodes().some(n => n.textContent === expected), lifetime);
    assert.ok(!page.nodes().some(n => /自动续期/.test(n.textContent)));
    if (duration === null) assert.ok(page.nodes().some(n => String(n.textContent).includes('重启恢复取决于后台运行设置及原地址是否可用')));
    r.expiresAt += 3600000; page.receive(lanState({ rooms: [r] }));
    assert.ok(page.nodes().some(n => n.textContent === expected), 'lease renewal must not move the invitation deadline');
  }
});

test('a foreground-only invitation explains restart behavior before sharing and next to the invite', () => {
  const page = lifetimePage({ nativeLanguage: 'en' }), e = page.elements;
  const warning = messages.en['共享助手重启后，请重新分享并发送新邀请。'];
  const state = lanState();
  state.network.restartRecoverySupported = false;
  page.receive(state);
  e.share.onclick();
  assert.equal(e['invite-lifetime-label-permanent'].textContent, 'No fixed expiry');
  assert.ok(e['invite-lifetime-hint'].textContent.endsWith(warning));
  chooseLifetime(page, 'permanent');
  assert.equal(e['invite-permanent-tooltip'].textContent, warning);
  assert.ok(e['invite-lifetime-hint'].textContent.endsWith(warning));
  e['invite-lifetime-confirm'].onclick();
  assert.equal(page.sent.at(-1).inviteLifetime, 'permanent');
  page.receive({ ...state, rooms: [{ ...room(), intranetOnly: true, inviteLifetime: 'permanent', inviteExpiresAt: null }] });
  assert.ok(page.nodes().some(node => node.textContent === warning));
});

test('intranet lifetime dialog and fixed or permanent validity translate without losing the selected value', () => {
  for (const language of ['zh-CN', 'zh-TW', 'en']) {
    const page = lifetimePage(), e = page.elements;
    e.share.onclick(); chooseLifetime(page, 'permanent');
    e.language.value = language; e.language.onchange();
    assert.equal(e['invite-lifetime-dialog'].open, true);
    assert.equal(selectedLifetime(page), 'permanent');
    assert.equal(e['invite-lifetime-title'].textContent, messages[language]['生成内网邀请']);
    assert.equal(e['invite-lifetime-description'].textContent, 'Synthetic session');
    assert.deepEqual(['1h', '1d', '7d', 'permanent'].map(value => e[`invite-lifetime-label-${value}`].textContent), ['1 小时', '1 天', '7 天', '永久'].map(key => messages[language][key]));
    assert.equal(e['invite-lifetime-permanent'].getAttribute('type'), 'radio');
    assert.equal(e['invite-lifetime-permanent'].getAttribute('aria-describedby'), 'invite-permanent-tooltip');
    assert.equal(e['invite-permanent-tooltip'].getAttribute('role'), 'tooltip');
    assert.equal(e['invite-permanent-tooltip'].textContent, messages[language]['永久邀请没有固定截止时间。访客身份有独立的有效期。停止共享会撤销邀请。']);
    assert.equal(e['invite-lifetime-hint'].textContent, messages[language]['不设固定到期时间；停止共享会撤销邀请。重启恢复取决于后台运行设置及原地址是否可用。']);
    e['invite-lifetime-cancel'].onclick();
    const r = { ...room(), intranetOnly: true, inviteExpiresAt: Date.UTC(2030, 0, 2), inviteLifetime: '1d' };
    page.receive(lanState({ rooms: [r] }));
    assert.ok(page.nodes().some(n => n.textContent === messages[language]['有效至 {time} · 到期后自动结束共享'].replace('{time}', new Date(r.inviteExpiresAt).toLocaleString(language))));
    r.inviteExpiresAt = null; r.inviteLifetime = 'permanent'; page.receive(lanState({ rooms: [r] }));
    assert.ok(page.nodes().some(n => n.textContent === messages[language]['不设固定到期时间 · 包含本会话中已展示的文本记录']));
  }
});

test('a network change, another window sharing the same LAN scope or disconnect cancels pending intranet generation', () => {
  for (const change of ['public', 'address', 'shared', 'disconnect']) {
    const page = lifetimePage(), e = page.elements;
    e.share.onclick(); chooseLifetime(page, 'permanent');
    if (change === 'public') page.receive({ type: 'state', rooms: [], network: network() });
    if (change === 'address') page.receive(lanState({ network: network({ intranetOnly: true, lanAddress: '10.5.0.20' }) }));
    if (change === 'shared') page.receive(lanState({ rooms: [{ ...room(), intranetOnly: true, threadId: 'synthetic-thread' }] }));
    if (change === 'disconnect') page.socket.close();
    assert.equal(e['invite-lifetime-dialog'].open, false, change);
    e['invite-lifetime-confirm'].onclick();
    assert.equal(page.sent.some(m => ['share', 'reshare'].includes(m.type)), false, change);
    if (change === 'public' || change === 'address') assert.ok(e.notice.textContent.includes('访问范围已变更'));
    if (change === 'shared') assert.ok(e.notice.textContent.includes('此会话已在共享'));
  }
});

test('network work, connecting and invalid choices cannot confirm a pending intranet invitation', () => {
  const page = lifetimePage(), e = page.elements;
  e.share.onclick();
  page.receive(lanState({ networkBusy: true }));
  assert.equal(e['invite-lifetime-confirm'].disabled, true); e['invite-lifetime-confirm'].onclick();
  page.receive(lanState({ connection: { state: 'connecting' } }));
  assert.equal(e['invite-lifetime-confirm'].disabled, true); e['invite-lifetime-confirm'].onclick();
  page.receive(lanState()); assert.equal(e['invite-lifetime-confirm'].disabled, false);
  chooseLifetime(page, 'invalid'); e['invite-lifetime-confirm'].onclick();
  assert.equal(page.sent.some(m => m.type === 'share'), false);
  chooseLifetime(page, '1d'); e['invite-lifetime-confirm'].onclick();
  assert.equal(page.sent.at(-1).inviteLifetime, '1d');
});

test('native LAN invitation copy waits for a matching successful clipboard acknowledgement', () => {
  const page = browser({ nativeCopy: 'manual' }), r = room();
  r.inviteUrl = 'http://192.168.40.20:47830/#room=11111111-1111-4111-8111-111111111111&invite=' + 'A'.repeat(43);
  page.receive({ type: 'state', rooms: [r] });
  page.click('复制邀请');
  assert.equal(page.elements.notice.textContent, '正在复制邀请…');
  assert.match(page.copyRequests[0].requestId, /^copy-\d+$/);
  assert.equal(page.copyRequests[0].url, r.inviteUrl);
  assert.equal(page.copyTimeouts.size, 1);
  page.acknowledgeCopy(true);
  assert.equal(page.elements.notice.textContent, '邀请链接已复制');
  assert.equal(page.copyTimeouts.size, 0);
});

test('LAN invites are offered only for an online room on the current reachable guest network', () => {
  const page = browser({ nativeCopy: 'manual' });
  const shared = { ...room(), intranetOnly: true, inviteUrl: 'http://192.168.40.20:47830/#room=synthetic' };
  page.receive(lanState({ rooms: [shared] }));
  const previousButton = page.nodes().find(node => node.textContent === '复制邀请');
  previousButton.onclick();
  for (const unavailable of [
    { connection: { state: 'unavailable' } },
    { network: network({ intranetOnly: true, lanAddress: '192.168.40.20', interfaces: [] }) },
    { rooms: [{ ...shared, inviteUrl: 'http://192.168.215.0:47830/#room=synthetic' }] },
    { rooms: [{ ...shared, state: 'offline' }] },
  ]) {
    page.receive(lanState({ rooms: [shared], ...unavailable }));
    assert.ok(!page.nodes().some(node => node.className === 'link' || node.textContent === '复制邀请'));
    assert.ok(page.nodes().some(node => node.textContent === '选择内网地址'));
    page.receive({ type: 'share-result', roomId: shared.roomId, restored: true });
    previousButton.onclick();
  }
  assert.equal(page.copyRequests.length, 1);
  page.acknowledgeCopy(true);
  assert.notEqual(page.elements.notice.textContent, '邀请链接已复制');
  page.receive(lanState({ rooms: [shared] }));
  page.click('复制邀请');
  assert.equal(page.copyRequests.length, 2);
});

test('LAN invitations copy one numeric entry with automatic hostname detection', () => {
  const page = browser(), guestOrigin = 'http://192.168.40.20:47830', fragment = '/#room=synthetic';
  const shared = { ...room(), intranetOnly: true, inviteUrl: guestOrigin + fragment };
  const networkState = network({ intranetOnly: true, lanAddress: '192.168.40.20', guestOrigin, hostnameAvailable: true });
  page.receive(lanState({ rooms: [shared], network: networkState }));
  page.receive({ type: 'share-result', roomId: shared.roomId, restored: true });
  assert.ok(page.nodes().some(n => n.textContent.includes('否则继续使用 IP')));
  assert.ok(!page.nodes().some(n => n.textContent === '复制 IP 邀请'));
  page.click('复制邀请');
  assert.deepEqual(page.copies, [shared.inviteUrl, shared.inviteUrl]);
  page.receive(lanState({ rooms: [shared], network: { ...networkState, hostnameAvailable: false } }));
  assert.ok(page.nodes().some(n => n.textContent.includes('当前使用 IP 邀请')));
  for (const origin of [null, 'http://other.local:47830', 'http://192.168.40.20:47831', 'http://192.168.40.21:47830']) {
    page.receive(lanState({ rooms: [shared], network: { ...networkState, guestOrigin: origin } }));
    assert.ok(!page.nodes().some(node => node.textContent === '复制邀请'));
  }
});

test('native copy rejection selects the currently rendered invitation for manual copying', () => {
  const page = browser({ nativeCopy: 'manual' }), r = room();
  page.receive({ type: 'state', rooms: [r] }); page.click('复制邀请');
  const previous = page.nodes().find(node => node.tag === 'input' && node.className === 'link');
  page.receive({ type: 'state', rooms: [r] });
  const current = page.nodes().find(node => node.tag === 'input' && node.className === 'link');
  assert.notEqual(current, previous);
  page.acknowledgeCopy(false);
  assert.equal(current.focused, true); assert.equal(current.selected, true);
  assert.equal(previous.selected, undefined);
  assert.equal(page.elements.notice.textContent, '请手动复制链接');
  assert.equal(page.copyTimeouts.size, 0);
});

test('a throwing native bridge falls back immediately instead of reporting a successful copy', () => {
  const page = browser({ nativeCopy: 'throw' }); page.receive({ type: 'state', rooms: [room()] }); page.click('复制邀请');
  assert.equal(page.copyRequests.length, 1); assert.equal(page.copies.length, 0);
  assert.equal(page.elements.notice.textContent, '请手动复制链接');
  assert.equal(page.nodes().find(node => node.tag === 'input' && node.className === 'link').selected, true);
  assert.equal(page.copyTimeouts.size, 0);
});

test('superseded and timed-out native copy acknowledgements cannot overwrite the latest result', () => {
  const page = browser({ nativeCopy: 'manual' }); page.receive({ type: 'state', rooms: [room()] });
  page.click('复制邀请'); const oldRequest = page.copyRequests[0];
  page.click('复制邀请'); const currentRequest = page.copyRequests[1];
  assert.notEqual(oldRequest.requestId, currentRequest.requestId);
  assert.equal(page.copyTimeouts.size, 1);
  page.acknowledgeCopy(true, oldRequest);
  assert.equal(page.elements.notice.textContent, '正在复制邀请…');
  page.expireCopies();
  assert.equal(page.elements.notice.textContent, '请手动复制链接');
  assert.equal(page.nodes().find(node => node.tag === 'input' && node.className === 'link').selected, true);
  page.acknowledgeCopy(true, currentRequest);
  assert.equal(page.elements.notice.textContent, '请手动复制链接');
  assert.equal(page.copyTimeouts.size, 0);
});

test('ordinary browser copying still reports actual clipboard success and preserves manual fallback', async () => {
  const written = [], clipboard = { writeText: async value => { written.push(value); } };
  const page = browser({ nativeCopy: false, browserClipboard: clipboard }), r = room();
  page.receive({ type: 'state', rooms: [r] }); page.click('复制邀请');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(written, [r.inviteUrl]);
  assert.equal(page.elements.notice.textContent, '邀请链接已复制');
  clipboard.writeText = async () => { throw new Error('Synthetic clipboard denial'); };
  page.click('复制邀请'); await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.elements.notice.textContent, '请手动复制链接');
  assert.equal(page.nodes().find(node => node.tag === 'input' && node.className === 'link').selected, true);
  const unsupported = browser({ nativeCopy: false }); unsupported.receive({ type: 'state', rooms: [room()] }); unsupported.click('复制邀请');
  assert.equal(unsupported.elements.notice.textContent, '请手动复制链接');
});

test('the segmented control only changes this invitation and never mutates running rooms or network settings', () => {
  const page = browser(), e = page.elements;
  const state = { type: 'state', rooms: [{ ...room(), threadId: 'live' }], network: network(),
    connections: { public: { state: 'online' }, lan: { state: 'not-started' } } };
  page.receive(state); page.receive({ type: 'threads', threads: [{ id: 'selected', name: 'Synthetic' }] });
  e['owner-name'].value = 'A';
  assert.equal(e['intranet-only'], undefined);
  assert.equal(e['share-scope'].hidden, false);
  assert.equal(e['scope-public'].checked, true);
  assert.equal(e.share.textContent, '生成公网邀请 ↗');
  const before = page.sent.length;
  e['scope-lan'].checked = true; e['scope-lan'].onchange();
  assert.equal(e.share.textContent, '生成内网邀请 ↗');
  assert.equal(e['scope-public'].checked, false);
  assert.equal(page.sent.length, before);
  page.click('复制邀请'); assert.deepEqual(page.copies, [state.rooms[0].inviteUrl]);
  e.share.onclick();
  assert.equal(e['invite-address'].value, '192.168.40.20');
  e['invite-lifetime-confirm'].onclick();
  assert.deepEqual(page.sent.slice(before), [{ type: 'share', intranetOnly: true, threadId: 'selected',
    ownerName: 'A', lanAddress: '192.168.40.20', inviteLifetime: '1h' }]);
});

test('first LAN invitation requires choosing between interfaces and keeps the draft across public events', () => {
  const page = browser(), e = page.elements;
  const interfaces = [{ name: 'en0', address: '192.168.40.20' }, { name: 'utun0', address: '10.1.2.3' }];
  const state = { type: 'state', rooms: [], network: network({ interfaces }) };
  page.receive(state); page.receive({ type: 'threads', threads: [{ id: 'selected', name: 'Synthetic' }] });
  e['owner-name'].value = 'A';
  page.threadRows()[0].oncontextmenu({ preventDefault() {} });
  assert.equal(e['menu-share'].hidden, false); assert.equal(e['menu-share-lan'].hidden, false);
  e['menu-share-lan'].onclick();
  assert.equal(e['invite-address-row'].hidden, false); assert.equal(e['invite-address'].value, '');
  assert.equal(e['invite-lifetime-confirm'].disabled, true);
  e['invite-lifetime-confirm'].onclick();
  assert.ok(!page.sent.some(m => m.type === 'share'));
  e['invite-address'].value = '10.1.2.3'; e['invite-address'].onchange();
  chooseLifetime(page, '7d');
  page.receive({ ...state, networkBusy: true, networkBusyByScope: { public: true, lan: false },
    connections: { public: { state: 'connecting' }, lan: { state: 'not-started' } } });
  assert.equal(e['invite-lifetime-dialog'].open, true);
  assert.equal(e['invite-lifetime-confirm'].disabled, false); e['invite-lifetime-confirm'].onclick();
  assert.deepEqual(page.sent.at(-1), { type: 'share', intranetOnly: true, threadId: 'selected',
    ownerName: 'A', lanAddress: '10.1.2.3', inviteLifetime: '7d' });
});

test('multiple intranet addresses require an explicit choice and failed saves retain the draft for correction', () => {
  const page = browser(), e = page.elements;
  const interfaces = [{ name: 'synthetic-en0', address: '192.168.40.20' }, { name: 'synthetic-en1', address: '10.5.0.20' }];
  page.receive({ type: 'state', rooms: [], network: network({ interfaces }) });
  assert.equal(e['lan-address'].value, '');
  e['save-network'].onclick();
  assert.equal(page.sent.filter(m => m.type === 'set-network-mode').length, 0);
  assert.ok(e['network-status'].textContent.includes('请选择'));
  e['lan-address'].value = '10.5.0.20'; e['lan-address'].onchange(); e['save-network'].onclick();
  assert.equal(page.sent.at(-1).lanAddress, '10.5.0.20');
  page.receive({ type: 'error', operation: 'set-network-mode', message: 'Synthetic write failure' });
  assert.equal(e['scope-public'].checked, true); assert.equal(e['lan-address'].value, '10.5.0.20');
  assert.equal(e['save-network'].disabled, false); assert.ok(e['network-status'].textContent.includes('未能保存'));
  page.receive({ type: 'state', rooms: [], network: network() });
  assert.equal(e['lan-address'].value, '');
  assert.deepEqual(e['lan-address'].children.map(option => option.value), ['', '192.168.40.20']);
  assert.equal(e['save-network'].disabled, true);
  e['save-network'].onclick();
  assert.equal(page.sent.filter(m => m.type === 'set-network-mode').length, 1);
});

test('a saved unavailable LAN address stays out of the picker until the host explicitly selects a replacement', () => {
  const page = browser(), e = page.elements, picker = e['lan-address'], save = e['save-network'];
  const oldAddress = '192.168.215.0', wifi = { name: 'en0', address: '192.168.61.198' };
  for (const interfaces of [[], [wifi]]) {
    page.receive(lanState({ network: network({ intranetOnly: true, lanAddress: oldAddress, interfaces }) }));
    assert.deepEqual(picker.children.map(option => option.value), ['', ...interfaces.map(item => item.address)]);
    assert.equal(picker.value, '');
    assert.equal(e['scope-lan'].checked, true);
    assert.equal(save.disabled, true);
    save.onclick();
  }
  picker.value = wifi.address; picker.onchange();
  assert.equal(save.disabled, false);
  assert.equal(save.textContent, '在新地址继续共享');
  assert.equal(page.sent.some(m => m.type === 'set-network-mode'), false);
  save.onclick();
  assert.deepEqual(page.sent.at(-1), { type: 'set-network-mode', intranetOnly: true, lanAddress: wifi.address });
});

test('address repair locks only LAN operations and retains an independent public selection', () => {
  const page = lifetimePage(), e = page.elements;
  const wifi = { name: 'en0', address: '192.168.61.198' };
  const state = lanState({ network: network({ intranetOnly: true, lanAddress: '192.168.40.20', interfaces: [wifi] }),
    rooms: [{ ...room(), threadId: 'other' }] });
  page.receive(state);
  e['scope-public'].checked = true; e['scope-public'].onchange();
  e['lan-address'].value = wifi.address; e['lan-address'].onchange();
  assert.equal(e['save-network'].disabled, false);
  e['save-network'].onclick();
  assert.equal(e['save-network'].disabled, true); assert.equal(e['menu-share-lan'].disabled, true);
  assert.equal(e['scope-public'].checked, true); assert.equal(e.share.disabled, false);
  e.share.onclick();
  assert.deepEqual(page.sent.at(-1), { type: 'share', threadId: 'synthetic-thread', ownerName: 'A', intranetOnly: false });
});

test('startup-managed access and disconnected managers cannot switch networks even through direct handlers', () => {
  const page = browser(), e = page.elements;
  page.receive({ type: 'state', rooms: [], network: network({ configurable: false }) });
  assert.equal(e['share-scope'].hidden, true); assert.ok(e['network-current'].textContent.includes('启动参数'));
  e['scope-lan'].checked = true; e['scope-lan'].onchange(); e['save-network'].onclick();
  assert.equal(e['scope-lan'].checked, false); assert.equal(e['menu-share-lan'].hidden, true);
  assert.equal(page.sent.filter(m => m.type === 'set-network-mode').length, 0);
  page.receive({ type: 'state', rooms: [], network: network() });
  page.socket.close();
  assert.equal(e['scope-lan'].disabled, true); assert.equal(e['lan-address'].disabled, true); assert.equal(e['save-network'].disabled, true);
  e.language.value = 'en'; e.language.onchange();
  assert.equal(e['scope-lan'].disabled, true); assert.equal(e['save-network'].disabled, true);
});

test('intranet repair uses intranet labels, preserves its address during language changes and confirms invitation replacement', () => {
  const page = browser(), e = page.elements;
  const state = { type: 'state', rooms: [], network: network({ intranetOnly: true, lanAddress: '192.168.40.20' }), connection: { state: 'unavailable' } };
  page.receive(state);
  assert.ok(e['lan-status'].textContent.includes('内网入口')); assert.ok(!e['lan-status'].textContent.includes('公网'));
  assert.equal(e['rebuild-lan'].textContent, '更新内网入口…');
  e['check-lan'].onclick(); assert.equal(e.notice.textContent, '正在检查内网连接…');
  page.receive({ ...state, connection: { state: 'local' } }); page.receive({ type: 'connection-result' });
  assert.equal(e.notice.textContent, '本机内网入口可用。请用同网设备打开邀请，确认访客可以访问。');
  e.language.value = 'en'; e.language.onchange();
  assert.match(e['network-current'].textContent, /Changing the LAN address/);
  assert.equal(e.notice.textContent, 'The intranet entry point responds on this computer. Open the invitation from another device on the same network to verify guest access.');
  assert.equal(e['lan-address'].value, '192.168.40.20');
  assert.equal(e['rebuild-lan'].textContent, 'Update intranet entry point…');
  page.receive(state); const before = page.sent.filter(m => m.type === 'rebuild-relay').length;
  e['rebuild-lan'].onclick(); assert.equal(page.sent.filter(m => m.type === 'rebuild-relay').length, before);
  assert.equal(e['rebuild-lan'].textContent, 'Update and revoke LAN invitations');
  e['rebuild-lan'].onclick(); assert.equal(page.sent.filter(m => m.type === 'rebuild-relay').length, before + 1);
});

test('updating an entry after Wi-Fi changes opens the current LAN choices without rebuilding the stale address', () => {
  const oldAddress = '192.168.40.20';
  const wifi = { name: 'en0', address: '192.168.61.198' }, vpn = { name: 'utun0', address: '10.5.0.20' };
  for (const interfaces of [[], [wifi], [wifi, vpn]]) {
    const page = browser(), e = page.elements, picker = e['lan-address'];
    page.receive(lanState({ connection: { state: 'unavailable' } }));
    e['rebuild-lan'].onclick(); // Even a previously armed rebuild must recheck the current addresses.
    page.receive(lanState({ connection: { state: 'unavailable' },
      network: network({ intranetOnly: true, lanAddress: oldAddress, interfaces }) }));
    assert.equal(e['lan-connection'].hidden, false);
    let opened = 0;
    picker.showPicker = () => {
      assert.equal(e['panel-settings'].hidden, false);
      assert.equal(picker.disabled, false); assert.equal(picker.focused, true);
      opened++;
    };
    const before = page.sent.length;
    e['rebuild-lan'].onclick();
    assert.equal(opened, 1);
    assert.equal(e['lan-address-row'].scrolledIntoView, true);
    assert.equal(e['lan-address-row'].hidden, false);
    assert.deepEqual(picker.children.map(option => option.value), ['', ...interfaces.map(item => item.address)]);
    assert.equal(picker.value, '', 'a replacement must still be chosen explicitly');
    assert.equal(e['save-network'].disabled, true);
    assert.equal(e['rebuild-lan'].textContent, '更新内网入口…');
    assert.equal(page.sent.length, before, 'navigation neither replaces invitations nor saves a new address');
  }
});

test('WebViews without a working native picker expand LAN choices and save only the explicitly chosen replacement', () => {
  for (const throws of [false, true]) {
    const page = browser(), e = page.elements, picker = e['lan-address'];
    const wifi = { name: 'en0', address: '192.168.61.198' };
    page.receive(lanState({ connection: { state: 'unavailable' },
      network: network({ intranetOnly: true, lanAddress: '192.168.40.20', interfaces: [wifi] }) }));
    if (throws) picker.showPicker = () => { throw new Error('Synthetic unsupported picker'); };
    const before = page.sent.length;
    e['rebuild-lan'].onclick();
    assert.equal(picker.getAttribute('size'), '2');
    picker.onkeydown({ key: 'Escape' }); assert.equal(picker.getAttribute('size'), undefined);
    e['rebuild-lan'].onclick(); picker.onblur(); assert.equal(picker.getAttribute('size'), undefined);
    e['rebuild-lan'].onclick();
    assert.equal(page.sent.length, before);
    picker.value = wifi.address; picker.onchange();
    assert.equal(picker.getAttribute('size'), undefined);
    assert.equal(e['save-network'].disabled, false);
    assert.equal(e['save-network'].textContent, '在新地址继续共享');
    assert.equal(page.sent.length, before);
    e['save-network'].onclick();
    assert.deepEqual(page.sent.at(-1), { type: 'set-network-mode', intranetOnly: true, lanAddress: wifi.address });
  }
});

test('mixed rooms retain their badges, copy controls and independent repair actions when the default changes', () => {
  const page = browser(), e = page.elements, guestOrigin = 'http://192.168.40.20:4500';
  const lan = { ...room(), intranetOnly: true, roomId: 'private', threadId: 'b', inviteUrl: guestOrigin + '/#room=private' };
  const state = { type: 'state', rooms: [{ ...room(), threadId: 'a' }, lan],
    network: network({ guestOrigin, lanAddress: '192.168.40.20' }),
    connections: { public: { state: 'unavailable' }, lan: { state: 'local' } } };
  page.receive(state);
  assert.equal(e['public-connection'].hidden, false); assert.equal(e['lan-connection'].hidden, true);
  for (const label of ['公网', '内网']) assert.ok(page.nodes().some(n => n.className === 'badge' && n.textContent === label));
  const copies = page.nodes().filter(n => n.textContent === '复制邀请');
  assert.equal(copies.length, 2);
  copies[1].onclick(); assert.deepEqual(page.copies, [lan.inviteUrl]);
  page.receive({ ...state, network: { ...state.network, intranetOnly: true } });
  e['rebuild-relay'].onclick(); e['rebuild-relay'].onclick();
  assert.deepEqual(page.sent.at(-1), { type: 'rebuild-relay', intranetOnly: false });
  assert.equal(page.nodes().filter(n => n.textContent === '复制邀请').length, 2);
  page.receive({ type: 'connection-result', intranetOnly: false, rebuilt: true });
  page.receive({ ...state, connections: { public: { state: 'online' }, lan: { state: 'unavailable' } } });
  assert.equal(e['public-connection'].hidden, true); assert.equal(e['lan-connection'].hidden, false);
  e['check-lan'].onclick(); assert.deepEqual(page.sent.at(-1), { type: 'check-connection', intranetOnly: true });
});

test('history uses its saved network regardless of the last choice and legacy history requires a scope', () => {
  const page = browser(), e = page.elements, saved = { threadId: 'past', title: 'old', lastSharedAt: 1 };
  page.receive(lanState({ history: [{ ...saved, intranetOnly: false }] }));
  page.click('重新分享并复制邀请');
  assert.deepEqual(page.sent.at(-1), { type: 'reshare', threadId: 'past', intranetOnly: false });
  page.receive({ type: 'share-result', threadId: 'past' });
  const state = { type: 'state', rooms: [], network: network({ lanAddress: '192.168.40.20' }) };
  page.receive({ ...state, history: [{ ...saved, intranetOnly: true }] });
  page.click('重新分享并复制邀请'); assert.equal(e['invite-lifetime-dialog'].open, true);
  e['invite-lifetime-cancel'].onclick();
  page.receive({ ...state, history: [saved] });
  assert.ok(!page.nodes().some(n => n.textContent === '重新分享并复制邀请'));
  page.click('生成内网邀请'); e['invite-lifetime-confirm'].onclick();
  assert.deepEqual(page.sent.at(-1), { type: 'reshare', threadId: 'past', intranetOnly: true,
    lanAddress: '192.168.40.20', inviteLifetime: '1h' });
});

test('sharing limit settings validate drafts, save unlimited and link capacity errors directly to the setting', () => {
  const page = browser(), e = page.elements;
  page.receive({ type: 'state', settings: { shareLimit: 10 }, rooms: [] });
  assert.equal(e['share-limit'].value, '10');
  for (const invalid of ['', '0', '-1', '1.5', '9007199254740992']) {
    e['share-limit'].value = invalid; e['share-limit'].oninput(); e['save-share-limit'].onclick();
    assert.equal(page.sent.some(m => m.type === 'set-share-limit'), false);
    assert.ok(e['share-limit-status'].textContent.includes('整数'));
  }
  e['share-limit'].value = '25'; e['share-limit'].oninput();
  page.receive({ type: 'state', settings: { shareLimit: 10 }, rooms: [] });
  assert.equal(e['share-limit'].value, '25');
  e['save-share-limit'].onclick(); assert.deepEqual(page.sent.at(-1), { type: 'set-share-limit', shareLimit: 25 });
  assert.equal(e['save-share-limit'].disabled, true);
  page.receive({ type: 'settings-result', settings: { shareLimit: 25 } });
  assert.equal(e['save-share-limit'].disabled, false);
  page.receive({ type: 'error', operation: 'share', code: 'SHARE_LIMIT_REACHED', message: '已达到同时共享上限（{limit} 条）', values: { limit: 25 } });
  assert.equal(e['share-limit-alert'].hidden, false);
  assert.equal(e['share-limit-message'].textContent, '已达到同时共享上限（25 条）');
  e['edit-share-limit'].onclick();
  assert.equal(e['panel-settings'].hidden, false);
  assert.equal(e['share-limit-setting'].scrolledIntoView, true);
  assert.equal(e['share-limit'].focused, true);
  e['share-limit-mode'].value = 'unlimited'; e['share-limit-mode'].onchange(); e['save-share-limit'].onclick();
  assert.deepEqual(page.sent.at(-1), { type: 'set-share-limit', shareLimit: null });
  page.receive({ type: 'error', operation: 'set-share-limit', message: 'Synthetic failure' });
  assert.equal(e['save-share-limit'].disabled, false);
  assert.ok(e['share-limit-status'].textContent.includes('未能保存'));
  e['save-share-limit'].onclick(); page.receive({ type: 'settings-result', settings: { shareLimit: null } });
  assert.equal(e['share-limit'].hidden, true); assert.equal(e['share-limit-alert'].hidden, true);
  page.receive({ type: 'state', settings: { shareLimit: 3 }, rooms: [] });
  assert.equal(e['share-limit'].value, '3'); assert.equal(e['share-limit'].hidden, false);
  page.socket.close(); assert.equal(e['save-share-limit'].disabled, true);
});

test('owner rendering never admits or approves; each local button sends only its scoped decision', () => {
  const page = browser(); page.receive({ type: 'state', rooms: [room()] });
  assert.deepEqual(page.sent.map(m => m.type), ['auth', 'threads']);
  assert.ok(page.nodes().some(n => n.tag === 'pre' && n.textContent === '<script>synthetic proposal</script>'));
  page.click('允许加入'); page.click('确认并交给 Agent'); page.click('不采纳'); page.click('拒绝');
  assert.deepEqual(page.sent.slice(2), [
    { type: 'admit', roomId: 'room-1', guestId: 'guest-1' },
    { type: 'approve', roomId: 'room-1', proposalId: 'proposal-1' },
    { type: 'reject', roomId: 'room-1', proposalId: 'proposal-1' },
    { type: 'deny', roomId: 'room-1', guestId: 'guest-1' },
  ]);
});

test('uncertain results offer no resubmit and stopped shares expose no invitation', () => {
  const page = browser(), r = room(); r.state = 'offline'; r.guests[0].status = 'admitted'; r.proposals[0].status = 'unknown'; r.proposals[0].text = ''; r.approvalPending = true;
  page.receive({ type: 'state', rooms: [r] });
  assert.ok(!page.nodes().some(e => e.tag === 'button' && /Agent|重试/.test(e.textContent)));
  assert.ok(page.nodes().some(e => String(e.textContent).includes('不会自动重试')));
  page.click('移除访客'); page.click('复制邀请'); page.click('停止共享');
  assert.deepEqual(page.copies, [r.inviteUrl]);
  assert.deepEqual(page.sent.slice(2), [{ type: 'remove-guest', roomId: r.roomId, guestId: 'guest-1' }, { type: 'revoke', roomId: r.roomId }]);
  r.state = 'revoked'; r.guests = []; r.proposals = []; page.receive({ type: 'state', rooms: [r] });
  assert.ok(!page.nodes().some(e => e.tag === 'input' || e.tag === 'button'));
});

test('empty threads disable sharing, names are validated, and disconnect disables all decisions', () => {
  const page = browser(); page.receive({ type: 'threads', threads: [] });
  assert.equal(page.elements.share.disabled, true);
  assert.ok(page.elements.threads.children[0].textContent.includes('暂无'));
  page.receive({ type: 'threads', threads: [{ id: 'thread-1', name: '合成会话' }] });
  assert.equal(page.elements.share.disabled, false);
  page.elements['owner-name'].value = 'A\nB'; page.elements.share.onclick();
  assert.equal(page.sent.length, 2);
  page.elements['owner-name'].value = ' 小林 '; page.elements.share.onclick();
  assert.deepEqual(page.sent.at(-1), { type: 'share', threadId: 'thread-1', ownerName: '小林' });
  page.receive({ type: 'state', rooms: [room()] }); page.socket.close();
  assert.ok(page.nodes().filter(e => e.tag === 'button').every(e => e.disabled));
  assert.equal(page.elements.share.disabled, true);
});

test('daily catalog context menu shares its selected thread directly without ID copying or a separate connection', () => {
  const page = browser(); page.receive({ type: 'state', attached: true, rooms: [] });
  page.receive({ type: 'threads', attached: true, total: 101, nextCursor: 100, threads: [{ id: 'first', name: '<script>标题</script>' }, { id: 'selected-id', name: '日常会话', cwd: '/synthetic/project' }] });
  assert.equal(page.sent.filter(m => m.type === 'approve' || m.type === 'share').length, 0);
  assert.equal(page.elements['thread-count'].textContent, 101);
  page.elements['load-more'].onclick(); expectThreadRequest(page.sent.at(-1), { search: '', cursor: 100 });
  page.threadRows()[1].oncontextmenu({ preventDefault() {}, clientX: 100, clientY: 200 });
  assert.equal(page.elements['thread-menu'].hidden, false);
  page.elements['owner-name'].value = 'A'; page.elements['menu-share'].onclick();
  assert.equal(page.elements['thread-menu'].hidden, true);
  assert.deepEqual(page.sent.at(-1), { type: 'share', threadId: 'selected-id', ownerName: 'A' });
  page.elements.share.onclick(); assert.equal(page.sent.filter(m => m.type === 'share').length, 1);
  page.receive({ type: 'share-result', threadId: 'selected-id' }); assert.equal(page.elements.share.disabled, false);
  page.receive({ type: 'threads', attached: true, cursor: 100, threads: [{ id: 'last', name: '下一页' }], nextCursor: null });
  assert.equal(page.threadRows().length, 3); assert.equal(page.elements['load-more'].hidden, true);
  page.receive({ type: 'threads', search: 'stale', threads: [] }); assert.equal(page.threadRows().length, 3);
  assert.ok(!html.includes('attach-thread'));
});


test('visitor cards show device hints and prefer resolved LAN names only for automatic visitors', () => {
  const page = browser(), r = room(), guest = r.guests[0];
  const render = () => page.receive({ type: 'state', rooms: [r] });
  const has = value => page.nodes().some(n => n.textContent === value);
  guest.name = 'Taylor';
  guest.device = { platform: 'macOS', browser: 'Chrome', address: '192.168.40.23', hostname: 'taylor-macbook' };
  render();
  assert.ok(has('Taylor') && has('taylor-macbook · macOS · Chrome · 192.168.40.23'));
  Object.assign(guest, { name: 'Mac · Chrome', status: 'admitted', automatic: true });
  render();
  assert.ok(has('taylor-macbook') && has('macOS · Chrome · 192.168.40.23') && has('免审批加入'));
  delete guest.device.hostname;
  render();
  assert.ok(has('Mac · Chrome') && has('192.168.40.23') && !has('taylor-macbook'));
  delete guest.device.address;
  render();
  assert.ok(has('Mac · Chrome') && !has('192.168.40.23'));
});

test('visitor admission has an independent switch and a visible link warning', () => {
  const page = browser(), toggle = page.elements['auto-admit-visitors'];
  const r = room();
  const state = { type: 'state', rooms: [r], settings: { autoAdmitVisitors: false, messageApproval: { visitor: false, agent: true } } };
  page.receive(state);
  assert.equal(toggle.checked, false);
  toggle.checked = true; toggle.onchange();
  assert.deepEqual(page.sent.at(-1), { type: 'set-auto-admit-visitors', enabled: true });
  page.receive(state);
  assert.equal(toggle.disabled, true);
  assert.equal(toggle.checked, true);
  page.receive({ type: 'error', operation: 'set-auto-admit-visitors', message: 'disk failure' });
  assert.equal(toggle.checked, false);
  assert.equal(toggle.disabled, false);
  toggle.checked = true; toggle.onchange();
  r.guests[0].automatic = true; r.guests[0].status = 'admitted';
  page.receive({ ...state, settings: { ...state.settings, autoAdmitVisitors: true } });
  page.receive({ type: 'visitor-admission-result', enabled: true });
  assert.equal(toggle.disabled, false);
  assert.ok(page.nodes().some(n => n.textContent === '免审批加入'));
  assert.ok(page.nodes().some(n => n.textContent.includes('仅将邀请发给信任的人')));
  assert.equal(page.elements['require-approval'].checked, false);
  assert.equal(page.elements['require-agent-approval'].checked, true);
});

test('Agent admission requires support, rolls back on errors and warns about direct access', () => {
  const page = browser(), toggle = page.elements['auto-admit-agents'], visitor = page.elements['auto-admit-visitors'];
  const state = { type: 'state', rooms: [room()], settings: { autoAdmitVisitors: false, messageApproval: { visitor: false, agent: true } } };
  page.receive(state);
  assert.equal(toggle.disabled, true);
  state.settings.autoAdmitAgents = false;
  page.receive(state);
  assert.equal(toggle.disabled, false);
  assert.match(page.elements[toggle.getAttribute('aria-describedby')].textContent, /Agent 消息审批/);
  toggle.checked = true; toggle.onchange();
  assert.deepEqual(page.sent.at(-1), { type: 'set-auto-admit-agents', enabled: true });
  page.receive(state);
  assert.ok(toggle.disabled && toggle.checked && !visitor.checked);
  page.receive({ type: 'error', operation: 'set-auto-admit-agents', message: 'disk failure' });
  assert.ok(!toggle.disabled && !toggle.checked);
  toggle.checked = true; toggle.onchange();
  page.receive({ ...state, settings: { ...state.settings, autoAdmitAgents: true } });
  page.receive({ type: 'agent-admission-result', enabled: true });
  assert.ok(!toggle.disabled && toggle.checked && !visitor.checked);
  assert.ok(page.elements['require-agent-approval'].checked);
  assert.ok(page.nodes().some(n => n.textContent.includes('Agent 可免审批加入')));
  page.receive({ ...state, settings: { ...state.settings, autoAdmitAgents: true, autoAdmitVisitors: true } });
  assert.ok(page.nodes().some(n => n.textContent.includes('访客和 Agent 均可免审批加入')));
});

test('the manager saves visitor and Agent approval separately without approving existing messages', () => {
  const page = browser(), e = page.elements;
  const visitor = e['require-approval'], agent = e['require-agent-approval'];
  const state = { type: 'state', rooms: [room()], settings: { shareLimit: 10, messageApproval: { visitor: false, agent: true } } };
  page.receive(state);
  assert.equal(e['require-approval-label'].textContent, '访客消息审批');
  assert.match(e[visitor.getAttribute('aria-describedby')].textContent, /访客的新消息.+你确认/);
  assert.match(e[agent.getAttribute('aria-describedby')].textContent, /协作 Agent 的新消息.+你确认/);
  assert.deepEqual([visitor.checked, agent.checked], [false, true]);
  assert.deepEqual([visitor.disabled, agent.disabled], [false, false]);

  visitor.checked = true; visitor.onchange();
  assert.deepEqual(page.sent.at(-1), { type: 'set-message-approval', role: 'visitor', required: true });
  assert.ok(visitor.disabled && agent.disabled);
  page.receive(state);
  assert.deepEqual([visitor.checked, agent.checked], [true, true]);
  page.receive({ type: 'message-approval-result', messageApproval: { visitor: true, agent: true } });

  agent.checked = false; agent.onchange();
  assert.deepEqual(page.sent.at(-1), { type: 'set-message-approval', role: 'agent', required: false });
  page.receive({ type: 'error', operation: 'set-message-approval', message: 'Synthetic disk failure' });
  assert.deepEqual([visitor.checked, agent.checked], [true, true]);
  assert.deepEqual([visitor.disabled, agent.disabled], [false, false]);

  agent.checked = false; agent.onchange();
  page.receive({ type: 'message-approval-result', messageApproval: { visitor: true, agent: false } });
  assert.deepEqual([visitor.checked, agent.checked], [true, false]);
  assert.equal(page.sent.some(m => m.type === 'approve'), false);
  assert.ok(page.nodes().some(node => node.textContent === '确认并交给 Agent'));
});

const policySwitches = (page, id) => page.nodes().filter(n => n.getAttribute('role') === 'switch' && n.id.startsWith(id + '-'));
function changeSwitch(toggle) {
  toggle.checked = !toggle.checked;
  toggle.onchange();
}
test('settings group permissions once, listing active invitations across Agent tabs with distinct switches', () => {
  const page = browser(), e = page.elements;
  const first = { ...room(), threadId: 'one', canConfigureDesktopUploads: true, desktopUploads: true, canConfigureSource: true };
  const lan = { ...first, roomId: 'one-lan', intranetOnly: true, desktopUploads: false };
  const other = { ...first, roomId: 'other', threadId: 'claude-code:two', title: 'Second conversation', sourceName: 'Claude Code', source: 'claude-code' };
  const ended = { ...first, roomId: 'ended', state: 'revoked', title: 'Ended conversation' };
  const waiting = { ...first, roomId: 'paused', title: 'Waiting for address' };
  page.receive(lanState({ rooms: [first, lan, other, ended, waiting], waitingLanRooms: [waiting] }));
  const groups = () => e['room-policies'].children;
  const headings = ['允许访客发送截图/附件', '允许查看源码'];
  const check = language => {
    assert.equal(groups().length, 2);
    for (const [index, group] of groups().entries()) {
      const [heading, hint, list] = group.children;
      assert.equal(heading.tag, 'h3');
      assert.equal(heading.textContent, messages[language][headings[index]]);
      assert.equal(page.nodes().filter(n => n.textContent === heading.textContent).length, 1);
      assert.equal(page.nodes().filter(n => n.textContent === hint.textContent).length, 1);
      assert.equal(list.tag, 'ul');
      assert.equal(list.getAttribute('aria-labelledby'), heading.id);
      assert.deepEqual(list.children.map(row => row.firstElementChild.firstElementChild.textContent), [first.title, first.title, other.title]);
      for (const row of list.children) {
        const [, toggle] = row.children;
        assert.equal(row.tag, 'li');
        assert.equal(toggle.type, 'checkbox');
        assert.equal(toggle.getAttribute('role'), 'switch');
        assert.equal(toggle.getAttribute('aria-describedby'), hint.id);
      }
      assert.match(list.children[2].children[1].getAttribute('aria-label'), /Claude Code/);
    }
  };
  check('zh-CN');
  const [pubToggle, lanToggle] = policySwitches(page, 'desktop-upload');
  assert.match(pubToggle.getAttribute('aria-label'), /公网/);
  assert.match(lanToggle.getAttribute('aria-label'), /内网/);
  assert.equal(pubToggle.checked, true);
  assert.equal(lanToggle.checked, false);
  changeSwitch(lanToggle);
  assert.deepEqual(page.sent.at(-1), { type: 'set-desktop-uploads', roomId: lan.roomId, enabled: true });
  tab(e['room-sources'], 'claude-code').onclick();
  check('zh-CN');
  for (const language of ['zh-TW', 'en']) {
    e.language.value = language; e.language.onchange();
    check(language);
  }
  page.receive(lanState({ rooms: [ended] }));
  assert.equal(groups().length, 0);
});

test('local attachment permission applies only to the chosen bridge room and follows the confirmed host state', () => {
  const page = browser(), r = { ...room(), canConfigureDesktopUploads: true, desktopUploads: true };
  const other = { ...room(), roomId: 'other-room', title: 'Synthetic other thread' };
  const state = room => page.receive(lanState({ rooms: [room, other] }));
  const toggles = () => policySwitches(page, 'desktop-upload');
  state({ ...r, desktopUploads: undefined });
  assert.equal(toggles().length, 0, 'wait until the host reports the room setting');
  state(r);
  const [toggle] = toggles();
  assert.equal(toggles().length, 1, 'no switch for a room that has not advertised this setting');
  assert.deepEqual(page.nodes().filter(n => n.className === 'policy-title').map(n => n.textContent), [r.title]);
  assert.equal(toggle.checked, true);
  assert.equal(toggle.getAttribute('aria-label'), r.title + ' · 公网：允许访客发送截图/附件');
  assert.ok(page.nodes().some(n => n.id === toggle.getAttribute('aria-describedby') && n.textContent.includes('截图和文件会保存到你的电脑')));
  toggle.focus(); changeSwitch(toggle);
  assert.deepEqual(page.sent.at(-1), { type: 'set-desktop-uploads', roomId: r.roomId, enabled: false });
  assert.equal(toggle.checked, true, 'wait for confirmation from the host');
  state({ ...r, desktopUploads: false });
  assert.equal(toggles()[0].checked, false);
  assert.equal(toggles()[0].focused, true, 'host updates preserve keyboard focus on the same switch');
  changeSwitch(toggles()[0]);
  assert.deepEqual(page.sent.at(-1), { type: 'set-desktop-uploads', roomId: r.roomId, enabled: true });
  state({ ...r, canConfigureDesktopUploads: false });
  assert.equal(toggles()[0].checked, false);
  assert.ok(page.nodes().some(n => n.id === toggles()[0].getAttribute('aria-describedby') && n.textContent.includes('不支持访客附件')));
  assert.equal(toggles()[0].disabled, true);
  changeSwitch(toggles()[0]);
  state({ ...r, state: 'offline' });
  assert.equal(toggles()[0].disabled, true);
  changeSwitch(toggles()[0]);
  page.receive(lanState({ rooms: [r, { ...other, canConfigureDesktopUploads: true, desktopUploads: false }] }));
  assert.deepEqual(page.nodes().filter(n => n.className === 'policy-title').map(n => n.textContent), [r.title, other.title]);
  state(r);
  page.socket.close();
  assert.equal(toggles()[0].disabled, true);
  changeSwitch(toggles()[0]);
  assert.equal(page.sent.filter(m => m.type === 'set-desktop-uploads').length, 2);
});

test('tabs separate the catalog, shared rooms and settings and support keyboard navigation', () => {
  const page = browser(), e = page.elements;
  assert.equal(e['panel-shared'].hidden, true);
  e['tab-settings'].onclick();
  assert.equal(e['panel-sessions'].hidden, true);
  assert.equal(e['panel-settings'].hidden, false);
  assert.equal(e['tab-settings']['aria-selected'], 'true');
  e['tab-settings'].onkeydown({ key: 'ArrowUp', preventDefault() {} });
  assert.equal(e['panel-shared'].hidden, false);
  assert.equal(e['tab-shared'].focused, true);
  assert.equal(e['tab-settings'].tabindex, '-1');
  e['new-share'].onclick(); assert.equal(e['panel-sessions'].hidden, false);
  assert.equal(e['page-title'].textContent, '选择会话');
  e['tab-shared'].onclick(); assert.equal(e['page-title'].textContent, '共享会话');
  page.receive({ type: 'state', rooms: [] });
  e['tab-shared'].onclick(); e['empty-browse'].onclick();
  assert.equal(e['panel-sessions'].hidden, false);
  assert.deepEqual(page.sent.map(m => m.type), ['auth', 'threads']);
});

test('project groups use full paths, preserve collapse on pagination and share the clicked nested row', () => {
  const page = browser(), e = page.elements;
  page.receive({ type: 'threads', total: 4, nextCursor: 3, threads: [
    { id: 'a1', name: 'One', cwd: '/one/app' }, { id: 'a2', name: 'Two', cwd: '/one/app/' },
    { id: 'b1', name: 'Other', cwd: '/two/app' },
  ] });
  assert.equal(e.threads.children.length, 2);
  const first = e.threads.children[0];
  assert.equal(first.children[1].children.length, 2);
  first.children[0].onclick();
  assert.equal(first.children[1].hidden, true);
  assert.equal(first.children[0]['aria-expanded'], 'false');
  page.receive({ type: 'threads', cursor: 3, threads: [{ id: 'a3', name: 'Next', cwd: '/one/app' }], nextCursor: null });
  assert.equal(e.threads.children[0].children[1].hidden, true);
  assert.equal(e.threads.children[0].children[1].children.length, 3);
  assert.equal(e.threads.children[1].children[1].hidden, false);
  const pick = page.threadRows().find(r => r.dataset.threadId === 'b1').firstElementChild;
  pick.onclick(); assert.equal(pick['aria-pressed'], 'true');
  assert.equal(e['selected-title'].textContent, 'Other');
  e['owner-name'].value = 'A'; e.share.onclick();
  assert.equal(page.sent.at(-1).threadId, 'b1');
  assert.equal(page.sent.filter(m => m.type === 'share').length, 1);
  page.receive({ type: 'threads', threads: [{ id: 'root', name: 'Root', cwd: '/' }, { id: 'none', name: 'No project' }] });
  assert.equal(e.threads.children.length, 2);
  assert.ok(e.threads.children[0].firstElementChild['aria-label'].startsWith('根目录'));
});

test('Windows drive and network project paths group equivalent spellings and show their folder names', () => {
  const page = browser(), e = page.elements;
  const drive = String.raw`C:\work\app`;
  const network = String.raw`\\server\share\app`;
  page.receive({ type: 'threads', threads: [
    { id: 'drive-extended', name: 'Extended drive', cwd: String.raw`\\?\C:\work\app` },
    { id: 'drive', name: 'Drive', cwd: 'C:/work/app/' },
    { id: 'unc-extended', name: 'Extended network', cwd: String.raw`\\?\UNC\server\share\app` },
    { id: 'unc', name: 'Network', cwd: network + '\\' },
    { id: 'unix', name: 'POSIX', cwd: String.raw`/work/folder\with-backslash` },
    { id: 'drive-root', name: 'Drive root', cwd: 'D:/' },
  ] });
  const [driveGroup, networkGroup, posixGroup, rootGroup] = e.threads.children;
  assert.equal(e.threads.children.length, 4);
  for (const [group, full] of [[driveGroup, drive], [networkGroup, network]]) {
    const heading = group.children[0];
    const identity = heading.children[1];
    assert.equal(identity.children[0].textContent, 'app');
    assert.equal(identity.children[1].textContent, full);
    assert.equal(group.children[1].children.length, 2);
    const pick = group.children[1].children[0].firstElementChild;
    const rowPath = pick.children[1].children[1];
    assert.equal(rowPath.textContent, 'app');
    assert.equal(rowPath.title, full);
    pick.onclick();
    assert.equal(e['selected-project'].textContent, full);
    assert.equal(e['selected-project'].title, full);
  }
  assert.equal(posixGroup.children[0].children[1].children[0].textContent, String.raw`folder\with-backslash`);
  assert.equal(rootGroup.children[0].children[1].children[1].textContent, 'D:\\');
});

test('automatic display name is editable, validated and never overwrites a manual edit', () => {
  const page = browser(), e = page.elements;
  page.window.setCo2SuggestedName('本机用户');
  assert.equal(e['owner-name'].value, '本机用户');
  assert.equal(e['profile-name'].textContent, '本机用户');
  assert.ok(e['name-hint'].textContent.includes('本机用户名'));
  e['owner-name'].value = '自定义名称'; e['owner-name'].oninput();
  page.window.setCo2SuggestedName('迟到的默认名称');
  assert.equal(e['owner-name'].value, '自定义名称');
  e['owner-name'].value = ''; e['owner-name'].oninput();
  page.window.setCo2SuggestedName('另一个名称');
  assert.equal(e['owner-name'].value, '');
  const invalid = browser();
  for (const name of ['A\nB', ' ', '字'.repeat(41), { name: 'object' }]) invalid.window.setCo2SuggestedName(name);
  assert.equal(invalid.elements['owner-name'].value, '');
  assert.deepEqual(page.sent.map(m => m.type), ['auth', 'threads']);
});

test('profile validation opens settings, invitation completion opens shared rooms, attachment policy stays in settings', () => {
  const page = browser(), e = page.elements;
  page.receive({ type: 'threads', threads: [{ id: 'one', name: '<synthetic>', cwd: '/test/project' }] });
  assert.equal(e['selected-title'].textContent, '<synthetic>');
  e.share.onclick(); assert.equal(e['panel-settings'].hidden, false);
  e['owner-name'].value = '小林'; e['owner-name'].oninput();
  assert.equal(e['profile-name'].textContent, '小林');
  e['require-approval'].checked = true;
  e.share.onclick(); page.receive({ type: 'share-result', threadId: 'one' });
  assert.equal(e['panel-shared'].hidden, false);
  page.receive({ type: 'state', rooms: [{ ...room(), canConfigureDesktopUploads: true, desktopUploads: true }] });
  const walk = node => [node, ...node.children.flatMap(walk)];
  assert.equal(walk(e.rooms).some(n => n.textContent === '允许访客发送截图/附件'), false);
  assert.equal(walk(e['room-policies']).some(n => n.textContent === '允许访客发送截图/附件'), true);
  assert.equal(e['active-count'].textContent, 1);
  assert.equal(e['nav-pending'].textContent, 2);
  page.socket.close();
  assert.equal(e['tab-settings'].disabled, false);
  assert.equal(e.share.disabled, true);
});

test('language changes redraw UI while preserving user content, selection, collapse, drafts and pending decisions', () => {
  const storage = new Map(), page = browser({ storage }), e = page.elements;
  // A real title matching a UI translation key must remain user content.
  page.receive({ type: 'threads', attached: true, threads: [{ id: 'one', name: '选择会话', cwd: '/test/project' }] });
  const r = room(); r.title = '设置'; r.proposals[0].text = '确认并交给 Agent';
  page.receive({ type: 'state', rooms: [r], settings: { shareLimit: 10, messageApproval: { visitor: true, agent: true } } });
  e.threads.children[0].firstElementChild.onclick();
  e['owner-name'].value = '自选名称'; e['owner-name'].oninput();
  e['require-approval'].checked = true;
  e['tab-settings'].onclick();
  const before = page.sent.length;
  e.language.value = 'en'; e.language.onchange();
  assert.equal(e['page-title'].textContent, 'Settings');
  assert.equal(e['selected-title'].textContent, '选择会话');
  assert.equal(e['owner-name'].value, '自选名称');
  assert.equal(e['require-approval'].checked, true);
  assert.equal(e.threads.children[0].children[1].hidden, true);
  assert.equal(page.threadRows()[0].firstElementChild['aria-pressed'], 'true');
  assert.ok(page.nodes().some(n => n.tag === 'h2' && n.textContent === '设置'));
  assert.ok(page.nodes().some(n => n.tag === 'pre' && n.textContent === '确认并交给 Agent'));
  assert.ok(page.nodes().some(n => n.tag === 'button' && n.textContent === 'Approve and send to Agent'));
  assert.equal(page.sent.length, before);
  assert.deepEqual(page.preferences, ['en']);
  assert.equal(storage.get('co2.language'), 'en');
  e.language.value = 'zh-TW'; e.language.onchange();
  assert.equal(e['page-title'].textContent, '設定');
  page.click('確認並交給 Agent');
  assert.deepEqual(page.sent.at(-1), { type: 'approve', roomId: 'room-1', proposalId: 'proposal-1' });
  assert.equal(browser({ storage }).elements['page-title'].textContent, '選擇對話');
  assert.equal(browser({ storage, nativeLanguage: 'en' }).elements['page-title'].textContent, 'Select session');
});

test('language choice remains available after disconnect without restoring execution buttons', () => {
  const page = browser(), e = page.elements;
  page.receive({ type: 'state', rooms: [room()] }); page.socket.close();
  e.language.value = 'en'; e.language.onchange();
  assert.ok(page.nodes().filter(n => n.tag === 'button').every(n => n.disabled));
  assert.equal(e.share.disabled, true);
  assert.ok(e.notice.textContent.includes('disconnected'));
  assert.equal(e['tab-settings'].disabled, false);
  assert.equal(page.window.Co2I18n.setLanguage('unsupported'), false);
  assert.equal(page.window.Co2I18n.language, 'en');
});

test('history renders as inactive metadata; only a local click restores and copies a fresh invitation', () => {
  const page = browser({ nativeCopy: 'manual' }), saved = { threadId: 'old-thread', title: '<script>Saved title</script>', requireApproval: true,
    ownerName: 'A', lastSharedAt: Date.now() - 10000 };
  const state = { type: 'state', rooms: [], history: [saved, { ...saved, threadId: 'other-thread', title: 'Other session' }], connection: { state: 'not-started' } };
  page.receive(state);
  assert.deepEqual(page.sent.map(m => m.type), ['auth', 'threads']);
  assert.ok(page.nodes().some(n => n.textContent === '未共享 · 旧邀请已失效'));
  assert.ok(!page.nodes().some(n => n.tag === 'input'));
  page.click('重新分享并复制邀请'); assert.deepEqual(page.sent.at(-1), { type: 'reshare', threadId: 'old-thread' });
  const assertResharing = () => {
    const active = page.nodes().filter(n => n.tag === 'button' && n.textContent === '正在重新分享…');
    const waiting = page.nodes().filter(n => n.tag === 'button' && n.textContent === '请等待当前分享完成');
    assert.equal(active.length, 1);
    assert.equal(waiting.length, 1);
    assert.ok(active[0].disabled && active[0].getAttribute('aria-busy') === 'true');
    assert.ok(waiting[0].disabled && waiting[0].getAttribute('aria-busy') === 'false');
  };
  assertResharing();
  page.receive({ ...state, connection: { state: 'connecting' }, networkBusy: true });
  assertResharing();
  page.receive({ ...state, connection: { state: 'unavailable' } });
  page.receive({ type: 'error', operation: 'reshare', message: 'Synthetic entrance failure' });
  assert.equal(page.nodes().filter(n => n.tag === 'button' && n.textContent === '重新分享并复制邀请' && !n.disabled).length, 2);
  page.click('重新分享并复制邀请');
  const fresh = { ...room(), threadId: 'old-thread' };
  page.receive({ ...state, rooms: [fresh], connection: { state: 'online' } });
  assert.equal(page.copies.length, 0);
  page.receive({ type: 'share-result', roomId: fresh.roomId, threadId: saved.threadId, restored: true });
  assert.ok(page.nodes().some(n => n.tag === 'button' && n.textContent === '重新分享并复制邀请' && !n.disabled));
  assert.deepEqual(page.copies, [fresh.inviteUrl]);
  assert.equal(page.elements.notice.textContent, '正在复制邀请…');
  page.acknowledgeCopy(true);
  assert.equal(page.elements.notice.textContent, '邀请链接已复制');
  assert.equal(page.sent.some(m => ['admit', 'approve'].includes(m.type)), false);
});

test('connection diagnosis and rebuilding are distinct local actions with an explicit warning before replacement', () => {
  const page = browser();
  page.receive({ type: 'state', rooms: [], connection: { state: 'unavailable' } });
  assert.ok(page.elements['public-status'].textContent.includes('所有旧公网邀请都会失效'));
  page.elements['check-connection'].onclick(); assert.deepEqual(page.sent.at(-1), { type: 'check-connection' });
  page.receive({ type: 'connection-result' });
  const count = page.sent.length; page.elements['rebuild-relay'].onclick(); assert.equal(page.sent.length, count);
  assert.equal(page.elements['rebuild-relay'].textContent, '确认重建（旧公网邀请将失效）');
  page.elements['rebuild-relay'].onclick(); assert.deepEqual(page.sent.at(-1), { type: 'rebuild-relay' });
  page.receive({ type: 'connection-result', rebuilt: true });
  assert.equal(page.sent.some(m => m.type === 'reshare'), false, 'rebuilding must never reopen history by itself');
});

test('rebuilding immediately labels every reshare button and keeps them disabled until completion', () => {
  const page = browser(), e = page.elements;
  const history = ['old-1', 'old-2', 'offline'].map(threadId => ({ threadId, title: threadId, lastSharedAt: 1 }));
  const offline = { ...room(), threadId: 'offline', state: 'offline' };
  const state = { type: 'state', rooms: [offline], history, connection: { state: 'unavailable' } };
  const restores = () => page.nodes().filter(n => n.tag === 'button' && /重新分享/.test(n.textContent));
  page.receive(state);
  e['rebuild-relay'].onclick();
  assert.equal(restores().length, 3);
  assert.ok(restores().every(b => !b.disabled && b.textContent === '重新分享并复制邀请'));
  e['rebuild-relay'].onclick();
  const count = page.sent.length;
  const assertRebuilding = () => {
    assert.equal(restores().length, 3);
    assert.ok(restores().every(b => b.disabled && b.textContent === '入口重建中，稍后可重新分享…' && b['aria-busy'] === 'true'));
    assert.equal(e['rebuild-relay'].textContent, '正在重建…');
    assert.equal(e['public-connection'].hidden, false);
  };
  assertRebuilding();
  e.language.value = 'en'; e.language.onchange();
  assert.equal(e['rebuild-relay'].textContent, 'Rebuilding…');
  assert.equal(page.nodes().filter(n => n.tag === 'button' && n.textContent === 'Rebuilding connection; you can share again shortly…' && n.disabled).length, 3);
  e.language.value = 'zh-CN'; e.language.onchange();
  assertRebuilding();
  restores()[0].onclick(); e['check-connection'].onclick(); e['rebuild-relay'].onclick();
  assert.equal(page.sent.length, count, 'pending actions must not be submitted again');
  for (const connectionState of ['connecting', 'online']) {
    page.receive({ ...state, rooms: [], connection: { state: connectionState } });
    assertRebuilding();
  }
  page.receive({ type: 'connection-result', rebuilt: true });
  assert.ok(restores().every(b => !b.disabled && b.textContent === '重新分享并复制邀请' && b['aria-busy'] === 'false'));
  assert.equal(e['public-connection'].hidden, true);
  assert.equal(page.sent.some(m => m.type === 'reshare'), false);
});

test('connection checks show progress and a result even when reachability remains unchanged', () => {
  const page = browser(), e = page.elements;
  const state = { type: 'state', rooms: [], history: [{ threadId: 'old', title: 'Synthetic', lastSharedAt: 1 }], connection: { state: 'unavailable' } };
  const restore = () => page.nodes().find(n => n.tag === 'button' && /重新分享|正在检查连接/.test(n.textContent));
  page.receive(state); e['check-connection'].onclick();
  assert.equal(e['check-connection'].textContent, '正在检查…');
  assert.equal(e['check-connection'].disabled, true);
  assert.equal(e.notice.textContent, '正在检查公网连接…');
  assert.equal(restore().textContent, '正在检查连接，请稍候…');
  assert.equal(restore().disabled, true);
  page.receive(state);
  assert.equal(e['check-connection'].textContent, '正在检查…');
  page.receive({ type: 'connection-result' });
  assert.equal(e['check-connection'].textContent, '检查连接');
  assert.equal(e['check-connection'].disabled, false);
  assert.equal(e.notice.textContent, '检查完成，公网入口仍不可用，请检查网络或重建入口。');
  assert.equal(restore().disabled, false);
  e['check-connection'].onclick();
  const message = '公网入口可访问，但访客连接未通过验证。请检查网络是否允许 WebSocket。';
  page.receive({ ...state, connection: { state: 'unavailable', reason: 'websocket', message } });
  page.receive({ type: 'connection-result' });
  assert.equal(e.notice.textContent, message);
  e['check-connection'].onclick();
  page.receive({ ...state, connection: { state: 'online' } });
  page.receive({ type: 'connection-result' });
  assert.equal(e.notice.textContent, '检查完成，公网入口连接正常');
});

test('failed network actions restore reshare controls; connecting state also blocks another manager window', () => {
  const page = browser(), e = page.elements;
  const state = { type: 'state', rooms: [], history: [{ threadId: 'old', title: 'Synthetic', lastSharedAt: 1 }], connection: { state: 'unavailable' } };
  const restore = () => page.nodes().find(n => n.tag === 'button' && /重新分享|正在检查连接/.test(n.textContent));
  for (const operation of ['check-connection', 'rebuild-relay']) {
    page.receive(state); e[operation].onclick();
    if (operation === 'rebuild-relay') e[operation].onclick();
    page.receive({ type: 'error', operation, message: 'Synthetic failure' });
    assert.equal(restore().textContent, '重新分享并复制邀请');
    assert.equal(restore().disabled, false);
    assert.equal(e['check-connection'].disabled, false);
    assert.equal(e['rebuild-relay'].disabled, false);
    assert.equal(e.notice.textContent, 'Synthetic failure');
  }
  page.receive({ ...state, connection: { state: 'connecting' } });
  assert.equal(restore().textContent, '入口建立中，稍后可重新分享…');
  assert.equal(restore().disabled, true);
  const count = page.sent.length; restore().onclick();
  assert.equal(page.sent.length, count);
  page.receive({ ...state, connection: { state: 'online' } });
  assert.equal(restore().textContent, '重新分享并复制邀请');
  assert.equal(restore().disabled, false);
});

test('healthy and ordinary startup states keep network controls hidden; recovery dismisses an armed rebuild', () => {
  const page = browser(), e = page.elements;
  for (const state of ['not-started', 'local', 'connecting', 'online']) {
    page.receive({ type: 'state', rooms: [], connection: { state } });
    assert.equal(e['public-connection'].hidden, true, state);
  }
  for (const state of ['recovering', 'unavailable', 'stopped']) {
    page.receive({ type: 'state', rooms: [], connection: { state } });
    assert.equal(e['public-connection'].hidden, false, state);
  }
  e['rebuild-relay'].onclick();
  page.receive({ type: 'state', rooms: [], connection: { state: 'online' } });
  assert.equal(e['public-connection'].hidden, true);
  page.receive({ type: 'state', rooms: [], connection: { state: 'unavailable' } });
  const before = page.sent.length; e['rebuild-relay'].onclick();
  assert.equal(page.sent.length, before, 'a later failure requires a fresh confirmation');
  e['tab-shared'].onclick(); assert.equal(e['page-title'].textContent, '共享会话');
});

test('in-app and native notification clicks locate the exact request without sending any decision', () => {
  const page = browser(), r = room();
  const attention = [
    { id: 'room-1:guest', kind: 'guest', roomId: 'room-1', itemId: 'guest-1', members: ['guest-1'], count: 1 },
    { id: 'room-1:proposal', kind: 'proposal', roomId: 'room-1', itemId: 'proposal-1', members: ['proposal-1'], count: 1 },
  ];
  assert.equal(page.window.openCo2Attention(attention[0].id), false);
  page.receive({ type: 'state', rooms: [r], attention });
  assert.equal(page.elements.attention.hidden, false);
  assert.ok(page.elements['attention-summary'].textContent.includes('2'));
  page.elements['attention-toggle'].onclick();
  assert.equal(page.elements['attention-list'].hidden, false);
  page.elements['attention-list'].children[0].onclick();
  assert.equal(page.elements['panel-shared'].hidden, false);
  assert.ok(page.nodes().find(e => e.className === 'card guest').focused);
  page.window.openCo2Attention(attention[1].id);
  assert.ok(page.nodes().find(e => e.className === 'card proposal').focused);
  assert.deepEqual(page.sent.map(m => m.type), ['auth', 'threads']);
  r.guests[0].status = 'admitted'; r.proposals[0].status = 'accepted';
  page.receive({ type: 'state', rooms: [r], attention: [] });
  assert.equal(page.elements.attention.hidden, true);
  page.window.openCo2Attention(attention[0].id);
  assert.equal(page.elements.notice.textContent, '该提醒已处理或失效。');
  assert.equal(page.sent.length, 2);
});

test('tool approval attention and room notices name the selected host in each language', () => {
  const waiting = { ...room(), guests: [], proposals: [], approvalPending: true };
  const codex = { ...waiting, threadId: 'codex-thread' };
  const claude = { ...waiting, roomId: 'room-2', threadId: 'claude-code:session',
    source: 'claude-code', sourceName: 'Claude Code' };
  const attention = [claude, codex].map(({ roomId }) => ({ id: `${roomId}:tool`, kind: 'tool', roomId, itemId: 'tool', count: 1 }));
  const languages = {
    'zh-CN': ['工具等待审批', '发起了工具审批，请在原生会话中处理。'],
    'zh-TW': ['工具等待審批', '提出了工具審批，請在原生會話中處理。'],
    en: ['tool approval required', 'needs a tool approval. Handle it in the native session.'],
  };
  for (const [nativeLanguage, [headline, detail]] of Object.entries(languages)) {
    const page = browser({ nativeLanguage });
    page.receive({ type: 'state', rooms: [codex, claude], attention });
    const summary = page.elements['attention-summary'].textContent;
    assert.ok(summary.endsWith(`Claude Code ${headline}`), summary);
    assert.equal(page.elements['attention-toggle']['aria-label'], summary);
    assert.deepEqual(page.elements['attention-list'].children.map(row => row.children[0].textContent),
      [`Claude Code ${headline}`, `Codex ${headline}`]);

    page.window.openCo2Attention(attention[0].id);
    const notice = () => page.nodes().find(element => element.className === 'tool-notice');
    assert.equal(notice().textContent, `Claude Code ${detail}`);
    assert.equal(notice().focused, true);
    page.window.openCo2Attention(attention[1].id);
    assert.equal(notice().textContent, `Codex ${detail}`);
    assert.deepEqual(page.sent.map(message => message.type), ['auth', 'threads']);
  }
});

test('invitation recovery remains actionable without its ended room and notification clicks never approve', () => {
  const page = browser(), request = recoveryRequest();
  const item = { id: 'ended-room:invite-recovery', kind: 'invite-recovery', roomId: request.roomId,
    itemId: request.requestId, members: [request.requestId], count: 1 };
  page.receive({ type: 'state', rooms: [], recoveryRequests: [request], attention: [item] });
  assert.equal(page.elements['nav-pending'].textContent, 1);
  assert.equal(page.elements['nav-pending'].hidden, false);
  assert.ok(page.nodes().some(n => n.textContent === request.title));
  assert.ok(page.nodes().some(n => n.textContent === request.name));
  assert.ok(page.nodes().some(n => n.textContent === '申请者填写的昵称，身份未经核验。'));
  assert.equal(page.elements['attention-list'].children[0].children[1].textContent, request.title);
  page.window.openCo2Attention(item.id);
  const card = page.nodes().find(n => n.className === 'card invite-recovery');
  assert.equal(card.focused, true); assert.equal(card.scrolledIntoView, true);
  assert.deepEqual(page.sent.map(m => m.type), ['auth', 'threads']);
  page.click('同意并允许加入'); page.click('同意并允许加入');
  assert.deepEqual(page.sent.slice(2), [{ type: 'approve-recovery', requestId: request.requestId }]);
  assert.equal(page.nodes().find(n => n.tag === 'button' && n.textContent === '同意并允许加入').disabled, true);
  page.receive({ type: 'state', rooms: [], recoveryRequests: [request], attention: [item] });
  page.click('同意并允许加入');
  assert.equal(page.sent.length, 3, 'an unrelated state update does not duplicate the pending decision');
  page.receive({ type: 'state', rooms: [], recoveryRequests: [{ ...request, status: 'processing' }], attention: [] });
  assert.equal(page.elements['nav-pending'].hidden, true);
  assert.ok(!page.nodes().some(n => n.tag === 'button' && n.textContent === '同意并允许加入'));
  page.receive({ type: 'state', rooms: [], recoveryRequests: [{ ...request, status: 'approved' }], attention: [] });
  page.receive({ type: 'recovery-result', requestId: request.requestId });
  assert.equal(page.elements.notice.textContent, '邀请恢复申请已处理');
  assert.equal(page.sent.length, 3); assert.equal(page.copyRequests.length, 0);
});

test('failed invitation recovery requires another explicit decision and can be declined', () => {
  const page = browser(), request = recoveryRequest({ status: 'failed' });
  const state = { type: 'state', rooms: [], recoveryRequests: [request] };
  page.receive(state); page.receive(state);
  assert.deepEqual(page.sent.map(m => m.type), ['auth', 'threads']);
  assert.ok(page.nodes().some(n => String(n.textContent).includes('不会自动重新分享')));
  page.click('重试并同意'); page.click('重试并同意');
  assert.deepEqual(page.sent.slice(2), [{ type: 'approve-recovery', requestId: request.requestId }]);
  page.receive({ type: 'error', operation: 'approve-recovery', message: 'Synthetic recovery failure' });
  assert.equal(page.elements.notice.textContent, 'Synthetic recovery failure');
  assert.equal(page.nodes().find(n => n.tag === 'button' && n.textContent === '重试并同意').disabled, false);
  assert.equal(page.sent.length, 3);
  page.click('拒绝'); page.click('拒绝');
  assert.deepEqual(page.sent.at(-1), { type: 'reject-recovery', requestId: request.requestId });
  assert.equal(page.sent.length, 4);
});

test('recovery decisions respect expiry, network work and local disconnection', () => {
  const page = browser(), request = recoveryRequest();
  const state = { type: 'state', rooms: [], recoveryRequests: [request], networkBusy: true };
  page.receive(state); page.click('同意并允许加入');
  assert.equal(page.sent.length, 2);
  assert.equal(page.nodes().find(n => n.tag === 'button' && n.textContent === '拒绝').disabled, false);
  page.receive({ ...state, networkBusy: false, recoveryRequests: [{ ...request, expiresAt: Date.now() - 1 }] });
  page.click('同意并允许加入'); page.click('拒绝');
  assert.equal(page.sent.length, 2);
  page.receive({ ...state, networkBusy: false });
  page.socket.close(); page.click('同意并允许加入'); page.click('拒绝');
  assert.equal(page.sent.length, 2);
});

test('terminal recovery results never expose approval controls and translate on language change', () => {
  const page = browser();
  for (const status of ['processing', 'approved', 'rejected', 'expired', 'unavailable']) {
    page.receive({ type: 'state', rooms: [], recoveryRequests: [recoveryRequest({ status })] });
    assert.equal(page.elements['nav-pending'].hidden, true);
    assert.ok(!page.nodes().some(n => n.tag === 'button' && ['同意并允许加入', '重试并同意', '拒绝'].includes(n.textContent)));
  }
  page.receive({ type: 'state', rooms: [], recoveryRequests: [recoveryRequest()] });
  page.elements.language.value = 'en'; page.elements.language.onchange();
  assert.ok(page.nodes().some(n => n.textContent === 'Approve and allow joining'));
  assert.ok(page.nodes().some(n => String(n.textContent).includes('identity is unverified')));
  page.elements.language.value = 'zh-TW'; page.elements.language.onchange();
  assert.ok(page.nodes().some(n => n.textContent === '同意並允許加入'));
  assert.equal(page.sent.length, 2);
});

test('unexpected stopped share remains reachable from a notification; connection alerts focus repair controls', () => {
  const page = browser(), r = room(); r.state = 'revoked'; r.lastError = '本地 Codex 已断开';
  const item = { id: 'room-1:share-stopped', kind: 'share-stopped', roomId: r.roomId, itemId: 'stopped', count: 1 };
  page.receive({ type: 'state', rooms: [r], attention: [item] });
  page.window.openCo2Attention(item.id);
  assert.ok(page.nodes().find(e => e.className === 'room').focused);
  assert.ok(page.nodes().some(e => e.textContent === r.lastError));
  assert.ok(!page.nodes().some(e => e.className === 'link'));
  const network = { id: 'manager:connection', kind: 'connection', roomId: '', itemId: 'stopped', count: 1 };
  page.receive({ type: 'state', rooms: [r], connection: { state: 'stopped' }, attention: [network] });
  page.window.openCo2Attention(network.id);
  assert.equal(page.elements['public-connection'].focused, true);
  assert.equal(page.sent.length, 2);
});

test('acknowledging an ended share sends only its room decision and preserves share history', () => {
  for (const expired of [true, false]) {
    const page = browser(), r = room();
    Object.assign(r, { threadId: 'old-thread', state: 'revoked', guests: [], proposals: [],
      ...(expired ? { endReason: 'expired' } : { lastError: '本地 Codex 已断开' }) });
    const saved = { threadId: r.threadId, title: 'Synthetic history', ownerName: 'A', requireApproval: false, lastSharedAt: 1 };
    const attention = [{ id: `${r.roomId}:share-stopped`, kind: 'share-stopped', roomId: r.roomId, itemId: 'stopped', count: 1 }];
    page.receive({ type: 'state', rooms: [r], history: [saved], attention });
    const heading = page.nodes().find(n => n.className === 'room-heading');
    const title = page.nodes().find(n => n.tag === 'h2' && n.textContent === r.title);
    assert.equal(title.children.find(n => n.dataset.state === 'revoked')?.textContent, '已停止');
    assert.equal(heading.children.find(n => n.tag === 'button')?.textContent, '我知道了');
    assert.ok(page.nodes().some(n => n.tag === 'button' && n.textContent === '重新分享并复制邀请'));
    page.click('我知道了');
    assert.deepEqual(page.sent.slice(2), [{ type: 'dismiss-room', roomId: r.roomId }]);
    assert.ok(page.nodes().some(n => n.className === 'room'), 'the server confirms dismissal before removing the card');
    page.receive({ type: 'state', rooms: [], history: [saved], attention: [] });
    assert.ok(!page.nodes().some(n => n.className === 'room'));
    assert.equal(page.elements.attention.hidden, true);
    assert.ok(page.nodes().some(n => n.textContent === saved.title));
    page.click('重新分享并复制邀请');
    assert.deepEqual(page.sent.at(-1), { type: 'reshare', threadId: r.threadId });
  }
  for (const state of ['online', 'offline', 'connecting']) {
    const page = browser(), r = room(); r.state = state;
    page.receive({ type: 'state', rooms: [r] });
    assert.ok(!page.nodes().some(n => n.tag === 'button' && n.textContent === '我知道了'), state);
  }
});

test('renewal capability is explicit and deadline updates preserve invitations and server share order', () => {
  const page = browser();
  const newest = { ...room(), roomId: 'newest', title: 'Newest', startedAt: 20, renewalSupported: true };
  const older = { ...room(), roomId: 'older', title: 'Older', startedAt: 10, renewalSupported: false,
    inviteUrl: 'https://example.invalid/#invite=older' };
  const titles = () => page.nodes().filter(n => n.tag === 'h2').map(n => n.textContent);
  page.receive({ type: 'state', rooms: [newest, older] });
  assert.deepEqual(titles(), ['Newest', 'Older']);
  assert.equal(page.nodes().filter(n => n.textContent === '连接正常时自动续期').length, 1);
  assert.equal(page.nodes().filter(n => n.textContent === '当前中继不支持自动续期').length, 1);
  const originalDeadline = page.nodes().find(n => n.textContent.startsWith('有效至 ')).textContent;
  page.click('复制邀请');
  newest.expiresAt += 3600000;
  page.receive({ type: 'state', rooms: [newest, older] });
  assert.deepEqual(titles(), ['Newest', 'Older']);
  assert.notEqual(page.nodes().find(n => n.textContent.startsWith('有效至 ')).textContent, originalDeadline);
  page.click('复制邀请');
  assert.deepEqual(page.copies, [newest.inviteUrl, newest.inviteUrl]);
  assert.deepEqual(page.sent.map(m => m.type), ['auth', 'threads'], 'renewal is driven by the host, never the management page');
  page.receive({ type: 'state', rooms: [{ ...room(), state: 'connecting' }] });
  assert.ok(!page.nodes().some(n => /自动续期/.test(n.textContent)), 'unknown capability is not reported as unsupported');
});

test('ended-share acknowledgement and renewal status translate with the management language', () => {
  for (const [language, acknowledgement, renewal] of [
    ['zh-TW', '我知道了', '連線正常時自動續期'],
    ['en', 'Got it', 'Renews automatically while connected'],
  ]) {
    const page = browser({ nativeLanguage: language }), r = room(); r.renewalSupported = true;
    page.receive({ type: 'state', rooms: [r] });
    assert.ok(page.nodes().some(n => n.textContent === renewal));
    r.state = 'revoked'; r.endReason = 'expired'; r.guests = []; r.proposals = [];
    page.receive({ type: 'state', rooms: [r], attention: [{ id: 'stopped', kind: 'share-stopped', roomId: r.roomId, itemId: 'stopped', count: 1 }] });
    page.click(acknowledgement);
    assert.deepEqual(page.sent.at(-1), { type: 'dismiss-room', roomId: r.roomId });
  }
});

test('About shows source metadata without native capabilities, opens fixed links and remembers browser Star dismissal', () => {
  const storage = new Map(), page = browser({ storage }), e = page.elements;
  page.receive({ type: 'state', appInfo: { version: '0.3.3', build: null, channel: 'source', canUpdate: false }, rooms: [] });
  assert.equal(page.window.showCo2About(), true);
  assert.equal(e['panel-about'].hidden, false);
  assert.equal(e['tab-about']['aria-selected'], 'true');
  assert.equal(e['tab-about'].focused, true);
  assert.equal(e['about-version'].textContent, '版本 v0.3.3');
  assert.equal(e['about-channel'].textContent, '源码运行');
  assert.equal(e['check-update'].disabled, true);
  e['check-update'].onclick();
  assert.deepEqual(page.updates, []);
  assert.deepEqual(page.sent.map(m => m.type), ['auth', 'threads']);
  assert.ok(e['about-update-message'].textContent.includes('GitHub'));
  e['about-repository'].onclick(); e['about-releases'].onclick(); e['about-star-link'].onclick();
  assert.deepEqual(page.links, [
    ['https://github.com/SpaceCoder-Kafka/codex-co2', '_blank', 'noopener,noreferrer'],
    ['https://github.com/SpaceCoder-Kafka/codex-co2/releases', '_blank', 'noopener,noreferrer'],
    ['https://github.com/SpaceCoder-Kafka/codex-co2', '_blank', 'noopener,noreferrer'],
  ]);
  e['dismiss-star'].onclick();
  assert.equal(e['about-star'].hidden, true);
  assert.equal(storage.get('co2.starDismissed'), 'true');
  assert.equal(browser({ storage }).elements['about-star'].hidden, true);
  e['tab-settings'].onkeydown({ key: 'End', preventDefault() {} });
  assert.equal(e['panel-about'].hidden, false);
});

test('native About keeps installed and available versions separate and prevents repeated update actions', () => {
  const page = browser({ nativeUpdater: true, appInfo: { version: '0.3.3', build: '13', channel: 'preview', canUpdate: true, starDismissed: false } }), e = page.elements;
  assert.deepEqual(page.updates, [{ action: 'info' }]);
  page.receive({ type: 'state', appInfo: { version: '99.0.0', channel: 'source', canUpdate: false }, rooms: [] });
  assert.equal(e['about-version'].textContent, '版本 v0.3.3 · Build 13');
  assert.equal(e['about-channel'].textContent, '预览版');
  e['check-update'].onclick(); e['check-update'].onclick();
  assert.equal(e['check-update'].disabled, true);
  assert.equal(e['check-update']['aria-busy'], 'true');
  assert.deepEqual(page.updates.at(-1), { action: 'check' });
  assert.equal(page.updates.filter(m => m.action === 'check').length, 1);
  page.window.receiveCo2UpdateState({ phase: 'available', version: '0.3.3', build: '14', lastChecked: '2026-10-23T02:00:00Z' });
  assert.equal(e['nav-update'].hidden, false);
  assert.equal(e['check-update'].disabled, false);
  assert.equal(e['check-update-label'].textContent, '更新到 v0.3.3 · Build 14');
  assert.ok(e['about-update-message'].textContent.includes('Build 14'));
  assert.equal(e['about-version'].textContent, '版本 v0.3.3 · Build 13');
  assert.ok(e['about-last-check'].textContent.startsWith('上次检查：'));
  page.receive({ type: 'state', rooms: [] });
  assert.equal(e['check-update-label'].textContent, '更新到 v0.3.3 · Build 14');
  assert.equal(e['about-version'].textContent, '版本 v0.3.3 · Build 13');
  e['check-update'].onclick(); e['check-update'].onclick();
  assert.equal(page.updates.filter(m => m.action === 'install').length, 1);
  page.window.receiveCo2UpdateState({ phase: 'downloading', version: '0.3.3', build: '14', progress: 0.5 });
  assert.equal(e['about-update-progress'].hidden, false);
  assert.equal(e['about-update-progress'].value, 0.5);
  assert.equal(e['about-update-progress']['aria-valuetext'], '50%');
  assert.ok(e['about-update-message'].textContent.endsWith('50%'));
  assert.equal(e['cancel-update'].hidden, false);
  e['cancel-update'].onclick(); e['cancel-update'].onclick();
  assert.equal(page.updates.filter(m => m.action === 'cancel').length, 1);
  page.window.receiveCo2UpdateState({ phase: 'idle', message: '更新已取消' });
  assert.equal(e['about-update-progress'].hidden, true);
  assert.equal(e['about-update-message'].textContent, '更新已取消');
  assert.equal(e['check-update'].disabled, false);
  assert.deepEqual(page.sent.map(m => m.type), ['auth', 'threads']);
});

test('opening native About refreshes update information; portable builds can check and download without installing', () => {
  const page = browser({ nativeUpdater: true, appInfo: { version: '0.7.0', build: '52', channel: 'stable', canCheckUpdates: true, canUpdate: false } }), e = page.elements;
  e['tab-about'].onclick();
  assert.deepEqual(page.updates.at(-1), { action: 'info' });
  assert.equal(e['check-update'].disabled, false);
  e['check-update'].onclick();
  assert.deepEqual(page.updates.at(-1), { action: 'check' });
  page.window.receiveCo2UpdateState({ phase: 'available', version: '0.8.0', build: '53' });
  assert.equal(e['check-update-label'].textContent, '下载 v0.8.0 · Build 53');
  e['check-update'].onclick();
  assert.deepEqual(page.updates.at(-1), { action: 'openLink', link: 'releases' });
  assert.equal(page.updates.some(m => m.action === 'install'), false);
  page.window.showCo2About();
  assert.deepEqual(page.updates.at(-1), { action: 'info' });
});

test('native updater stays usable after helper disconnect and redraws state in all interface languages', () => {
  const page = browser({ nativeUpdater: true, appInfo: { version: '0.3.3', build: '13', channel: 'preview', canUpdate: true } }), e = page.elements;
  page.socket.close();
  assert.equal(e['check-update'].disabled, false);
  e['check-update'].onclick();
  page.window.receiveCo2UpdateState({ phase: 'error', message: '更新下载或验证失败，请重试。' });
  page.window.showCo2About();
  e.language.value = 'en'; e.language.onchange();
  assert.equal(e['page-title'].textContent, 'About');
  assert.equal(e['about-channel'].textContent, 'Preview');
  assert.equal(e['about-update-message'].textContent, 'The update could not be downloaded or verified. Try again.');
  assert.equal(e['check-update'].disabled, false);
  page.window.receiveCo2UpdateState({ phase: 'upToDate', lastChecked: 1792720800000 });
  assert.equal(e['about-update-message'].textContent, "You're up to date.");
  assert.equal(e['nav-update'].hidden, true);
  e.language.value = 'zh-TW'; e.language.onchange();
  assert.equal(e['about-channel'].textContent, '預覽版');
  assert.equal(e['about-update-message'].textContent, '目前已是最新版本。');
  e['about-repository'].onclick();
  assert.deepEqual(page.updates.at(-1), { action: 'openLink', link: 'repository' });
  assert.equal(page.links.length, 0);
  page.window.receiveCo2UpdateState({ phase: 'not-an-updater-phase', message: 'invalid' });
  assert.equal(e['about-update-message'].textContent, '目前已是最新版本。');
});

test('native Star preference overrides browser storage and dismissal uses the native preference bridge', () => {
  const storage = new Map([['co2.starDismissed', 'true']]);
  const page = browser({ nativeUpdater: true, storage, appInfo: { version: '0.3.3', build: '13', channel: 'preview', canUpdate: false, starDismissed: false } }), e = page.elements;
  assert.equal(e['about-star'].hidden, false);
  assert.equal(e['check-update'].disabled, true);
  e['dismiss-star'].onclick();
  assert.deepEqual(page.updates.at(-1), { action: 'dismissStar' });
  assert.equal(e['about-star'].hidden, true);
  page.window.receiveCo2AppInfo({ version: '0.3.3', build: '13', channel: 'preview', canUpdate: true, starDismissed: true });
  assert.equal(e['about-star'].hidden, true);
  assert.equal(e['check-update'].disabled, false);
});

test('About updates and intranet lifetime UI both redraw, while disconnect cancels the invitation without disabling native updates', () => {
  const page = lifetimePage({ nativeUpdater: true,
    appInfo: { version: '0.3.3', build: '17', channel: 'preview', canUpdate: true, starDismissed: false } }), e = page.elements;
  e.share.focus(); e.share.onclick(); chooseLifetime(page, 'permanent');
  page.window.receiveCo2UpdateState({ phase: 'available', version: '0.3.3', build: '18' });
  e.language.value = 'en'; e.language.onchange();
  assert.equal(e['invite-lifetime-dialog'].open, true);
  assert.equal(selectedLifetime(page), 'permanent');
  assert.equal(e['invite-lifetime-hint'].textContent, messages.en['不设固定到期时间；停止共享会撤销邀请。重启恢复取决于后台运行设置及原地址是否可用。']);
  assert.equal(e['check-update-label'].textContent, 'Update to v0.3.3 · Build 18');
  assert.equal(e['about-version'].textContent, 'Version v0.3.3 · Build 17');
  page.socket.close();
  assert.equal(e['invite-lifetime-dialog'].open, false);
  assert.equal(e['invite-lifetime-confirm'].disabled, true);
  assert.equal(e['scope-lan'].disabled, true);
  assert.equal(e['save-network'].disabled, true);
  assert.equal(e['check-update'].disabled, false);
  e['check-update'].onclick();
  assert.deepEqual(page.updates.at(-1), { action: 'install' });
  assert.equal(page.sent.some(m => ['share', 'reshare'].includes(m.type)), false);
});

test('background setting uses native confirmation and never sends a sharing websocket command', () => {
  const page = browser({ nativeBackground: true, backgroundState: { supported: true, enabled: true, status: 'running' } });
  const e = page.elements, before = page.sent.length;
  assert.equal(e['background-setting'].hidden, false);
  assert.equal(e['background-enabled'].checked, true);
  assert.deepEqual(page.background, [{ action: 'status' }]);
  e['background-enabled'].checked = false; e['background-enabled'].onchange();
  assert.deepEqual(page.background.at(-1), { action: 'set', enabled: false });
  assert.equal(page.sent.length, before);
  assert.equal(e['background-enabled'].disabled, true);
  assert.equal(e['background-enabled'].checked, true, 'do not claim a preference was saved before native acknowledgment');
  page.window.receiveCo2BackgroundState({ supported: true, enabled: true, status: 'running', saving: true });
  assert.equal(e['background-enabled'].disabled, true, 'native in-progress updates must not allow another save');
  page.window.receiveCo2BackgroundState({ supported: true, enabled: false, status: 'disabled' });
  assert.equal(e['background-enabled'].checked, false);
  assert.equal(e['background-enabled'].disabled, false);
});

test('foreground operation explains its lifetime and offers recovery storage without promising login startup', () => {
  const page = browser({ nativeLanguage: 'en', nativeBackground: true,
    backgroundState: { supported: true, enabled: true, status: 'foreground', foregroundOnly: true } });
  const e = page.elements;
  assert.equal(e['background-title'].textContent, messages.en['共享恢复记录']);
  assert.equal(e['background-toggle-label'].textContent, messages.en['保留邀请恢复记录']);
  assert.equal(e['background-description'].textContent, messages.en['服务随管理应用运行，退出应用后暂停共享。']);
  assert.equal(e['background-enabled'].checked, true);
  assert.equal(e['background-enabled'].disabled, false);
  assert.equal(e['background-system-settings'].hidden, true);
  e['background-enabled'].checked = false; e['background-enabled'].onchange();
  assert.deepEqual(page.background.at(-1), { action: 'set', enabled: false });
  page.window.receiveCo2BackgroundState({ supported: true, enabled: false, status: 'disabled', foregroundOnly: true });
  assert.equal(e['background-enabled'].checked, false);
  assert.equal(e['background-toggle-label'].textContent, messages.en['保留邀请恢复记录']);
  page.window.receiveCo2BackgroundState({ supported: true, enabled: true, status: 'running', foregroundOnly: false });
  assert.equal(e['background-title'].textContent, messages.en['后台运行']);
  assert.equal(e['background-toggle-label'].textContent, messages.en['后台运行并自动恢复共享服务']);
});

test('background setting distinguishes system approval from running and stays hidden in browser-only management', () => {
  assert.equal(browser().elements['background-setting'].hidden, true);
  const page = browser({ nativeBackground: true, nativeLanguage: 'en',
    backgroundState: { supported: true, enabled: true, status: 'requires-approval' } });
  assert.equal(page.elements['background-status'].textContent, messages.en['请在系统设置中允许 Co² 后台运行']);
  assert.equal(page.elements['background-system-settings'].hidden, false);
  page.socket.close();
  assert.equal(page.elements['background-system-settings'].disabled, false);
  page.elements['background-system-settings'].onclick();
  assert.deepEqual(page.background.at(-1), { action: 'settings' });
  page.window.receiveCo2BackgroundState({ supported: true, enabled: false, status: 'invalid' });
  assert.equal(page.elements['background-enabled'].checked, true);
  page.window.receiveCo2BackgroundState({ supported: true, enabled: true, status: 'starting', message: '下次打开应用后启用后台运行' });
  assert.equal(page.elements['background-status'].textContent, messages.en['下次打开应用后启用后台运行']);
  page.window.receiveCo2BackgroundState({ supported: true, enabled: true, status: 'unavailable',
    registrationError: { domain: 'SyntheticRegistrationError', code: 7 } });
  assert.equal(page.elements['background-status'].textContent, `${messages.en['后台服务暂不可用']} (SyntheticRegistrationError: 7)`);
});

test('the Co² logo collects native diagnostics once and offers an explicit Issue link', () => {
  const page = browser({ nativeDiagnostics: true, nativeUpdater: true });
  const initialUpdates = page.updates.length;
  page.elements['collect-diagnostics'].onclick();
  assert.equal(page.elements['diagnostics-dialog'].open, true);
  assert.equal(page.elements['collect-diagnostics'].disabled, true);
  page.elements['collect-diagnostics'].onclick();
  assert.deepEqual(page.diagnostics, [{ action: 'collect', requestId: 1 }]);
  assert.equal(page.sent.some(message => message.type === 'collect-diagnostics'), false);
  page.window.co2DiagnosticsResult({ requestId: 999, ok: true });
  assert.equal(page.elements['collect-diagnostics'].disabled, true);
  const fileName = 'Codex-Co2-diagnostics-20261205T010203Z-1234abcd.json';
  page.window.co2DiagnosticsResult({ requestId: 1, ok: true, fileName, eventCount: 5, revealed: true });
  assert.equal(page.elements['diagnostics-file'].textContent, fileName);
  assert.equal(page.elements['collect-diagnostics'].disabled, false);
  assert.match(page.elements['diagnostics-status'].textContent, /文件管理器/);
  assert.equal(page.updates.length, initialUpdates, 'collecting never opens or uploads an Issue automatically');
  page.elements['diagnostics-issue'].onclick();
  assert.deepEqual(page.updates.at(-1), { action: 'openLink', link: 'issues' });
  page.elements['diagnostics-close'].onclick();
  assert.equal(page.elements['diagnostics-dialog'].open, false);
});

test('browser diagnostics use authenticated manager requests and handle failure and disconnect', () => {
  const page = browser();
  page.elements['collect-diagnostics'].onclick();
  assert.deepEqual(page.sent.at(-1), { type: 'collect-diagnostics', requestId: 1 });
  page.receive({ type: 'error', operation: 'collect-diagnostics', requestId: 1, message: 'never display private diagnostic output' });
  assert.match(page.elements['diagnostics-status'].textContent, /日志收集失败/);
  assert.equal(page.elements['collect-diagnostics'].disabled, false);
  page.elements['diagnostics-retry'].onclick();
  const fileName = 'Codex-Co2-diagnostics-20261205T010203Z-1234abcd.json';
  page.receive({ type: 'diagnostics-result', requestId: 2, fileName, revealed: false });
  assert.equal(page.elements['diagnostics-file'].textContent, fileName);
  assert.match(page.elements['diagnostics-status'].textContent, /未能打开/);
  page.elements['diagnostics-retry'].onclick(); page.socket.close();
  assert.equal(page.elements['diagnostics-retry'].disabled, false);
  assert.match(page.elements['diagnostics-status'].textContent, /日志收集失败/);
  page.elements['diagnostics-close'].onclick();
  assert.equal(page.elements['diagnostics-dialog'].open, false);
});

test('guest plugin readiness never obscures an unfinished host bridge upgrade', () => {
  const page = browser(), e = page.elements;
  page.receive(lanState({ desktop: { transport: 'desktop-app-tools', connected: false, state: 'update-required' },
    threadSources: [{ id: 'codex', name: 'Codex', pluginStatus: 'ready' }] }));
  assert.match(e['thread-hint'].textContent, /分享本机会话还需完成上方桥接连接/);
  page.receive({ type: 'error', operation: 'reconnect-desktop', code: 'DESKTOP_BRIDGE_UPDATE_FAILED', message: 'provider_error' });
  assert.equal(e.notice.textContent, '桥接插件更新未完成，请点「更新插件」重试。');
  assert.equal(e['reconnect-desktop'].textContent, '更新插件');
  assert.equal(e['reconnect-desktop'].disabled, false);
  page.receive({ type: 'error', operation: 'threads', code: 'provider_timeout', message: 'provider_timeout' });
  assert.doesNotMatch(e.notice.textContent, /provider_timeout/);
});

test('a limited-history share is visibly labelled in its owner card', () => {
  const page = browser(), partial = room(); partial.historyTruncated = true;
  page.receive(lanState({ rooms: [partial] }));
  assert.ok(page.nodes().some(node => node.textContent === '当前仅显示部分历史记录。'));
});

function checkAdditionalInvite(page, title) {
  const [button, hint] = page.nodes().find(node => node.className === 'additional-invite').children;
  assert.equal(button.tag, 'button');
  assert.equal(button.textContent, title);
  assert.equal(button.className, 'add-invite-button');
  assert.equal(button.getAttribute('aria-describedby'), hint.id);
  assert.match(hint.textContent, /原链接保持有效/);
}
test('one session card offers a second entrance and keeps copy, stop and guest decisions scoped to the right link', () => {
  const page = browser(), e = page.elements, threadId = 'shared', guestOrigin = 'http://192.168.40.20:4321';
  const lan = { ...room(), threadId, roomId: 'lan', intranetOnly: true, inviteUrl: guestOrigin + '/#room=lan' };
  const pub = { ...room(), threadId, roomId: 'public', intranetOnly: false };
  const state = { type: 'state', rooms: [lan], network: network({ guestOrigin, lanAddress: '192.168.40.20' }),
    connections: { public: { state: 'online' }, lan: { state: 'local' } } };
  page.receive(state); page.receive({ type: 'threads', threads: [{ id: threadId, name: 'Synthetic' }] });
  assert.equal(e.share.textContent, '查看已有邀请 ↗');
  assert.equal(e['scope-public'].disabled, false);
  e['scope-public'].checked = true; e['scope-public'].onchange();
  assert.equal(e.share.textContent, '生成公网邀请 ↗');
  assert.equal(e['scope-note'].textContent, '原内网邀请仍然有效');
  page.threadRows()[0].oncontextmenu({ preventDefault() {} });
  assert.equal(e['menu-share-label'].textContent, '生成公网邀请');
  assert.equal(e['menu-share-lan-label'].textContent, '查看内网邀请');
  checkAdditionalInvite(page, '添加公网邀请');
  page.click('添加公网邀请');
  assert.deepEqual(page.sent.at(-1), { type: 'share', threadId, intranetOnly: false, ownerName: 'A' });
  page.receive({ ...state, rooms: [pub, lan] });
  page.receive({ type: 'share-result', threadId, roomId: pub.roomId });
  assert.equal(e['active-count'].textContent, 1);
  assert.equal(e['room-count'].textContent, 1);
  assert.equal(page.nodes().filter(n => n.className === 'room').length, 1);
  assert.equal(page.nodes().filter(n => n.className === 'link').length, 2);
  assert.equal(page.nodes().some(n => n.className === 'additional-invite'), false);
  assert.equal(page.nodes().filter(n => n.className === 'badge' && n.textContent === '内网').length, 3);
  assert.equal(e['menu-share-label'].textContent, '查看公网邀请');
  page.click('复制内网邀请'); page.click('复制公网邀请');
  assert.deepEqual(page.copies, [lan.inviteUrl, pub.inviteUrl]);
  const approvals = page.nodes().filter(n => n.textContent === '允许加入');
  approvals[1].onclick();
  assert.deepEqual(page.sent.at(-1), { type: 'admit', roomId: lan.roomId, guestId: 'guest-1' });
  page.click('停止公网共享');
  assert.deepEqual(page.sent.at(-1), { type: 'revoke', roomId: 'public' });
  page.receive(state);
  page.click('复制邀请');
  assert.equal(page.copies.at(-1), lan.inviteUrl);
});

test('adding LAN access to a public share uses its own lifetime, and unrelated public events preserve the choice', () => {
  const page = lifetimePage(), e = page.elements;
  const pub = { ...room(), threadId: 'synthetic-thread', intranetOnly: false };
  const state = lanState({ rooms: [pub], connections: { public: { state: 'online' }, lan: { state: 'local' } } });
  e.share.onclick(); chooseLifetime(page, '7d');
  page.receive(state);
  assert.equal(e['invite-lifetime-dialog'].open, true);
  e['invite-lifetime-cancel'].onclick();
  checkAdditionalInvite(page, '添加内网邀请');
  page.click('添加内网邀请');
  assert.equal(e['invite-lifetime-dialog'].open, true);
  chooseLifetime(page, '1d'); e['invite-lifetime-confirm'].onclick();
  assert.deepEqual(page.sent.at(-1), { type: 'share', threadId: pub.threadId, ownerName: pub.ownerName, intranetOnly: true,
    lanAddress: '192.168.40.20', inviteLifetime: '1d' });
});

test('source policy is independent per shared address and changes only after a host confirmation', () => {
  const page = browser(), r = { ...room(), canConfigureSource: true, sourceEnabled: false, intranetOnly: false };
  const lan = { ...r, roomId: 'lan-id', intranetOnly: true, sourceEnabled: true };
  const toggles = () => policySwitches(page, 'source');
  page.receive(lanState({ rooms: [r, lan] }));
  const [a, b] = toggles();
  assert.match(a.getAttribute('aria-label'), /公网.*允许查看源码/);
  assert.match(b.getAttribute('aria-label'), /内网.*允许查看源码/);
  assert.equal(a.checked, false);
  assert.equal(b.checked, true);
  changeSwitch(b);
  assert.deepEqual(page.sent.at(-1), { type: 'set-source-access', roomId: lan.roomId, enabled: false });
  assert.equal(b.checked, true);
  changeSwitch(a);
  assert.deepEqual(page.sent.at(-1), { type: 'set-source-access', roomId: r.roomId, enabled: true });
  page.receive(lanState({ rooms: [{ ...r, state: 'offline' }, { ...lan, state: 'offline' }] }));
  assert.equal(toggles()[0].disabled, true);
  assert.equal(toggles()[1].disabled, false, 'source access can still be revoked offline');
  page.receive(lanState({ rooms: [room()] }));
  assert.equal(toggles().length, 0);
});

function forkPage(overrides = {}) {
  const page = browser(), e = page.elements;
  const state = { type: 'state', rooms: [], forks: [], settings: { forkByDefault: false },
    network: network({ lanAddress: '192.168.40.20' }), ...overrides };
  page.receive(state);
  page.receive({ type: 'threads', threads: ['A', 'B', 'C'].map(id => ({ id, name: 'Conversation ' + id })) });
  e['owner-name'].value = 'Owner';
  const choose = id => { e[id].checked = true; e[id].onchange(); };
  const status = (status, reason) => {
    const query = page.sent.findLast(request => request.type === 'fork-status');
    assert.ok(query); page.receive({ ...query, status, reason });
  };
  const shares = () => page.sent.filter(m => ['share', 'share-fork', 'reshare'].includes(m.type));
  return { ...page, e, state, choose, status, shares };
}

test('a DNS retry keeps Fork selected, labels the network step and only retries the verified target on request', () => {
  const { e, state, choose, status, shares, receive, copies } = forkPage();
  choose('mode-fork'); status('native'); e.share.onclick();
  assert.match(e['mode-note'].textContent, /验证分支/);
  const saved = { ...state, forks: [{ sourceId: 'A', threadId: 'B', previous: [] }] };
  const connecting = (stage, extra) => receive({ ...saved, networkBusy: true, connections: {
    public: { state: 'connecting', stage, timeoutMs: 30000, ...extra },
  } });
  connecting('health');
  assert.match(e['mode-note'].textContent, /分支已就绪/);
  connecting('dns-check');
  assert.ok(e.share.disabled && e['mode-fork'].checked);
  assert.match(e.share.textContent, /复查公网域名/);
  assert.match(e.notice.textContent, /Cloudflare/);
  assert.equal(shares().length, 1);
  connecting('dns-retry');
  assert.ok(e.share.disabled && e['mode-fork'].checked);
  assert.match(e.share.textContent, /更换公网入口/);
  assert.match(e.notice.textContent, /域名解析失败/);
  connecting('health', { dnsRetry: true });
  assert.match(e.notice.textContent, /新入口.*30 秒/);
  assert.equal(shares().length, 1); assert.equal(copies.length, 0);
  receive({ ...saved, connections: { public: { state: 'unavailable', reason: 'dns' } } });
  receive({ type: 'error', operation: 'share-fork', code: 'PUBLIC_HEALTH_TIMEOUT',
    message: '公网域名解析失败，邀请未生成。分支已保留，检查连接后可直接重试。' });
  assert.match(e.notice.textContent, /分支已保留/);
  assert.match(e['public-status'].textContent, /DNS/);
  assert.ok(!e.share.disabled && e['mode-fork'].checked);
  e.language.value = 'en'; e.language.onchange();
  assert.match(e.notice.textContent, /fork is saved/);
  assert.match(e['public-status'].textContent, /DNS/);
  assert.equal(shares().length, 1);
  e.share.onclick();
  assert.deepEqual(shares().at(-1), { type: 'share-fork', threadId: 'A', expectedBranch: 'B', ownerName: 'Owner', intranetOnly: false });
  assert.equal(copies.length, 0);
});

test('fork default and explicit one-off choices never retarget a submitted share or a selected managed fork', () => {
  const { e, state, choose, status, sent, shares, receive, threadRows } = forkPage();
  assert.ok(e['mode-direct'].checked && !e['fork-default'].checked);
  assert.equal(sent.some(m => m.type === 'fork-status'), false);
  choose('fork-default');
  assert.deepEqual(sent.at(-1), { type: 'set-fork-default', enabled: true });
  const enabled = { ...state, settings: { forkByDefault: true } };
  receive(enabled); receive({ type: 'fork-default-result', enabled: true });
  assert.ok(e['mode-fork'].checked && e.share.disabled);
  status('native');
  choose('mode-direct'); e.share.onclick();
  assert.deepEqual(shares(), [{ type: 'share', threadId: 'A', ownerName: 'Owner', intranetOnly: false }]);
  receive({ type: 'share-result', threadId: 'A' });
  assert.equal(e['mode-fork'].checked, true);
  choose('mode-direct'); threadRows()[0].firstElementChild.onclick();
  assert.ok(e['mode-fork'].checked);
  status('native'); choose('scope-lan'); e.share.onclick();
  assert.ok(e['invite-lifetime-dialog'].open);
  receive(state);
  assert.ok(e['mode-fork'].checked && e['mode-direct'].disabled);
  e['invite-lifetime-confirm'].onclick();
  assert.deepEqual(shares()[1], { type: 'share-fork', threadId: 'A', ownerName: 'Owner', intranetOnly: true,
    inviteLifetime: '1h', lanAddress: '192.168.40.20' });
  receive({ ...enabled, forks: [{ sourceId: 'A', threadId: 'B', previous: [] }] });
  receive({ type: 'share-result', threadId: 'B', sourceId: 'A' });
  assert.match(threadRows()[1].firstElementChild.getAttribute('aria-label'), /Fork 分支/);
  threadRows()[1].firstElementChild.onclick();
  assert.equal(e['mode-direct'].checked, true);
  e.share.onclick();
  assert.deepEqual(shares()[2], { type: 'share', threadId: 'B', ownerName: 'Owner', intranetOnly: false });
});

test('fork detection is selection-bound, stays closed on errors and never falls through to ordinary sharing', () => {
  const { e, state, sent, choose, status, shares, receive, threadRows } = forkPage();
  choose('mode-fork');
  const first = sent.at(-1);
  assert.deepEqual(first, { type: 'fork-status', requestId: 1, threadId: 'A' });
  threadRows()[2].firstElementChild.onclick();
  assert.ok(e['mode-direct'].checked);
  choose('mode-fork');
  receive({ ...first, status: 'native' });
  assert.ok(e.share.disabled);
  for (const unavailable of ['unknown', 'unavailable', 'unsupported']) {
    status(unavailable, 'busy');
    assert.match(e['mode-note'].textContent, /本轮结束/);
    assert.ok(e.share.disabled && !e['fork-retry'].hidden);
    e.share.onclick(); assert.deepEqual(shares(), []);
    e['fork-retry'].onclick();
  }
  receive({ type: 'error', requestId: sent.at(-1).requestId, operation: 'fork-status' });
  assert.equal(e.share.disabled, true);
  e['fork-retry'].onclick(); status('native');
  assert.equal(e.share.disabled, false);
  choose('scope-lan'); e.share.onclick(); e['invite-lifetime-cancel'].onclick();
  assert.ok(e['mode-direct'].checked);
  assert.deepEqual(shares(), []);
  receive({ ...state, forkStoreFailed: true, settings: { forkByDefault: true } });
  assert.ok(e.share.disabled); assert.match(e['mode-note'].textContent, /分支记录/);
  choose('mode-direct'); assert.equal(e.share.disabled, false);
});

test('a stale Codex bridge offers a real reconnect and rechecks the same selection after a live upgrade', () => {
  const desktop = { transport: 'desktop-app-tools', connected: true, state: 'connected', forkSupport: 'legacy' };
  const { e, state, choose, status, sent, shares, receive } = forkPage({ desktop });
  choose('mode-fork'); status('unavailable', 'bridge');
  const stale = sent.at(-1);
  assert.ok(e.share.disabled);
  assert.match(e['mode-note'].textContent, /旧版桥接/);
  assert.match(e['mode-note'].textContent, /重启 ChatGPT Desktop/);
  assert.equal(e['desktop-status'].textContent, 'Codex 已连接（旧版桥接）');
  assert.equal(e['fork-retry'].textContent, '重新打开桥接插件');
  assert.ok(!sent.some(m => m.type === 'reconnect-desktop'));
  e['fork-retry'].onclick(); e['fork-retry'].onclick();
  assert.deepEqual(sent.at(-1), { type: 'reconnect-desktop' });
  assert.equal(sent.filter(m => m.type === 'reconnect-desktop').length, 1);
  receive({ type: 'desktop-result', connected: true });
  assert.ok(e.share.disabled, 'launching a plugin is not proof of fork support');
  assert.equal(e.notice.textContent, '已请求打开新版桥接插件。');
  assert.equal(e['fork-retry'].textContent, '重新打开桥接插件', 'empty room translations must preserve the actual retry action');
  assert.equal(e['fork-retry'].disabled, false);
  const current = { ...state, desktop: { ...desktop, forkSupport: 'native' } };
  receive(current);
  assert.deepEqual(sent.at(-1), { type: 'fork-status', requestId: stale.requestId + 1, threadId: 'A' });
  assert.equal(e['desktop-status'].textContent, 'Codex 已连接');
  assert.equal(e.notice.textContent, 'Codex 已连接');
  assert.ok(e.share.disabled);
  status('native'); receive({ ...stale, status: 'unavailable', reason: 'bridge' }); receive(current);
  assert.ok(e['mode-fork'].checked && !e.share.disabled && e['fork-retry'].hidden);
  assert.deepEqual(shares(), []);
  receive(state);
  assert.ok(e.share.disabled, 'a ready probe cannot survive the loss of an upgraded bridge');
  status('unavailable', 'bridge'); e['fork-retry'].onclick();
  receive({ type: 'error', operation: 'reconnect-desktop', message: 'synthetic launch failure' });
  assert.ok(e.share.disabled && !e['fork-retry'].disabled);
  choose('mode-direct'); assert.ok(!e.share.disabled);
  assert.deepEqual(shares(), []);
});

test('a disconnected Desktop or a missing native tool is distinct from a stale plugin', () => {
  const desktop = { transport: 'desktop-app-tools', connected: false, state: 'connect-required' };
  const { e, state, choose, status, receive, sent, shares } = forkPage({ desktop });
  choose('mode-fork'); status('unavailable', 'bridge');
  assert.match(e['mode-note'].textContent, /先在上方连接/);
  receive({ ...state, desktop: { ...desktop, state: 'connected', connected: true, forkSupport: 'unavailable' } });
  status('unavailable', 'bridge');
  assert.match(e['mode-note'].textContent, /未提供同目录 Fork/);
  assert.equal(e['fork-retry'].textContent, '重新检测');
  assert.ok(e.share.disabled);
  assert.deepEqual(shares(), []);
  assert.ok(!sent.some(m => m.type === 'reconnect-desktop'));
});

test('direct and fork links may coexist, menus view the actual target, existing discussion and rebuild limits are visible', () => {
  const direct = { ...room(), threadId: 'A', roomId: 'a', intranetOnly: false };
  const fork = { ...room(), threadId: 'B', roomId: 'b', intranetOnly: false };
  const { e, state, nodes, shares, receive, threadRows, sent } = forkPage({
    forks: [{ sourceId: 'A', threadId: 'B', previous: ['C'] }], rooms: [direct, fork] });
  assert.ok(nodes().some(node => node.textContent === 'Fork 分支'));
  assert.ok(nodes().some(node => node.textContent === '原会话'));
  assert.match(threadRows()[2].firstElementChild.getAttribute('aria-label'), /旧分支/);
  threadRows()[0].oncontextmenu({ preventDefault() {} });
  e['menu-mode'].onclick();
  assert.match(e['mode-note'].textContent, /已有的讨论/);
  assert.match(e['fork-warning'].textContent, /正常邀请仍有效/);
  assert.ok(e['fork-rebuild'].disabled);
  assert.equal(e['menu-share-label'].textContent, '查看公网邀请');
  e['menu-share'].onclick();
  assert.equal(nodes().filter(node => node.className === 'room').at(-1).scrolledIntoView, true);
  assert.equal(shares().length, 0);
  receive({ ...state, rooms: [direct] });
  threadRows()[0].oncontextmenu({ preventDefault() {} }); e['menu-mode'].onclick();
  assert.equal(e['menu-share-label'].textContent, '生成公网邀请');
  e['menu-share'].onclick();
  assert.deepEqual(shares()[0], { type: 'share-fork', expectedBranch: 'B', threadId: 'A', intranetOnly: false, ownerName: 'Owner' });
  assert.equal(sent.some(m => m.type === 'fork-status'), false, 'reuse does not ask A to fork');
  receive({ type: 'error', operation: 'share-fork', message: 'synthetic error' });
  assert.ok(e['mode-fork'].checked && !e.share.disabled);
  assert.equal(e['mode-note'].title, 'B');
  e.share.onclick();
  assert.deepEqual(shares()[1], shares()[0], 'retry must still address B');
  receive({ type: 'error', operation: 'share-fork', message: 'synthetic error' });
  threadRows()[0].firstElementChild.onclick();
  assert.ok(e['mode-direct'].checked && !e.share.disabled);
});

test('rebuild needs an explicit decision about the current branch and cannot race another window', () => {
  const { e, state, choose, shares, receive } = forkPage({ forks: [{ sourceId: 'A', threadId: 'B', previous: [] }] });
  choose('mode-fork'); e['fork-rebuild'].onclick();
  assert.ok(e['fork-dialog'].open);
  e['fork-cancel'].onclick();
  assert.equal(e['mode-direct'].checked, true);
  choose('mode-fork'); e['fork-rebuild'].onclick();
  receive({ ...state, forks: [{ sourceId: 'A', threadId: 'C', previous: ['B'] }] });
  e['fork-confirm'].onclick();
  assert.equal(shares().length, 0);
  e['fork-rebuild'].onclick(); e['fork-confirm'].onclick();
  assert.deepEqual(shares(), [{ type: 'share-fork', threadId: 'A', intranetOnly: false, ownerName: 'Owner',
    expectedBranch: 'C', rebuildFrom: 'C' }]);
});

test('pending forks expose the precise retry and a separate confirmed dismissal without deleting the host session', () => {
  const pending = { operationId: 'op', threadId: 'C' };
  const { e, choose, sent, shares, receive, state, threadRows } = forkPage({ forks: [{ sourceId: 'A', pending }] });
  choose('mode-fork');
  assert.match(e['fork-warning'].textContent, /C/);
  e.share.onclick(); assert.equal(shares()[0].resumeOperation, 'op');
  receive({ type: 'error', operation: 'share-fork', message: 'failed' });
  threadRows()[2].firstElementChild.onclick(); assert.ok(e.share.disabled);
  threadRows()[0].firstElementChild.onclick(); choose('mode-fork');
  e['fork-discard'].onclick(); assert.ok(e['fork-dialog'].open);
  e['fork-confirm'].onclick();
  assert.deepEqual(sent.at(-1), { type: 'discard-fork-check', threadId: 'A', operationId: 'op', confirmed: true });
  receive({ ...state, forks: [] }); receive({ type: 'fork-check-cleared' });
  assert.ok(e['mode-direct'].checked);
});

test('old services never advertise fork actions and failed default changes restore the saved setting', () => {
  const { e, state, choose, receive, sent } = forkPage();
  choose('fork-default');
  receive({ type: 'error', operation: 'set-fork-default', message: 'synthetic' });
  assert.ok(!e['fork-default'].disabled && !e['fork-default'].checked);
  receive({ ...state, forks: undefined });
  assert.ok(e['share-mode'].hidden && e['fork-setting'].hidden && e['menu-mode'].hidden);
  assert.equal(sent.some(item => item.type === 'share-fork'), false);
});

test('opening the optional LAN API takes one directory, sends no defaults by accident and never saves the key in preferences', () => {
  const storage = new Map(), page = browser({ storage }), e = page.elements;
  const api = { enabled: false, online: false, keys: [], origins: [], port: 47831 };
  const state = { type: 'state', rooms: [], settings: { shareLimit: 10 },
    network: { perShare: true, interfaces: [{ address: '192.168.42.2', name: 'synthetic' }] } };
  page.receive(state);
  assert.ok(e['api-setting'].hidden);
  page.receive({ ...state, shareApi: api });
  e['tab-settings'].onclick();
  assert.equal(e['api-enabled'].checked, false);
  e['api-enabled'].checked = true; e['api-enabled'].onchange();
  assert.equal(e['api-editor'].hidden, false);
  const rootsHint = e['api-roots-hint'];
  assert.equal(e['api-roots'].getAttribute('aria-describedby'), rootsHint.id);
  assert.equal(e['api-choose'].getAttribute('aria-describedby'), rootsHint.id);
  assert.match(rootsHint.textContent, /工作目录（cwd）.*子目录.*JSONL/);
  assert.equal(e['api-address-row'].hidden, true);
  e['api-save-key'].onclick();
  assert.match(e['api-status'].textContent, /路径/);
  page.window.co2ApiProjects(['/synthetic/job']);
  e['api-save-key'].onclick();
  assert.deepEqual(page.sent.at(-1), { type: 'share-api', action: 'add', data: { roots: ['/synthetic/job'],
    enabled: true, port: 47831, origins: [], address: '192.168.42.2' } });
  const endpoint = 'https://192.168.42.2:47831/api/v1/shares';
  const key = { id: 'one', name: '<svg>unsafe</svg>', enabled: true, roots: ['/synthetic/job'] };
  page.receive({ ...state, shareApi: { ...api, enabled: true, online: true, endpoint, keys: [key] } });
  const value = 'synthetic-secret-value';
  page.receive({ type: 'share-api-result', action: 'add', secret: value });
  assert.equal(e['api-key'].value, value);
  assert.equal(e['api-url'].value, endpoint);
  assert.equal(e['api-url'].getAttribute('aria-describedby'), e['api-request-hint'].id);
  assert.equal(e['api-key'].getAttribute('aria-describedby'), e['api-request-hint'].id);
  const hint = html.match(/<dl id="api-request-hint"[^>]*>(.*?)<\/dl>/s)[1];
  assert.match(hint, /Authorization: Bearer &lt;API_KEY&gt;/);
  assert.match(hint, /Content-Type: application\/json/);
  assert.match(hint, /"sessionId":"&lt;SESSION_ID&gt;"/);
  assert.equal(e['api-keys'].children[0].children[0].children[0].textContent, key.name);
  assert.equal(JSON.stringify([...storage]).includes(value), false);
  e['tab-sessions'].onclick();
  assert.equal(e['api-key'].value, '');
  assert.equal(e['api-created'].hidden, true);
  e['api-keys'].children[0].children[2].onclick();
  assert.deepEqual(page.sent.at(-1), { type: 'share-api', action: 'edit', data: { id: key.id, enabled: false } });
});

test('API rooms expose a stop action with no reusable link, public entrance or persistent admission promise', () => {
  const page = browser(), active = { ...room(), apiShare: true, intranetOnly: true, inviteUrl: null,
    inviteExpiresAt: null, threadId: 'synthetic-api-branch', guests: [], proposals: [] };
  page.receive({ type: 'state', rooms: [active], settings: { shareLimit: 10, autoAdmitVisitors: true },
    connections: { lan: { state: 'local' } }, network: { perShare: true, lanAddress: '192.168.42.2', interfaces: [{ address: '192.168.42.2' }] } });
  const text = page.nodes().map(e => e.textContent).join(' ');
  assert.match(text, /API 专属 Fork/); assert.match(text, /30 分钟/);
  assert.doesNotMatch(text, /复制邀请|选择内网地址|重启恢复|不设固定到期时间|添加公网/);
  page.click('停止共享');
  assert.deepEqual(page.sent.at(-1), { type: 'revoke', roomId: active.roomId });
});

test('the picker labels API branches and owner review only discards the exact pending API operation', () => {
  const shareApi = { enabled: true, online: true, origins: [], keys: [], port: 47831 };
  const apiForks = [{ sourceId: 'A', threadId: 'B' }, { sourceId: 'C', pending: { operationId: 'op' } }];
  const { e, sent, threadRows, shares } = forkPage({ shareApi, apiForks, settings: { forkByDefault: true } });
  threadRows()[1].firstElementChild.onclick();
  assert.match(e['mode-note'].textContent, /接口专属分支/);
  assert.ok(e.share.disabled && e['mode-fork'].disabled && e['menu-share-lan'].disabled && e['menu-share'].disabled);
  assert.match(e.share.textContent, /API 专属分支/);
  e.share.onclick();
  assert.deepEqual(shares(), []);
  e['tab-settings'].onclick();
  const review = e['api-checks'].children[0].children[1];
  review.onclick(); assert.equal(e['fork-source'].textContent, 'C');
  e['fork-cancel'].onclick();
  assert.ok(!sent.some(m => m.type === 'discard-fork-check'));
  review.onclick(); e['fork-confirm'].onclick();
  assert.deepEqual(sent.at(-1), { type: 'discard-fork-check', threadId: 'C', operationId: 'op', api: true, confirmed: true });
});

test('API toggle reflects the pending switch and restores the committed value on failure', () => {
  const { elements: e, receive, sent } = browser();
  const state = { type: 'state', rooms: [], settings: {}, network: network({}),
    shareApi: { enabled: true, online: true, keys: [{ id: 'x', name: 'example', roots: ['/job'], enabled: true }],
      origins: [], port: 47831 } };
  receive(state);
  e['api-enabled'].checked = false; e['api-enabled'].onchange();
  assert.deepEqual(sent.at(-1), { type: 'share-api', action: 'configure', data: { enabled: false } });
  receive(state);
  assert.equal(e['api-enabled'].checked, false);
  assert.equal(e['api-enabled'].disabled, true);
  receive({ type: 'error', operation: 'share-api', message: 'write failed' });
  assert.equal(e['api-enabled'].checked, true);
  assert.equal(e['api-enabled'].disabled, false);
});
