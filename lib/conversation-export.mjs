import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { HostedThread } from './hosted-thread.mjs';
import { activityDetail } from './thread-activities.mjs';
import { importManifestFromGuestView } from './import-handoff.mjs';
import { importReceiverSnapshot } from './receiver-import.mjs';
import { allowsAttachment, DEFAULT_EXPORT_POLICY, fileDestination } from './export-policy.mjs';

const changed = () => new Error('内容已变化，请刷新后重新确认选择。');
const tooLarge = () => new Error('导入清单超过 64 KiB，请减少勾选或改为导出文件。');

export function exportableOriginal(snapshot, policy, id, image) {
  return snapshot.items.some(item => (image ? item.images : item.files)?.some(ref =>
    ref.id === id && !ref.url && allowsAttachment(policy, ref, image)));
}

// The caller supplies positions in an immutable, authorized view, never text,
// attachment paths, activity payloads or a replacement conversation.
export async function selectedManifest(snapshot, selection, detail, policy = DEFAULT_EXPORT_POLICY) {
  if (!policy.formats.includes('agent')) throw changed();
  const { indices, title } = selection;
  if (!Array.isArray(indices) || !indices.length || typeof title !== 'string' || !title.trim() || title.length > 160) throw changed();
  const items = [];
  let size = 0, last = -1;
  for (const i of indices) {
    if (!Number.isSafeInteger(i) || i <= last || i >= snapshot.items.length) throw changed();
    last = i;
    let item = snapshot.items[i];
    if (item.role === 'activity') {
      const data = await detail(item);
      const body = JSON.stringify(data, null, 2);
      const fence = '~'.repeat([...body.matchAll(/~{3,}/g)].reduce((n, m) => Math.max(n, m[0].length + 1), 3));
      item = { role: 'assistant', text: ['【Co² 历史执行记录 · ' + item.kind + '】', fence + 'json', body, fence].join('\n') };
    }
    size += Buffer.byteLength(item.text);
    if (size > 65536) throw tooLarge();
    items.push(item);
  }
  const result = importManifestFromGuestView({ ...snapshot, title, items }, { selected: true, policy });
  if (result.messages.length !== items.length) throw changed();
  return result;
}

export function openImportedThread(id) {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) return Promise.resolve(false);
  const url = 'codex://threads/' + id;
  return new Promise(resolve => {
    const windows = process.platform === 'win32';
    execFile(windows ? 'explorer.exe' : '/usr/bin/open', [url], { windowsHide: true }, error => resolve(!error));
  });
}

// One controller per authenticated manager connection. Sessions borrowed
// from a room must never be closed by the picker.
export function ownerExporter({ acquire, send, runtimeDir, getExportPolicy = () => DEFAULT_EXPORT_POLICY, receive = importReceiverSnapshot, open = openImportedThread }) {
  let current, busy = false, disposed = false, closePending = false;
  function release() {
    const old = current;
    current = null;
    if (!old) return;
    old.session.off('changed', old.changed);
    old.session.off('closed', old.changed);
    old.release();
  }
  async function read(threadId) {
    const policy = getExportPolicy();
    if (!policy.formats.length) throw changed();
    if (current?.threadId !== threadId || current.session.closed) {
      release();
      const lease = await acquire(threadId);
      if (disposed || closePending) { lease.release(); throw changed(); }
      const notify = () => send({ type: 'export-change', version: current?.snapshot?.version });
      current = { ...lease, threadId, changed: notify };
      lease.session.on('changed', notify);
      lease.session.on('closed', notify);
    }
    const { session } = current;
    const view = await session.readExport();
    if (disposed || closePending || session.closed || view.status === 'offline' || policy !== getExportPolicy()) throw changed();
    const thread = current.thread ?? new HostedThread({ session, threadId });
    const snapshot = thread.exportSnapshot(view);
    snapshot.version = randomUUID();
    current.policy = policy;
    current.snapshot = snapshot;
    current.thread = thread;
    return snapshot;
  }
  async function request(m) {
    if (m.type === 'export-open') return read(m.threadId);
    if (m.type === 'export-close') { release(); return {}; }
    if (!current || current.snapshot?.version !== m.version || current.session.closed || current.policy !== getExportPolicy()) throw changed();
    const { thread, snapshot, policy } = current;
    if (m.type === 'export-authorize') {
      if (!fileDestination(policy, m.format)) throw changed();
      return {};
    }
    if (m.type === 'export-image' || m.type === 'export-file') {
      const image = m.type === 'export-image';
      // Resolve only original handles from this version's private projection.
      // Older pickers didn't specify the format when requesting images.
      if (Object.keys(m).some(k => !['type', 'request', 'version', 'id', 'format'].includes(k))
        || !(m.format === undefined ? fileDestination(policy, 'md') && fileDestination(policy, 'html') : fileDestination(policy, m.format))
        || !exportableOriginal(snapshot, policy, m.id, image)) throw changed();
      if (image) {
        const { bytes, mime } = await thread.readImage(m.id);
        return 'data:' + mime + ';base64,' + bytes.toString('base64');
      }
      const { bytes } = await thread.readFile(m.id, { representation: 'original' });
      return bytes.toString('base64');
    }
    if (m.type === 'export-detail') {
      const item = snapshot.items[m.index];
      if (item?.role !== 'activity') throw changed();
      return JSON.parse(activityDetail(item).bytes);
    }
    if (m.type !== 'export-import' || m.confirmed !== true || !runtimeDir) throw changed();
    const manifest = await selectedManifest(snapshot, m, item => JSON.parse(activityDetail(item).bytes), policy);
    if (disposed || closePending || current.session.closed || policy !== getExportPolicy()) throw changed();
    const result = await receive({ snapshot: manifest, runtimeDir, fetchAsset: async ref => {
      if (disposed || closePending || policy !== getExportPolicy() || ref.unavailable || ref.remoteUrl) throw changed();
      return (await (ref.kind === 'image' ? thread.readImage(ref.id) : thread.readFile(ref.id, { representation: 'original' }))).bytes;
    } });
    return { opened: await open(result.threadId), attachments: result.attachments };
  }
  return {
    close() { disposed = true; if (!busy) release(); },
    async handle(m) {
      const reply = data => send({ type: 'export-result', request: m.request, ...data });
      if (busy && m.type === 'export-close') {
        closePending = true;
        return reply({ done: true, chunk: '{}' });
      }
      if (busy) return reply({ error: '请等待当前导出步骤完成。' });
      busy = true;
      try {
        const json = JSON.stringify(await request(m));
        for (let offset = 0; !disposed && offset < json.length; offset += 32768) {
          if (closePending || current && current.policy !== getExportPolicy()) throw changed();
          const chunk = json.slice(offset, offset + 32768);
          await reply({ chunk, done: offset + chunk.length === json.length });
        }
      } catch (error) {
        if (m.type === 'export-open') release();
        const message = error.code === 'IMPORT_TOO_LARGE' ? tooLarge().message
          : error.safeMessage || (/^(内容已变化|导入清单超过)/.test(error.message) ? error.message : '操作失败，请检查会话连接及所选内容后重试。');
        if (!disposed) await reply({ error: message });
      } finally {
        busy = false;
        if (disposed || closePending) release();
        closePending = false;
      }
    },
  };
}
