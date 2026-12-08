import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CO2_PEER_FROM } from './claude-code-transcript.mjs';

// Hook commands of the co2 Claude Code plugin. Each reads the hook's JSON from
// stdin. They never approve anything:
// - permission-request records that a permission dialog is waiting, so the
//   sharer's Co² can tell collaborators; the dialog itself is left untouched.
// - pre-tool-use denies a SendMessage made while answering a message that Co²
//   relayed. The answer belongs in this session, where the sender sees it.

const TAIL_BYTES = 256 * 1024;
export const FORWARD_DENIED = '这条消息经 Co² 共享会话转来，回答请直接写在本会话中，对方会在共享页上看到；不要用 SendMessage 回复或转发给其他会话。';

async function tailLines(file) {
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, TAIL_BYTES), buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer.toString('utf8').split('\n');
  } finally { await handle.close(); }
}

// The latest prompt of the current turn: a typed or relayed message, or one
// absorbed mid-turn. Tool results and metadata are skipped.
export async function latestPromptOrigin(transcriptPath) {
  const lines = await tailLines(transcriptPath);
  for (let i = lines.length - 1; i >= 0; i--) {
    let entry;
    try { entry = JSON.parse(lines[i]); } catch { continue; }
    if (entry?.isSidechain === true) continue;
    if (entry?.type === 'attachment' && entry.attachment?.type === 'queued_command') return entry.attachment.origin ?? null;
    if (entry?.type !== 'user') continue;
    const content = entry.message?.content;
    if (Array.isArray(content) && content.some(part => part?.type === 'tool_result')) continue;
    if (['peer', 'human'].includes(entry.origin?.kind)) return entry.origin;
  }
  return null;
}

export async function runHook(command, input, env = process.env) {
  if (command === 'permission-request') {
    const dir = env.CLAUDE_PLUGIN_DATA ? path.join(env.CLAUDE_PLUGIN_DATA, 'approval') : null;
    if (!dir || typeof input?.session_id !== 'string' || !/^[A-Za-z0-9-]{1,100}$/.test(input.session_id)) return null;
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${input.session_id}.json`), temporary = `${file}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, JSON.stringify({ pendingAt: Date.now() }), { mode: 0o600 });
    await fs.rename(temporary, file);
    return null; // No decision: the dialog stays with the sharer.
  }
  if (command === 'pre-tool-use') {
    if (input?.tool_name !== 'SendMessage' || typeof input.transcript_path !== 'string') return null;
    const origin = await latestPromptOrigin(input.transcript_path).catch(() => null);
    if (origin?.kind !== 'peer' || origin.from !== CO2_PEER_FROM) return null;
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: FORWARD_DENIED } };
  }
  return null;
}

export async function main(argv = process.argv, stdin = process.stdin, stdout = process.stdout) {
  let text = '';
  for await (const chunk of stdin) { text += chunk; if (text.length > 1024 * 1024) break; }
  let input = null;
  try { input = JSON.parse(text); } catch {}
  // A hook failure must never block the session; stay silent on errors.
  const result = await runHook(argv[2], input).catch(() => null);
  if (result) stdout.write(JSON.stringify(result));
}
