// The LAN client can name exactly one native ID. Only a trusted provider
// supplies the project. Picker labels, shortened paths and request-side paths
// are deliberately not inputs to the access decision.
import fs from 'node:fs/promises';
import path from 'node:path';
import { UUID } from './host-protocol.mjs';
import { localAttachmentPath } from './attachment-paths.mjs';

const agents = ['codex', 'claude-code', 'deepseek-harness'];
const errors = {
  INVALID_REQUEST: [400, '请只提交原生会话 ID 和可选的 Agent 类型。'],
  AGENT_REQUIRED: [400, '请指定这条会话所属的 Agent。'],
  INVALID_KEY: [401, '请检查 API Key 是否正确且已启用。'],
  REQUEST_DENIED: [403, '请检查请求来源和内网入口。'],
  SESSION_UNAVAILABLE: [404, '请检查会话、工作目录和 API Key 的授权范围。'],
  SOURCE_REQUIRED: [409, '请使用原会话 ID，不支持再次分享共享分支。'],
  SESSION_BUSY: [409, '请等待当前回合或审批结束后重试。', true],
  SESSION_NOT_OPEN: [409, '请在执行机打开会话，并确认宿主插件支持原生 Fork。', true],
  FORK_UNCONFIRMED: [409, '分支创建结果待核对，请联系执行机主人。'],
  SHARE_LIMIT_REACHED: [429, '已达到共享上限，请稍后重试。', true],
  TOO_MANY_REQUESTS: [429, '请求过多，请稍后重试。', true],
  HOST_OFFLINE: [503, '请检查宿主和插件是否已连接。', true],
  INVITE_UNAVAILABLE: [503, '无法生成邀请，请检查内网入口后重试。', true],
};

export function apiFailure(code) {
  const [status, message, retryable = false] = errors[code];
  return Object.assign(new Error(message), { apiFailure: true, status, code, retryable });
}

// Never forward an exception, path, title, credentials or a provider message.
export function apiErrorResponse(error) {
  const code = error?.code;
  if (error?.apiFailure && Object.hasOwn(errors, code) || code === 'SHARE_LIMIT_REACHED') return apiFailure(code);
  if (code === 'fork_busy') return apiFailure('SESSION_BUSY');
  if (['fork_unconfirmed', 'fork_unverified', 'invalid_fork_result', 'ambiguous_provider', 'fork_store'].includes(code)) return apiFailure('FORK_UNCONFIRMED');
  if (['provider_disconnected', 'provider_timeout', 'project_unavailable', 'desktop_bridge_disconnected'].includes(code)) return apiFailure('HOST_OFFLINE');
  if (['fork_unavailable', 'fork_rejected', 'session_not_loaded', 'session_not_found', 'CLAUDE_CODE_DISCONNECTED',
    'DESKTOP_APP_SCOPE', 'DESKTOP_APP_READ_THREAD_UNAVAILABLE'].includes(code)) return apiFailure('SESSION_NOT_OPEN');
  return apiFailure('INVITE_UNAVAILABLE');
}

export function validateApiRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || !Object.keys(input).every(key => key === 'sessionId' || key === 'agent')
    || typeof input.sessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/.test(input.sessionId)
    || input.agent !== undefined && !agents.includes(input.agent)) throw apiFailure('INVALID_REQUEST');
  return input;
}

// Use the same local-drive rules as Desktop file previews. In particular,
// a verbatim Windows drive path can identify an ordinary project, but UNC
// paths, device paths and alternate streams are not local project aliases.
export function localProjectPath(value, platform = process.platform) {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)
    || value.split(platform === 'win32' ? /[\\/]/ : '/').includes('..')) return null;
  return localAttachmentPath(value, platform);
}
export const validProjectPath = value => localProjectPath(value) !== null;

export async function realProject(value) {
  const local = localProjectPath(value);
  if (!local) return null;
  try {
    const real = localProjectPath(await fs.realpath(local));
    if (real && (await fs.stat(real)).isDirectory()) return real;
  } catch { /* Missing, moved, or unreadable projects confer no authority. */ }
  return null;
}

export function includesProject(roots, cwd) {
  return Boolean(cwd) && roots.some(root => {
    const relative = path.relative(root, cwd);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  });
}

export async function checkedProject(handle, key, expected) {
  const cwd = await realProject(await handle.project());
  if (!cwd || expected !== undefined && cwd !== expected) throw apiFailure('SESSION_UNAVAILABLE');
  // A canonical root saved at configuration time must not become an alias
  // for a directory elsewhere after a cleanup or symlink change.
  for (const root of key.roots) {
    if (includesProject([root], cwd) && await realProject(root) === root) return cwd;
  }
  throw apiFailure('SESSION_UNAVAILABLE');
}

export async function selectApiSession(input, key, sourceFor) {
  const { sessionId, agent } = validateApiRequest(input);
  const candidates = (agent ? [agent] : agents).filter(id => id === 'deepseek-harness' || UUID.test(sessionId));
  if (!candidates.length) throw apiFailure('INVALID_REQUEST');
  const results = await Promise.allSettled(candidates.map(async provider => {
    const id = provider === 'deepseek-harness' ? sessionId : sessionId.toLowerCase();
    const source = provider === 'codex' ? id : provider + ':' + id;
    const handle = await sourceFor(source, { byId: true });
    const cwd = await checkedProject(handle, key);
    return { source, handle, cwd };
  }));
  const matches = results.filter(result => result.status === 'fulfilled');
  const ambiguous = results.some(result => result.reason?.code === 'ambiguous_provider');
  if (matches.length > 1 || matches.length && ambiguous) throw apiFailure('AGENT_REQUIRED');
  if (matches.length) return matches[0].value;
  if (results.some(result => result.reason?.code === 'SESSION_UNAVAILABLE' || result.reason?.code === 'invalid_project')) {
    throw apiFailure('SESSION_UNAVAILABLE');
  }
  if (ambiguous) throw apiFailure('SESSION_UNAVAILABLE');
  throw apiFailure('HOST_OFFLINE');
}
