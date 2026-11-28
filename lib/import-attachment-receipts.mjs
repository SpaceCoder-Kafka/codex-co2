import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { assertPrivateFile, ensurePrivateDirectory, writePrivateFile } from './platform.mjs';
import { IMPORTED_ATTACHMENT_ROOT, importedAttachmentPath } from './attachment-paths.mjs';
import { localImageMime } from './thread-files.mjs';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const maxBytes = 256 * 1024;
const digest = (role, text) => createHash('sha256').update(JSON.stringify([role, text])).digest('hex');
const receiptDir = runtimeDir => path.join(runtimeDir, 'import-attachment-receipts');
const noAttachments = () => [];

export async function saveImportAttachmentReceipt(runtimeDir, threadId, workspace, messages, savedNames) {
  if (!savedNames.some(names => names.length)) return;
  const project = path.basename(workspace);
  const projects = path.join(runtimeDir, 'imported-projects');
  if (!uuid.test(threadId) || !uuid.test(project) || path.dirname(workspace) !== projects)
    throw new Error('Invalid import attachment receipt');
  const entries = new Map();
  for (const [index, names] of savedNames.entries()) {
    if (!names.length) continue;
    const { role, text } = messages[index], key = digest(role, text);
    entries.set(key, [...new Set([...(entries.get(key) ?? []), ...names])]);
  }
  const data = JSON.stringify({ version: 1, project, entries: [...entries] });
  if (Buffer.byteLength(data) > maxBytes) throw new Error('Import attachment receipt exceeds limit');
  const directory = receiptDir(runtimeDir);
  await ensurePrivateDirectory(directory);
  await writePrivateFile(path.join(directory, threadId.toLowerCase() + '.json'), data);
}

export async function importAttachmentLookup(runtimeDir, threadId) {
  if (!path.isAbsolute(runtimeDir ?? '') || path.basename(runtimeDir) !== '.coop' || !uuid.test(threadId)) return noAttachments;
  const directory = receiptDir(runtimeDir), file = path.join(directory, threadId.toLowerCase() + '.json');
  try {
    const canonical = await fs.realpath(runtimeDir);
    if (await fs.realpath(directory) !== path.join(canonical, 'import-attachment-receipts')
      || await fs.realpath(file) !== path.join(canonical, 'import-attachment-receipts', path.basename(file))) return noAttachments;
    const before = await assertPrivateFile(file, undefined, { maxBytes });
    const fd = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let data;
    try {
      const stat = await fd.stat(), bytes = Buffer.alloc(before.size + 1);
      if (stat.nlink !== 1 || stat.ino !== before.ino || stat.dev !== before.dev || stat.size !== before.size) return noAttachments;
      const { bytesRead } = await fd.read(bytes, 0, bytes.length, 0);
      if (bytesRead !== before.size) return noAttachments;
      data = JSON.parse(bytes.toString('utf8', 0, bytesRead));
    } finally { await fd.close(); }
    if (data?.version !== 1 || !uuid.test(data.project ?? '') || !Array.isArray(data.entries)) return noAttachments;
    const root = path.join(runtimeDir, 'imported-projects', data.project, 'attachments');
    const entries = new Map();
    for (const [key, names] of data.entries) {
      if (!/^[0-9a-f]{64}$/.test(key) || !Array.isArray(names)) return noAttachments;
      const parts = names.slice(0, 16).map(name => {
        if (typeof name !== 'string' || path.basename(name) !== name) return null;
        const target = path.join(root, name);
        if (!importedAttachmentPath(target, root)) return null;
        return { type: localImageMime(target) ? 'localImage' : 'localFile', path: target, [IMPORTED_ATTACHMENT_ROOT]: root };
      });
      if (parts.some(part => !part)) return noAttachments;
      entries.set(key, parts);
    }
    return (role, text) => entries.get(digest(role, text)) ?? [];
  } catch { return noAttachments; }
}
