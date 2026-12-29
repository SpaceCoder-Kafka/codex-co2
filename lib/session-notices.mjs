import { createHmac } from 'node:crypto';
import { pageText, validRange } from './message-pages.mjs';

const digest = (key, fields) => createHmac('sha256', key).update(JSON.stringify(fields)).digest('hex');
export const roomTurnId = (key, id) => digest(key, ['turn', id]);

// Only sanitized, negotiated display fields reach this projection. Keep page
// bodies in the current in-memory view, never on a message or activity stub.
export function projectNotices(view, key, history) {
  const previews = [], pages = new Map();
  function add(notice, scope) {
    if (!notice || history && ['retrying', 'waitingForInput'].includes(notice.kind)) return;
    const preview = { ...notice, ...scope };
    if (notice.text) {
      preview.text = pageText(notice.text, 0, 360, 1100);
      if (preview.text.length < notice.text.length) {
        preview.ref = digest(key, ['notice', preview.turnId, preview.itemId, notice.kind]);
        preview.version = digest(key, [preview.ref, notice.text, notice.retryAt, notice.truncated]);
        preview.totalChars = notice.text.length;
        pages.set(preview.ref, { text: notice.text, version: preview.version });
      }
    }
    previews.push(preview);
    return preview;
  }
  const pending = [];
  for (const turn of view.turns) {
    const turnId = roomTurnId(key, turn.id);
    if (turn.items.length) {
      for (const earlier of pending) earlier.beforeTurnId = turnId;
      pending.length = 0;
      if (!history) for (const item of turn.items) {
        if (item.tool?.error) add({ kind: 'tool', text: item.tool.error,
          ...(item.truncated && { truncated: true }) }, { turnId, itemId: item.id });
      }
    }
    if (turn.notice) {
      const preview = add(turn.notice, { turnId, ...(!turn.items.length && { empty: true }) });
      if (preview?.empty) pending.push(preview);
    }
  }
  if (history) {
    for (const n of previews) n.version ??= digest(key, ['history', n]);
  } else add(view.notice);
  return { previews, pages };
}

export function noticePage(pages, { ref, version, offset, limit }) {
  const body = pages?.get(ref);
  if (!body || body.version !== version || !validRange(offset, limit)) return null;
  const text = pageText(body.text, offset, limit);
  return text === null ? null : { ref, version, offset, text, totalChars: body.text.length };
}

// Prefer the newest turn and live state. Bound metadata before the normal
// 48 KiB snapshot fit, even for thousands of failed tools in a single turn.
export function withNotices(snapshot, notices, key) {
  if (!notices?.length || snapshot.status === 'offline') return snapshot;
  const kept = new Set(), omitted = [];
  let budget = 6 * 1024;
  // The browser already gets tool errors inside the detail card. These
  // Agent-only previews must never evict the reason for a whole turn.
  for (const tools of [false, true]) {
    for (let i = notices.length - 1; i >= 0; i--) {
      const n = notices[i];
      if ((n.kind === 'tool') !== tools) continue;
      const size = Buffer.byteLength(JSON.stringify(n)) + 1;
      if (size <= budget) {
        kept.add(n);
        budget -= size;
      } else if (!tools && omitted.length < 128) {
        // A history read may restore this exact version even when its
        // message is already visible. Absence alone is never authorization.
        omitted.push((n.version ?? digest(key, ['history', n])).slice(0, 32));
      }
    }
  }
  return { ...snapshot, notices: notices.filter(n => kept.has(n)),
    ...(omitted.length && { omittedNotices: omitted }),
    ...(kept.size < notices.length && { historyTruncated: true }) };
}

export function visibleNotices(notices, items, agent = false) {
  if (!notices?.length) return [];
  const turns = new Set(items.map(i => i.turnId));
  const tools = agent && new Set(items.filter(i => i.role === 'activity').map(i => i.id));
  return notices.filter(n => n.kind === 'tool' ? tools && tools.has(n.itemId)
    : n.empty ? !n.beforeTurnId || turns.has(n.beforeTurnId)
    : !n.turnId || turns.has(n.turnId));
}
