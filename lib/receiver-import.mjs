import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { materializeImportAttachments } from './import-attachments.mjs';
import { saveImportAttachmentReceipt } from './import-attachment-receipts.mjs';
import { validateImportManifest, validateImportSnapshot } from './import-handoff.mjs';
import { createPrivateDirectory, ensurePrivateDirectory } from './platform.mjs';
import { importMethods, validateSessionImport, validateImportedSession, protocolError } from './host-protocol.mjs';
import { CODEX_IMPORT, codexImportHandlers, codexImportUnavailable } from './codex-import.mjs';

const fragmentStart = '【Co² 自动生成的导入说明】这段可见历史从助手回复开始。';

// Receiver-only providers don't need an attached Desktop or a fake session
// catalog. They implement the same three gated methods as a connected plugin.
export function localImportTarget({ id, name, level }, handlers) {
  const methods = importMethods(handlers, () => level === 'full' || level === 'partial');
  return { id, name, request(method, params = {}) {
    if (!Object.hasOwn(methods, method)) throw protocolError('method_not_found');
    return methods[method](params);
  } };
}

export async function createImportedSession({ snapshot, runtimeDir, fetchAsset }, target) {
  const data = snapshot?.version === 2 ? validateImportManifest(snapshot) : validateImportSnapshot(snapshot);
  if (!path.isAbsolute(runtimeDir)) throw protocolError('invalid_runtime_directory');
  await ensurePrivateDirectory(runtimeDir);
  const projects = path.join(runtimeDir, 'imported-projects'), importId = randomUUID();
  await ensurePrivateDirectory(projects);
  const workspace = path.join(projects, importId);
  // Exclusive creation precedes every cleanup path. An existing directory
  // never belongs to this request, even on a UUID collision.
  await createPrivateDirectory(workspace);
  let keep = false;
  try {
    const { messages, summary, savedNames } = data.version === 2
      ? await materializeImportAttachments(data, workspace, fetchAsset)
      : { messages: [...data.messages] };
    // Native turn-based importers need a user message to open the first
    // turn. Keep every original message, even a leading assistant fragment.
    if (messages[0].role === 'assistant') {
      messages.unshift({ role: 'user', text: fragmentStart });
      savedNames?.unshift([]);
    }
    const name = data.title.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim() || 'Co² 共享会话';
    const title = [...name].slice(0, 160).join('') + (data.truncated ? '（可见片段）' : '');
    const input = validateSessionImport({ importId, title, truncated: data.truncated, messages });
    let result;
    try {
      keep = true;
      result = validateImportedSession(await target.request('sessions/import', input));
      if (result.importId !== importId) throw protocolError('invalid_import_result');
    } catch (error) {
      keep = error.outcome !== 'notSubmitted';
      if (keep) error.outcome = 'unknown';
      throw error;
    }
    if (savedNames && target.id === 'codex') {
      try { await saveImportAttachmentReceipt(runtimeDir, result.sessionId, workspace, messages, savedNames); }
      catch {
        // The worker already verified every message, including the local
        // links. A missing receipt only disables re-sharing those originals.
        summary.reshareUnavailable = true;
      }
    }
    return { ...result, title, ...(summary ? { attachments: summary } : {}) };
  } finally {
    if (!keep) await fs.rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

// Compatibility entry point for legacy receiver shells and the pinned CLI
// integration. An invitation cannot choose an import target.
export async function importReceiverSnapshot(options, local = {}) {
  const target = localImportTarget(CODEX_IMPORT, codexImportHandlers(options.runtimeDir, local));
  if (!(await target.request('sessions/importStatus')).available) throw codexImportUnavailable();
  const { sessionId, attachments } = await createImportedSession(options, target);
  return { threadId: sessionId, ...(attachments ? { attachments } : {}) };
}
