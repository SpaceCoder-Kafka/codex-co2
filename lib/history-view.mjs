// A corrected or cleared reason must not reappear when the live window
// advances past its turn. Retire only the superseded part of this browser's
// in-memory history, never write to the native thread or an export.
export function reconcileHistoryNotices(recent, history) {
  if (!history?.notices?.length) return;
  const current = new Map((recent.notices ?? []).filter(n => n.turnId && !n.itemId).map(n => [n.turnId, n]));
  const visible = new Set(recent.items.map(item => item.turnId));
  const omitted = new Set(recent.omittedNotices);
  history.notices = history.notices.filter(old => {
    if (!old.turnId || !['failed', 'paused', 'interrupted'].includes(old.kind)) return false;
    const live = current.get(old.turnId);
    if (live) return old.kind === live.kind && old.text === live.text && old.retryAt === live.retryAt
      && old.truncated === live.truncated && old.ref === live.ref && (!old.ref || old.version === live.version);
    return !visible.has(old.turnId) || omitted.has(old.version?.slice(0, 32));
  });
}

// The same merge runs in the browser and on the host when it freezes the
// export. Only server-issued versions and positions cross the import boundary.
export function historyView(recent, history, { live = false } = {}) {
  if (!history || !recent.historyTruncated) return recent;
  if (live) reconcileHistoryNotices(recent, history);
  const dialogue = item => item.role !== 'activity';
  const first = recent.items.find(dialogue);
  const coverage = { historyId: history.id, historyTruncated: history.historyTruncated === true,
    historyDetailsOmitted: history.historyDetailsOmitted === true };
  // A series of zero-item failures can itself exhaust the preview budget.
  // A shared empty turn, never a title or timestamp, anchors that history.
  if (!recent.items.length && !history.items.length) {
    const empty = recent.notices?.find(n => n.empty);
    if (!empty || !history.notices?.some(n => n.empty && n.turnId === empty.turnId)) return recent;
    const known = new Map(recent.notices.filter(n => n.empty).map(n => [n.turnId, n]));
    const notices = [];
    for (const old of history.notices) {
      if (!old.empty) continue;
      notices.push(known.get(old.turnId) ?? old);
      known.delete(old.turnId);
    }
    notices.push(...known.values(), ...recent.notices.filter(n => !n.empty));
    return { ...recent, ...coverage, notices };
  }
  const anchor = first && history.items.findIndex(item => item.id === first.id && item.role === first.role);
  if (anchor == null || anchor < 0) return recent;
  const original = history.items[anchor];
  // The oldest visible message may be only its last few characters. Never
  // graft an unrelated or edited prefix onto a newer version of a message.
  const restore = original.text.length > first.text.length && original.text.endsWith(first.text);
  if (!restore && first.text !== original.text && !first.text.startsWith(original.text)) return recent;
  const byId = new Map(recent.items.map(item => [item.id, item]));
  const last = history.items.findLastIndex(item => byId.has(item.id));
  const items = [];
  for (let i = 0; i < history.items.length; i++) {
    const old = history.items[i];
    const current = byId.get(old.id);
    if (current) {
      items.push(current === first && restore ? old : current);
      byId.delete(old.id);
    } else if (i < anchor || (i < last && !dialogue(old))) {
      items.push(old);
    }
  }
  items.push(...byId.values());
  let notices = recent.notices;
  if (history.notices?.length) {
    const current = new Set([...recent.items, ...(recent.notices ?? [])].map(i => i.turnId));
    const earlier = new Set(history.items.slice(0, anchor).map(i => i.turnId));
    const omitted = new Set(recent.omittedNotices);
    const restored = history.notices.filter(n => n.turnId && ['failed', 'interrupted', 'paused'].includes(n.kind)
      && (omitted.has(n.version?.slice(0, 32)) || !current.has(n.turnId)
        && (n.empty ? n.beforeTurnId && (earlier.has(n.beforeTurnId) || n.beforeTurnId === first.turnId) : earlier.has(n.turnId))));
    if (restored.length) notices = [...restored, ...(notices ?? [])];
  }
  return { ...recent, items, ...(notices && { notices }), ...coverage };
}
