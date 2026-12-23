// The same merge runs in the browser and on the host when it freezes the
// export. Only server-issued versions and positions cross the import boundary.
export function historyView(recent, history) {
  if (!history || !recent.historyTruncated) return recent;
  const dialogue = item => item.role !== 'activity';
  const first = recent.items.find(dialogue);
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
  return { ...recent, items, historyId: history.id, historyTruncated: history.historyTruncated === true,
    historyDetailsOmitted: history.historyDetailsOmitted === true };
}
