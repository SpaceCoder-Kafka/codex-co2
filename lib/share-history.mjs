import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { writeJson } from './runtime.mjs';
import { assertPrivateFile } from './platform.mjs';

const clean = value => {
  if (!value || typeof value.threadId !== 'string' || !value.threadId || value.threadId.length > 100
    || typeof value.title !== 'string' || value.title.length > 300
    || typeof value.ownerName !== 'string' || value.ownerName.length > 80
    || typeof value.requireApproval !== 'boolean' || !Number.isSafeInteger(value.lastSharedAt)) return null;
  // Deliberately exclude all tokens, origins, guests, messages and transcript data.
  return { threadId: value.threadId, title: value.title, ownerName: value.ownerName,
    requireApproval: value.requireApproval, lastSharedAt: value.lastSharedAt,
    ...(typeof value.intranetOnly === 'boolean' && { intranetOnly: value.intranetOnly }),
    ...(value.intranetOnly === false && value.localOnly === true && { localOnly: true }) };
};

export async function openShareHistory(file) {
  let records = [], lastIntranetOnly;
  try {
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      await assertPrivateFile(file, stat, { maxBytes: 128 * 1024 });
      const data = JSON.parse(await handle.readFile('utf8'));
      if (data.version !== 1 || !Array.isArray(data.entries)) throw new Error('分享历史格式不兼容');
      records = data.entries.map(clean).filter(Boolean).slice(0, 50);
      if (typeof data.lastIntranetOnly === 'boolean') lastIntranetOnly = data.lastIntranetOnly;
    } finally { await handle.close(); }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  let writes = Promise.resolve();
  let failed = false;
  const save = () => {
    const data = { version: 1, entries: records, lastIntranetOnly };
    writes = writes.catch(() => {}).then(() => writeJson(file, data)).then(() => { failed = false; }, () => { failed = true; });
  };
  return {
    list: () => records.map(record => ({ ...record })),
    get lastIntranetOnly() { return lastIntranetOnly; },
    // Preserve the original default before an address check writes the LAN
    // configuration. On upgrade an existing LAN-only preference stays private.
    preserveDefault(intranetOnly) {
      if (lastIntranetOnly !== undefined) return;
      lastIntranetOnly = intranetOnly;
      save();
    },
    remember(value, { explicit = false } = {}) {
      const entry = clean(value);
      if (!entry) return;
      // Keep independent re-share options. A first explicit choice replaces
      // legacy history whose original transport is unknown.
      records = [entry, ...records.filter(record => record.threadId !== entry.threadId
        || (record.intranetOnly !== undefined && record.intranetOnly !== entry.intranetOnly))].slice(0, 50);
      // Title edits and automatic LAN restarts must not change the next choice.
      if (explicit && typeof entry.intranetOnly === 'boolean') lastIntranetOnly = entry.intranetOnly;
      save();
    },
    get failed() { return failed; },
    flush: () => writes,
  };
}
