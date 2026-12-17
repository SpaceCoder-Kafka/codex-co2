import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { writeJson } from './runtime.mjs';
import { assertPrivateFile } from './platform.mjs';

export const DEFAULT_SHARE_LIMIT = 10;
export const validShareLimit = value => value === null || (Number.isSafeInteger(value) && value > 0);
export const DEFAULT_MESSAGE_APPROVAL = Object.freeze({ visitor: false, agent: true });
const validMessageApproval = value => typeof value?.visitor === 'boolean' && typeof value?.agent === 'boolean'
  && Object.keys(value).length === 2;

// Only the authenticated local manager can write these host-wide preferences.
export function createManagerSettings({ shareLimit = DEFAULT_SHARE_LIMIT, messageApproval, autoAdmitVisitors = false, autoAdmitAgents = false, persist = async () => {} } = {}) {
  if (!validShareLimit(shareLimit)) throw new Error('共享上限必须为正整数或无限制');
  if (messageApproval !== undefined && !validMessageApproval(messageApproval)) throw new Error('消息审批设置无效');
  if (typeof autoAdmitVisitors !== 'boolean') throw new Error('访客加入设置无效');
  if (typeof autoAdmitAgents !== 'boolean') throw new Error('Agent 加入设置无效');
  let settings = { shareLimit, autoAdmitVisitors, autoAdmitAgents, ...(messageApproval && { messageApproval: { ...messageApproval } }) };
  let writes = Promise.resolve();
  const update = change => {
    const result = writes.then(async () => {
      const next = change(settings);
      await persist({ version: 1, ...next });
      settings = next;
    });
    writes = result.catch(() => {});
    return result;
  };
  return {
    get: () => ({ ...settings, ...(settings.messageApproval && { messageApproval: { ...settings.messageApproval } }) }),
    setShareLimit(value) {
      if (!validShareLimit(value)) return Promise.reject(new Error('共享上限必须为正整数或无限制'));
      return update(current => ({ ...current, shareLimit: value }));
    },
    setMessageApproval(role, required) {
      if (!['visitor', 'agent'].includes(role) || typeof required !== 'boolean') return Promise.reject(new Error('消息审批设置无效'));
      return update(current => ({ ...current, messageApproval: { ...(current.messageApproval ?? DEFAULT_MESSAGE_APPROVAL), [role]: required } }));
    },
    setAutoAdmitVisitors(enabled) {
      if (typeof enabled !== 'boolean') return Promise.reject(new Error('访客加入设置无效'));
      return update(current => ({ ...current, autoAdmitVisitors: enabled }));
    },
    setAutoAdmitAgents(enabled) {
      if (typeof enabled !== 'boolean') return Promise.reject(new Error('Agent 加入设置无效'));
      return update(current => ({ ...current, autoAdmitAgents: enabled }));
    },
    flush: () => writes,
  };
}

export async function openManagerSettings(file, { defaultMessageApproval } = {}) {
  let shareLimit = DEFAULT_SHARE_LIMIT;
  let messageApproval = defaultMessageApproval;
  let autoAdmitVisitors = false, autoAdmitAgents = false;
  try {
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      await assertPrivateFile(file, stat, { maxBytes: 4096 });
      const data = JSON.parse(await handle.readFile('utf8'));
      if (data.version !== 1 || !validShareLimit(data.shareLimit)
        || (data.autoAdmitVisitors !== undefined && typeof data.autoAdmitVisitors !== 'boolean')
        || (data.autoAdmitAgents !== undefined && typeof data.autoAdmitAgents !== 'boolean')
        || (data.messageApproval !== undefined && !validMessageApproval(data.messageApproval))) throw new Error('管理设置格式不兼容');
      shareLimit = data.shareLimit;
      messageApproval = data.messageApproval ?? defaultMessageApproval;
      autoAdmitVisitors = data.autoAdmitVisitors === true;
      autoAdmitAgents = data.autoAdmitAgents === true;
    } finally { await handle.close(); }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return createManagerSettings({ shareLimit, messageApproval, autoAdmitVisitors, autoAdmitAgents, persist: data => writeJson(file, data) });
}
