// Private, owner-only source -> branch associations. These outlive share
// history, and never contain conversation content, grants or invite secrets.
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertPrivateFile, ensurePrivateDirectory } from './platform.mjs';
import { writeJson } from './runtime.mjs';
import { UUID, protocolError } from './host-protocol.mjs';
import { providerThread } from './host-sources.mjs';

const MAX_BYTES = 4 * 1024 * 1024;
const invalid = () => protocolError('fork_store', '无法安全读取或保存分支记录，请检查本机运行目录。');
const unconfirmed = () => protocolError('fork_unconfirmed', '分支创建结果待核对。请先在宿主中检查，重试只会查询原操作。');
const only = (entry, fields) => entry && typeof entry === 'object' && !Array.isArray(entry)
  && Object.keys(entry).every(key => fields.includes(key));

export function forkProvider(id) {
  if (typeof id !== 'string') return null;
  // Native UUIDs are canonical in both catalogs. Do not allow a differently
  // cased alias to acquire another lock or bypass the current association.
  if (UUID.test(id)) return id === id.toLowerCase() ? 'codex' : null;
  const target = providerThread(id);
  if (!target || !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/.test(target.sessionId)) return null;
  if (target.providerId === 'claude-code' && (!UUID.test(target.sessionId) || id !== id.toLowerCase())) return null;
  return target.providerId;
}

function validate(entries) {
  const targets = new Set(), operations = new Set();
  for (const [source, entry] of entries) {
    const provider = forkProvider(source);
    if (!provider || !only(entry, ['sourceId', 'threadId', 'previous', 'pending', 'method'])
      || entry.sourceId !== source || entry.method !== 'native' || (!entry.threadId && !entry.pending)
      || !Array.isArray(entry.previous) || entry.previous.length && !entry.threadId
      || entry.pending !== undefined && (!only(entry.pending, ['operationId', 'threadId'])
        || typeof entry.pending.operationId !== 'string' || !UUID.test(entry.pending.operationId)
        || operations.has(entry.pending.operationId))) throw invalid();
    if (entry.pending) operations.add(entry.pending.operationId);
    for (const id of [...entry.previous, entry.threadId, entry.pending?.threadId]) {
      if (id === undefined) continue;
      if (forkProvider(id) !== provider || id.toLowerCase() === source.toLowerCase() || targets.has(id.toLowerCase())) throw invalid();
      targets.add(id.toLowerCase());
    }
  }
}

// A native mutation is preceded by a durable intent, followed by the reported
// ID, then by promotion after the candidate can actually be opened and read.
// Losing any reply or write must not cause an automatic second fork.
export function createForkShares({ entries = [], persist = async () => {}, sourceFor } = {}) {
  let records = new Map(entries.map(record => [record.sourceId, record]));
  if (records.size !== entries.length) throw invalid();
  validate(records);
  let writes = Promise.resolve();
  const inFlight = new Map();
  const save = (source, entry) => {
    const work = writes.then(async () => {
      const next = new Map(records);
      if (entry) next.set(source, entry);
      else next.delete(source);
      validate(next);
      const payload = { version: 1, branches: [...next.values()] };
      // Match writeJson's exact format so every write can be reopened.
      if (Buffer.byteLength(JSON.stringify(payload, null, 2)) + 1 > MAX_BYTES) throw invalid();
      try { await persist(payload); } catch { throw invalid(); }
      records = next;
    });
    writes = work.catch(() => {});
    return work;
  };
  return {
    get: id => records.get(id),
    list: () => [...records.values()],
    owns: id => [...records.values()].some(item => item.threadId === id || item.pending?.threadId === id || item.previous.includes(id)),
    async status(source) {
      if (!sourceFor || !forkProvider(source)) return { status: 'unknown' };
      try { return await (await sourceFor(source)).status(); }
      catch { return { status: 'unavailable' }; }
    },
    // Serialize only this source, including the interval between verification
    // and invitation. Distinct sources can run concurrently.
    run(source, fn) {
      if (!forkProvider(source)) throw protocolError('invalid_fork', '请选择有效的原会话。');
      const work = (inFlight.get(source) ?? Promise.resolve()).then(() => fn(records.get(source)));
      const done = work.catch(() => {}).finally(() => { if (inFlight.get(source) === done) inFlight.delete(source); });
      inFlight.set(source, done);
      return work;
    },
    async resolve(source, current, { handle: selected, beforeCreate, conflicts } = {}) {
      const existing = records.get(source) ?? { sourceId: source, method: 'native', previous: [] };
      let pending = existing.pending, accepts;
      if (!pending?.threadId) {
        const handle = selected ?? await sourceFor(source);
        accepts = handle.accepts;
        const reconcile = !!pending;
        if (!reconcile) {
          const status = await handle.status();
          if (status.status !== 'native') throw protocolError(beforeCreate && status.reason === 'busy' ? 'fork_busy' : 'fork_unavailable',
            status.reason === 'busy' ? '请等待原会话本轮结束后重试。' : '当前无法使用原生 Fork，请检查宿主和插件。');
          if (!current()) throw protocolError('fork_cancelled', '本次共享已取消，请重新操作');
          pending = { operationId: randomUUID() };
          await save(source, { ...existing, pending });
        }
        let threadId;
        try {
          if (!reconcile && beforeCreate) {
            try { await beforeCreate(); }
            catch (error) { throw Object.assign(error, { outcome: 'notSubmitted' }); }
          }
          if (!current()) throw Object.assign(protocolError('fork_cancelled'), { outcome: 'notSubmitted' });
          threadId = await handle.create(pending.operationId, { reconcile });
        } catch (error) {
          if (!reconcile && ['notSubmitted', 'rejected'].includes(error.outcome)) {
            await save(source, existing.threadId ? existing : null);
            if (beforeCreate && (error.code === 'fork_busy' || error.apiFailure)) throw error;
            throw protocolError('fork_rejected', error.code === 'fork_busy' ? '请等待原会话本轮结束后重试。'
              : error.code === 'fork_empty' ? '原会话还没有可分叉的消息。' : '未能完成原生 Fork，请检查宿主和会话状态后重试。');
          }
          throw unconfirmed();
        }
        if (forkProvider(threadId) !== forkProvider(source) || records.has(threadId) || conflicts?.(threadId)
          || [...records.values()].some(item => item.threadId === threadId || item.pending?.threadId === threadId
            || item.previous.includes(threadId))) throw unconfirmed();
        pending = { operationId: pending.operationId, threadId };
        await save(source, { ...existing, pending });
      }
      const { threadId } = pending;
      return { threadId, async verify(session) {
        if (!session || session.closed || session.provider?.id !== forkProvider(threadId)
          || accepts && !accepts(session) || !session.supports('deliver.text')
          || session.sessionId !== (providerThread(threadId)?.sessionId ?? threadId)) throw protocolError('invalid_fork_result');
        const view = await session.read();
        if (session.closed || view.status === 'offline' || !view.turns.some(turn => turn.items.some(item =>
          item.type === 'message' && (item.text.trim() || item.attachments?.length)))
          || !current()) throw protocolError('fork_unverified');
        const previous = existing.threadId ? [...existing.previous, existing.threadId] : existing.previous;
        await save(source, { sourceId: source, method: 'native', threadId, previous });
      } };
    },
    async discard(source, operationId) {
      const entry = records.get(source);
      if (!entry?.pending || entry.pending.operationId !== operationId) throw protocolError('fork_stale', '分支状态已改变，请刷新后重试。');
      const { pending, ...original } = entry;
      await save(source, original.threadId ? original : null);
    },
    async close() { await Promise.all([...inFlight.values()]); await writes; },
  };
}

export async function openForkShares(runtimeDir, sourceFor, { api = false } = {}) {
  if (!runtimeDir) return createForkShares({ sourceFor });
  await ensurePrivateDirectory(runtimeDir);
  const file = path.join(runtimeDir, api ? 'api-forks.json' : 'share-forks.json');
  let entries;
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    await assertPrivateFile(file, await handle.stat(), { maxBytes: MAX_BYTES });
    const data = JSON.parse(await handle.readFile('utf8'));
    if (!only(data, ['version', 'branches']) || data.version !== 1 || !Array.isArray(data.branches)) throw invalid();
    entries = data.branches;
  } catch (error) { if (error.code !== 'ENOENT') throw invalid(); }
  finally { await handle?.close(); }
  return createForkShares({ entries, persist: data => writeJson(file, data), sourceFor });
}
