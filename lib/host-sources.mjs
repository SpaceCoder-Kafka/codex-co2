import { listProviderSessions, openHostSession } from './host-session.mjs';

// Conversation sources for the owner's picker. Connected host plugins name
// their own sources. Codex retains the attached Desktop catalog as a fallback.
// Thread IDs of plugin sessions are "<provider id>:<session id>"; Codex IDs
// are bare UUIDs, so the two never collide.

const PROVIDER_THREAD = /^([a-z][a-z0-9-]{1,31}):(.+)$/;
const PLUGIN_PAGE_SIZE = 30;
export const providerThread = threadId => {
  const match = typeof threadId === 'string' ? PROVIDER_THREAD.exec(threadId) : null;
  return match && match[1] !== 'codex' ? { providerId: match[1], sessionId: match[2] } : null;
};

export function hostSources(hub, pluginStatuses) {
  const sources = new Map([['codex', { id: 'codex', name: 'Codex' }]]);
  // The manager can retry installation even before the first session connects.
  for (const [id, status] of pluginStatuses ?? []) {
    sources.set(id, { id, name: ({ codex: 'Codex', 'claude-code': 'Claude Code', 'deepseek-harness': 'DeepSeek Harness' })[id] ?? id, pluginStatus: status });
  }
  for (const connection of hub?.providers() ?? []) {
    sources.set(connection.provider.id, { ...sources.get(connection.provider.id), id: connection.provider.id, name: connection.provider.name });
  }
  return [...sources.values()];
}

// Codex conversations keep their bare UUIDs, so saved shares, history and
// recovery requests from before the protocol still match.
const CODEX_THREAD = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function withHostProviders(base, hub) {
  const listThreads = base.listThreads, selectThread = base.selectThread;
  const connectionsOf = providerId => hub.providers().filter(connection => connection.provider.id === providerId);
  const codex = () => connectionsOf('codex')[0];
  const claudeCatalog = () => connectionsOf('claude-code').find(connection => connection.instance.id === 'registry');
  const threadOf = (source, session) => ({ id: `${source}:${session.id}`, name: session.title,
    cwd: session.cwd ?? '', ...(session.updatedAt ? { updatedAt: session.updatedAt } : {}), source,
    ...(session.available !== undefined ? { available: session.available } : {}) });
  const claudePages = new Map();
  // Keep provider order for equal timestamps, so a later page cannot reorder
  // the already returned prefix when several records share one file mtime.
  const recentFirst = (a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
  async function listClaudeCatalog(connection, { cursor = 0, search = '' }, refresh) {
    let state = claudePages.get(search);
    const peers = connectionsOf('claude-code').filter(peer => peer !== connection);
    if (!state || cursor === 0 || state.connection !== connection || peers.some(peer => !state.peers.includes(peer))
      || state.peers.some(peer => !peers.includes(peer))) {
      // Session plugins may use a different CLAUDE_CONFIG_DIR. Preserve their
      // live rows even when the general registry cannot discover that folder.
      const lists = await Promise.all(peers.map(peer => listProviderSessions(peer, { search }).then(page => page.sessions, () => [])));
      state = { connection, peers, rows: new Map(lists.flat().map(row => [row.id, { ...row, available: true }])),
        cursor: undefined, done: false, lastAt: Infinity, loading: Promise.resolve() };
      claudePages.delete(search); claudePages.set(search, state);
      if (claudePages.size > 4) claudePages.delete(claudePages.keys().next().value);
    }
    const end = cursor + PLUGIN_PAGE_SIZE;
    const scan = async () => {
      let sorted = [...state.rows.values()].sort(recentFirst);
      // Fetch another page only when an unseen catalog row could still belong
      // on this page. Runtime rows and catalog rows are merged before slicing.
      while (!state.done && (sorted.length < end || state.lastAt > (sorted[end - 1]?.updatedAt ?? 0))) {
        const page = await listProviderSessions(connection, { search, cursor: state.cursor, refresh });
        if (page.nextCursor !== null && page.nextCursor === state.cursor) throw new Error('Claude Code 会话列表分页未能继续，请刷新列表');
        for (const row of page.sessions) {
          const existing = state.rows.get(row.id);
          state.rows.set(row.id, { ...row, ...(existing?.available === true ? { available: true,
            updatedAt: Math.max(existing.updatedAt ?? 0, row.updatedAt ?? 0) } : {}) });
        }
        state.cursor = page.nextCursor; state.done = page.nextCursor === null;
        state.lastAt = page.sessions.at(-1)?.updatedAt ?? 0;
        sorted = [...state.rows.values()].sort(recentFirst);
      }
      return { threads: sorted.slice(cursor, end).map(row => threadOf('claude-code', row)),
        ...(state.done ? { total: sorted.length } : {}), nextCursor: sorted.length > end || !state.done ? end : null, source: 'claude-code' };
    };
    const work = state.loading.then(scan);
    state.loading = work.then(() => {}, () => {});
    return work;
  }
  base.listThreads = async ({ source, ...options } = {}, verifyInstallation = false, ...rest) => {
    if (source && source !== 'codex') {
      const catalog = source === 'claude-code' && claudeCatalog();
      if (catalog) {
        return listClaudeCatalog(catalog, options, verifyInstallation === true);
      }
      const lists = await Promise.all(connectionsOf(source).map(connection =>
        listProviderSessions(connection, { search: options.search ?? '' }).then(result => result.sessions, () => [])));
      const threads = new Map();
      for (const session of lists.flat()) threads.set(`${source}:${session.id}`, threadOf(source, session));
      const sorted = [...threads.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.id.localeCompare(b.id));
      const cursor = options.cursor ?? 0;
      const page = sorted.slice(cursor, cursor + PLUGIN_PAGE_SIZE);
      const next = cursor + page.length;
      return { threads: page, total: sorted.length, nextCursor: next < sorted.length ? next : null, source };
    }
    const connection = codex();
    if (connection) {
      // Codex served by its host provider; the catalog keeps its paging and total.
      const result = await listProviderSessions(connection, { search: options.search ?? '', ...(options.cursor ? { cursor: String(options.cursor) } : {}),
        refresh: verifyInstallation === true });
      const next = result.nextCursor == null ? null : Number(result.nextCursor);
      return { threads: result.sessions.map(session => ({ id: session.id, name: session.title, cwd: session.cwd ?? '',
        ...(session.updatedAt ? { updatedAt: session.updatedAt } : {}) })), total: result.total ?? result.sessions.length,
        nextCursor: Number.isSafeInteger(next) ? next : null, catalog: 'host-provider' };
    }
    const page = await listThreads(options, verifyInstallation, ...rest);
    return Array.isArray(page) ? { threads: page, total: page.length, nextCursor: null } : page;
  };
  base.selectThread = async (threadId, options = {}, ...rest) => {
    const focus = options?.activate === true, loadIfNeeded = options?.loadIfNeeded === true, canContinue = options?.canContinue;
    const selection = (connection, id) => ({ openHostSession: () => openHostSession(connection, id, { focus, loadIfNeeded, canContinue }) });
    const codexConnection = CODEX_THREAD.test(threadId ?? '') ? codex() : null;
    if (codexConnection) return selection(codexConnection, threadId);
    const target = providerThread(threadId);
    if (!target) return selectThread(threadId, options, ...rest);
    if (target.providerId === 'claude-code' && claudeCatalog()) {
      // The provider validates the selected ID; checking membership in only
      // its first page would reject a session selected from "load more".
      const own = connectionsOf(target.providerId).find(connection => connection.instance.id === target.sessionId);
      return selection(own ?? claudeCatalog(), target.sessionId);
    }
    // A plugin running inside the session itself is preferred over a general
    // provider that also lists it (its hooks add guarantees).
    const ordered = connectionsOf(target.providerId).sort((a, b) => (b.instance.id === target.sessionId) - (a.instance.id === target.sessionId));
    for (const connection of ordered) {
      if (canContinue && !canContinue()) throw new Error('本次共享已取消，请重新操作');
      const { sessions } = await listProviderSessions(connection).catch(() => ({ sessions: [] }));
      if (sessions.some(session => session.id === target.sessionId)) return selection(connection, target.sessionId);
    }
    throw new Error('这条会话已关闭，或它所在的 Desktop 插件没有连接，请刷新列表');
  };
  return base;
}
