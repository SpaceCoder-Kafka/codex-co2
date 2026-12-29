// Codex 0.163 TurnError and ErrorNotification. Only the public message and
// misalignment explanation are display fields. In particular additionalDetails,
// steer, reviewTarget and the values of error-info variants stay on the host.
const reasons = new Map([
  ['usageLimitExceeded', '已达到使用额度'], ['rateLimitExceeded', '已达到请求速率限制'],
  ['sessionBudgetExceeded', '已达到会话预算'], ['contextWindowExceeded', '已超出上下文窗口'],
  ['misalignmentPolicyViolation', '需核查操作后再继续'], ['tooManyDenials', '拒绝次数过多'],
  ['cyberPolicy', '安全策略限制'], ['flexUnavailable', 'Flex 暂不可用'],
  ['threadRollbackFailed', '会话回滚失败'], ['activeTurnNotSteerable', '当前回合无法追加指令'],
  ['unauthorized', '未获授权'], ['badRequest', '请求无效'], ['serverOverloaded', '服务繁忙'],
  ['internalServerError', '服务内部错误'], ['sandboxError', '沙盒错误'],
  ['httpConnectionFailed', '连接失败'], ['responseStreamConnectionFailed', '响应流连接失败'],
  ['responseStreamDisconnected', '响应流连接中断'], ['responseTooManyFailedAttempts', '重试次数已达上限'],
]);

const MAX_TEXT = 64 * 1024;
function publicText(value) {
  if (typeof value !== 'string') return '';
  // Native errors can embed diagnostic dumps inside the public string. Stop
  // before opaque payloads and stack traces, even if followed by other lines.
  return value.slice(0, MAX_TEXT + 1)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '')
    .replace(/(?:-----BEGIN [^\r\n]{0,80}PRIVATE KEY-----|<codex_delegation\b|\{\s*["'])[\s\S]*/iu, '')
    .replace(/^[ \t]*(?:at[ \t][^\n]*:\d+:\d+|traceback \(|stack(?: trace)?[ \t]*:|(?:request |response )?(?:headers|body)[ \t]*:)[\s\S]*/imu, '')
    .replace(/\b(?:authorization|cookie|set-cookie|(?:[\w-]{1,64}[_-])?(?:api[_-]?key|token|secret|password|credentials?)|accessToken|refreshToken|clientSecret)\s*[:=][^\r\n]*/giu, '[已隐藏]')
    .replace(/\b(?:bearer|basic)\s+[^\s,]+|\b(?:sk-|gh[pousr]_|github_pat_|eyJ)[\w.-]{6,}/giu, '[已隐藏]')
    .replace(/(https?:\/\/)[^/\s@]+@/giu, '$1[已隐藏]@')
    .replace(/(https?:\/\/[^\s?#]+)[?#]\S+/giu, '$1')
    .trim();
}

function notice(kind, message, explanation, retryAt, truncated) {
  const parts = [publicText(message), publicText(explanation)].filter(Boolean);
  let text = parts.length === 2 && parts[0].includes(parts[1]) ? parts[0] : parts.join('\n\n');
  if (text.length > MAX_TEXT || [message, explanation].some(value => typeof value === 'string' && value.length > MAX_TEXT)) {
    text = text.slice(0, MAX_TEXT).replace(/[\uD800-\uDBFF]$/u, '');
    truncated = true;
  }
  const time = typeof retryAt === 'string' && retryAt.length <= 128
    && /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/u.test(retryAt)
    && Number.isFinite(Date.parse(retryAt));
  return { kind, ...(text ? { text } : {}), ...(time ? { retryAt } : {}), ...(truncated === true ? { truncated: true } : {}) };
}

// Tool errors have a narrower public shape than turn errors.
export function nativeToolError(error) {
  return notice('failed', typeof error === 'string' ? error : error?.message, null, null, error?.truncated);
}

export function nativeErrorNotice(error, kind = 'failed') {
  const info = error?.codexErrorInfo;
  const code = typeof info === 'string' ? info : info && typeof info === 'object' && Object.keys(info).length === 1
    ? Object.keys(info)[0] : undefined;
  const block = error?.misalignment;
  const paused = code === 'misalignmentPolicyViolation' || typeof block?.detailedExplanation === 'string'
    || typeof block?.errorType === 'string';
  const result = notice(paused && kind !== 'retrying' ? 'paused' : kind, typeof error === 'string' ? error : error?.message,
    block?.detailedExplanation, error?.retryAt, error?.truncated);
  if (!result.text && reasons.has(code)) result.text = reasons.get(code);
  return result;
}

export function nativeTurnNotice(turn) {
  const active = ['inProgress', 'in_progress', 'running'].includes(turn.status);
  const kind = turn.status === 'failed' || turn.status === 'error' ? 'failed'
    : turn.status === 'interrupted' ? 'interrupted' : null;
  if (!kind && !active) return;
  // Both Desktop adapters have already discarded the raw error.
  const projected = turn.notice;
  if ((kind && projected?.kind === kind) || projected?.kind === 'paused') {
    return notice(projected.kind, projected.text, null, projected.retryAt, projected.truncated);
  }
  // A transient error on a running turn is not evidence of final failure.
  // An explicit native misalignment block can precede its terminal status.
  if (active && !turn.error) return;
  const result = nativeErrorNotice(turn.error, kind ?? 'failed');
  if (!active || result.kind === 'paused') return result;
}

export function nativeThreadNotice(status) {
  if (status?.type === 'active' && Array.isArray(status.activeFlags)
    && status.activeFlags.includes('waitingOnUserInput') && !status.activeFlags.includes('waitingOnApproval')) {
    return { kind: 'waitingForInput' };
  }
  if (status?.type === 'systemError') return { kind: 'failed' };
}
