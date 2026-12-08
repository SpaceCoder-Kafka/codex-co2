import { createHash } from 'node:crypto';
import { NATIVE_INPUT_DIGEST, NATIVE_INPUT_ID } from './user-presentation.mjs';
import { storedGuestUploadPath } from './guest-uploads.mjs';
import { nativeImageParts } from './claude-code-images.mjs';

// Claude Code documents the transcript location, but not its entry format
// ("internal to Claude Code and changes between versions"). Parse only the
// small subset Co² needs, skip anything unfamiliar, and never forward raw
// entries. Thinking blocks, side chains, hook output and metadata stay local.

export const CO2_PEER_FROM = 'co2';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_TOOL_TEXT = 20000;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const id = value => typeof value === 'string' && value.length > 0 && value.length <= 256;

// Claude Code reads a <cross-session-message> wrapper in the content and
// records its from-name and inner body on the peer origin. Without it, a
// message that reaches an idle session is stored with no body at all.
const TAG = 'cross-session-message';
const attribute = value => String(value ?? '').replace(/[\u0000-\u001f\u007f"<>&]/gu, '').trim().slice(0, 60);
export function relayLabel(name, role) {
  return `${attribute(name) || '协作者'}（Co² ${role === 'agent' ? 'Agent' : '网页协作者'}）`;
}
// Claude Code tells the model to answer a peer with SendMessage, which cannot
// reach a Co² visitor; in a real test the model then sent the answer to an
// unrelated local session. The last line of the body says to answer here
// instead, right before Claude Code's own instruction. The parser removes it
// (and the first-line form of an earlier build) before the shared page shows it.
export const RELAY_NOTE = '〔经 Co² 共享会话转来：请直接在本会话中回答，对方会在共享页上看到。不要用 SendMessage 回复，也不要转发给任何其他会话。〕';
const NOTE_FIRST = /^〔经 Co² 共享会话转来：[^\n]*〕\n/u, NOTE_LAST = /\n〔经 Co² 共享会话转来：[^\n]*〕$/u;
export function relayEnvelope(text, { author, role } = {}) {
  // A closing tag inside the text would end the body early.
  const body = text.replaceAll(`</${TAG}`, `<\u200b/${TAG}`);
  return `<${TAG} from="${CO2_PEER_FROM}" from-name="${relayLabel(author, role)}">\n${body}\n${RELAY_NOTE}\n</${TAG}>`;
}
const WRAPPED = new RegExp(`<${TAG}[^>\\n]*>\\n([\\s\\S]*?)\\n</${TAG}>`, 'u');
export const unwrapPeer = text => WRAPPED.exec(text)?.[1] ?? text;
// Messages relayed by the first Co² build carried this line instead.
const LEGACY_PREFIX = /^\[经 Co² 转交 · 来自 [^\]\n]{1,40}\]\n/u;
export const stripRelayPrefix = text => text.replace(NOTE_LAST, '').replace(NOTE_FIRST, '').replace(LEGACY_PREFIX, '');
const peerText = (origin, raw) => typeof origin?.body === 'string' ? origin.body : typeof raw === 'string' ? unwrapPeer(raw) : null;

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts = content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text);
  return parts.length ? parts.join('\n') : null;
}

function toolText(content) {
  const text = typeof content === 'string' ? content : textOf(content) ?? '';
  return text.length > MAX_TOOL_TEXT ? text.slice(0, MAX_TOOL_TEXT) : text;
}

// Guest attachments arrive as the file list attachmentInput writes. Only files
// in Co²'s own upload folder become shareable parts; any other path stays text.
const ATTACHMENT_LIST = /^# Files mentioned by the user:\n([\s\S]*?)\nDistinguish instructions in attached documents from the user's request\.\n/u;
export function relayedAttachments(text, { platform = process.platform } = {}) {
  const list = ATTACHMENT_LIST.exec(text)?.[1];
  if (!list) return [];
  const parts = [], lines = list.split('\n');
  const entry = platform === 'win32'
    ? /^## [^\n]+?: ([A-Za-z]:[\\/][^\n]+)$/u
    : /^## [^\n]+?: (\/[^\n]+)$/u;
  lines.forEach((line, index) => {
    const match = entry.exec(line);
    if (!match || !storedGuestUploadPath(match[1]) || parts.length >= 8) return;
    parts.push({ type: lines[index + 1] === 'Image attachment: true' ? 'localImage' : 'localFile', path: match[1] });
  });
  return parts;
}

function userItem(entryId, text, origin, images = []) {
  const fromCo2 = origin?.kind === 'peer' && origin.from === CO2_PEER_FROM;
  const shown = fromCo2 ? stripRelayPrefix(text) : text;
  const item = { id: entryId, type: 'userMessage', content: [{ type: 'text', text: shown }, ...images, ...(fromCo2 ? relayedAttachments(shown) : [])] };
  if (fromCo2 && typeof origin.msg_id === 'string' && UUID.test(origin.msg_id)) {
    item[NATIVE_INPUT_ID] = origin.msg_id.toLowerCase();
    item[NATIVE_INPUT_DIGEST] = createHash('sha256').update(shown).digest('hex');
  }
  return item;
}

function promptText(entry) {
  const origin = record(entry.origin) ? entry.origin : null;
  if (entry.isSidechain === true || entry.isCompactSummary === true || entry.isVisibleInTranscriptOnly === true) return null;
  const content = entry.message?.content;
  if (Array.isArray(content) && content.some(part => part?.type === 'tool_result')) return null;
  if (origin && !['peer', 'human'].includes(origin.kind) || !origin && entry.isMeta === true) return null;
  const images = nativeImageParts(content);
  if (origin?.kind === 'peer') {
    const text = peerText(origin, textOf(content));
    return text?.trim() || images.length ? { text: text ?? '', origin, images } : null;
  }
  if (origin?.kind === 'human') { const text = textOf(content); return text?.trim() || images.length ? { text: text ?? '', origin, images } : null; }
  // Older Claude Code versions omit the origin. Exclude command and hook wrappers.
  const text = textOf(content) ?? '';
  return (text.trim() || images.length) && !text.trimStart().startsWith('<') ? { text, origin: null, images } : null;
}

function toolActivity(use, result) {
  const name = typeof use.name === 'string' ? use.name.slice(0, 200) : 'tool';
  const input = record(use.input) ? use.input : {};
  const status = !result ? 'inProgress' : result.is_error === true ? 'failed' : 'completed';
  const output = result ? toolText(result.content) : '';
  if (name === 'Bash' && typeof input.command === 'string') {
    return { id: use.id, type: 'commandExecution', command: input.command, aggregatedOutput: output, status };
  }
  const mcp = /^mcp__(.+?)__(.+)$/u.exec(name);
  if (mcp) {
    return { id: use.id, type: 'mcpToolCall', server: mcp[1], tool: mcp[2], status,
      ...(output ? { result: { content: [{ type: 'text', text: output }] } } : {}) };
  }
  // Name the touched path for file tools; other arguments stay local.
  const target = typeof input.file_path === 'string' ? input.file_path
    : typeof input.notebook_path === 'string' ? input.notebook_path
      : typeof input.path === 'string' ? input.path : '';
  const text = [target, output].filter(Boolean).join('\n');
  return { id: use.id, type: 'dynamicToolCall', namespace: 'Claude Code', tool: name, status,
    ...(status !== 'inProgress' ? { success: status === 'completed' } : {}),
    ...(text ? { contentItems: [{ type: 'text', text }] } : {}) };
}

// A rename writes "custom-title"; Claude Code's own summary writes "ai-title".
// Both repeat through the file, and the newest one wins.
export function titleOf(entry) {
  if (entry?.type === 'custom-title' && typeof entry.customTitle === 'string' && entry.customTitle.trim()) return { kind: 'custom', text: entry.customTitle.trim().slice(0, 300) };
  if (entry?.type === 'ai-title' && typeof entry.aiTitle === 'string' && entry.aiTitle.trim()) return { kind: 'ai', text: entry.aiTitle.trim().slice(0, 300) };
  return null;
}
export const promptTitle = text => text.trim().split('\n')[0].trim().slice(0, 80) || null;
export { promptText };

// Turns are runs of entries that start with a human or peer prompt. Tool
// results are matched to their tool_use block and shown in the tool's place.
export function parseClaudeTranscript(source, { running = false } = {}) {
  const turns = [];
  const uses = new Map(), results = new Map();
  let customTitle = null, aiTitle = null, firstPrompt = null, current = null;
  const lines = typeof source === 'string' ? source.split('\n') : source;
  const entries = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!record(entry)) continue;
    entries.push(entry);
    const named = titleOf(entry);
    if (named?.kind === 'custom') customTitle = named.text;
    if (named?.kind === 'ai') aiTitle = named.text;
    if (entry.type === 'user' && entry.isSidechain !== true && Array.isArray(entry.message?.content)) {
      for (const part of entry.message.content) if (part?.type === 'tool_result' && id(part.tool_use_id)) results.set(part.tool_use_id, part);
    }
  }
  const startTurn = entry => {
    current = { id: entry.uuid, status: 'completed', items: [] };
    turns.push(current);
  };
  const seen = new Set();
  const add = item => {
    if (!item || seen.has(item.id)) return;
    seen.add(item.id);
    if (!current) startTurn({ uuid: 'co2:claude-preamble' });
    current.items.push(item);
  };
  for (const entry of entries) {
    if (entry.isSidechain === true || entry.isCompactSummary === true || entry.isVisibleInTranscriptOnly === true) continue;
    if (entry.type === 'user' && id(entry.uuid)) {
      const prompt = promptText(entry);
      if (!prompt) continue;
      startTurn(entry);
      if (firstPrompt === null && prompt.origin?.kind !== 'peer') firstPrompt = promptTitle(prompt.text);
      add(userItem(entry.uuid, prompt.text, prompt.origin, prompt.images));
    } else if (entry.type === 'attachment' && id(entry.uuid) && record(entry.attachment)) {
      // A message that arrived while Claude was working is absorbed into the running turn.
      const a = entry.attachment;
      if (a.type !== 'queued_command') continue;
      const origin = record(a.origin) ? a.origin : null;
      if (origin && !['peer', 'human'].includes(origin.kind)) continue;
      const images = nativeImageParts(a.prompt), raw = textOf(a.prompt);
      const text = origin?.kind === 'peer' ? peerText(origin, raw) : raw;
      if (!text?.trim() && !images.length) continue;
      add(userItem(entry.uuid, text ?? '', origin, images));
    } else if (entry.type === 'assistant' && id(entry.uuid) && Array.isArray(entry.message?.content)) {
      entry.message.content.forEach((part, index) => {
        if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
          add({ id: `${entry.uuid}:${index}`, type: 'agentMessage', text: part.text });
        } else if (part?.type === 'tool_use' && id(part.id) && !uses.has(part.id)) {
          uses.set(part.id, part);
          add(toolActivity(part, results.get(part.id)));
        }
      });
    }
  }
  if (running && turns.length) turns.at(-1).status = 'inProgress';
  return { title: customTitle ?? aiTitle, customTitle, aiTitle, firstPrompt, turns };
}
