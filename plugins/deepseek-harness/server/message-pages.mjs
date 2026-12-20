// Offsets use UTF-16 code units, like co2_read's existing max_chars. Only
// message text already projected for this share may be passed to these helpers.
import { createHash } from 'node:crypto';

export const MAX_PAGE_CHARS = 20000;
export const canPage = snapshot => Array.isArray(snapshot?.capabilities) && snapshot.capabilities.includes('message-pages');
export const dialogue = item => item?.role === 'user' || item?.role === 'assistant';
export const messageVersion = item => createHash('sha256').update(JSON.stringify([item.id, item.role, item.text])).digest('hex');
export const validRange = (offset, limit) => Number.isSafeInteger(offset) && offset >= 0 &&
  Number.isSafeInteger(limit) && limit >= 2 && limit <= MAX_PAGE_CHARS;

function insidePair(text, at) {
  return at > 0 && at < text.length && /[\uD800-\uDBFF]/.test(text[at - 1]) && /[\uDC00-\uDFFF]/.test(text[at]);
}

// Even all-control-character JSON must fit after encryption and base64 in
// the existing 96 KiB frame. Return the actual next offset, never a guess.
export function pageText(text, offset, limit, byteBudget = 48 * 1024) {
  if (offset > text.length || insidePair(text, offset)) return null;
  let end = Math.min(offset + limit, text.length);
  while (end > offset && Buffer.byteLength(JSON.stringify(text.slice(offset, end))) > byteBudget) {
    end = offset + Math.floor((end - offset) / 2);
  }
  if (insidePair(text, end)) end--;
  return text.slice(offset, end);
}
