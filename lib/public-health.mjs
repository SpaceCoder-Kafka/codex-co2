import { setTimeout as delay } from 'node:timers/promises';

// Never forward raw network errors, URLs or response bodies to the manager or diagnostics.
function probeFailure(reason) {
  if (reason === 'websocket') return { reason };
  if (['ENOTFOUND', 'EAI_AGAIN'].includes(reason)) return { reason: 'dns' };
  if (['Health timeout', 'ETIMEDOUT'].includes(reason)) return { reason: 'timeout' };
  const http = /^HTTP ([1-5]\d\d)$/.exec(reason);
  if (http) return { reason: 'http', httpStatus: Number(http[1]) };
  if (/^(ERR_TLS_|ERR_SSL_|CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_|UNABLE_TO_GET_ISSUER_)/.test(reason)) return { reason: 'tls' };
  return { reason: 'connection' };
}

const healthErrors = {
  dns: '无法解析公网入口域名，请检查 DNS 或切换网络后重试。',
  tls: '无法建立安全连接，请检查网络和证书设置后重试。',
  http: '公网入口未返回预期响应，请稍后重试。',
  websocket: '公网入口可访问，但访客连接未通过验证。请检查网络是否允许 WebSocket。',
};

export async function waitForPublicHealth(origin, { checkHealth, signal, timeoutMs, graceMs, retryFreshOnDns = false, onFailure = () => {} }) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const ready = AbortSignal.any([signal, deadline]);
  let last = {}, failures = 0, onlyDns = true;
  try {
    if (graceMs) await delay(graceMs, undefined, { signal: ready });
    for (;;) {
      ready.throwIfAborted();
      const result = await checkHealth(origin, { signal: ready });
      // A cancelled request can resolve with ABORT_ERR or even a late success.
      ready.throwIfAborted();
      if (result.ok) return;
      const next = probeFailure(result.reason);
      failures++;
      onlyDns &&= next.reason === 'dns';
      if (next.reason !== last.reason || next.httpStatus !== last.httpStatus) onFailure({ ...next, failures });
      last = next;
      // Four misses span the grace period plus at least 3.5 seconds of
      // backoff. Once DNS has worked, finish checking this same address.
      if (retryFreshOnDns && onlyDns && failures === 4) {
        throw Object.assign(new Error(healthErrors.dns), { code: 'PUBLIC_DNS_UNRESOLVED', ...last, failures });
      }
      await delay(Math.min(500 * 2 ** (failures - 1), 3000), undefined, { signal: ready });
    }
  } catch (error) {
    if (signal.aborted || !deadline.aborted) throw error;
    throw Object.assign(new Error(healthErrors[last.reason] ?? '公网入口检查超时，请检查网络或切换网络后重试。'),
      { code: 'PUBLIC_HEALTH_TIMEOUT', ...last, failures });
  }
}

// Check the public route without changing its address or authorizations.
// A failed check only describes reachability from the host computer.
export class PublicHealth {
  constructor({ origin, checkHealth, signal, onStatus = () => {}, onCheck = () => {}, intervalMs = 30000, timeoutMs = 5000, failureLimit = 3 }) {
    Object.assign(this, { origin, checkHealth, signal, onStatus, onCheck, intervalMs, timeoutMs, failureLimit });
    this.abort = new AbortController(); this.failures = 0; this.stopped = false;
  }
  start() {
    this.started = true;
    this.schedule();
    return this;
  }
  schedule() {
    clearTimeout(this.timer);
    if (!this.started || this.stopped || this.signal?.aborted) return;
    // Confirm a short interruption quickly, then ease off during longer outages.
    const wait = this.failures ? Math.min(this.intervalMs, 5000 * 2 ** (this.failures - 1)) : this.intervalMs;
    this.timer = setTimeout(() => { void this.check(); }, wait);
    this.timer.unref?.();
  }
  check() {
    if (this.stopped || this.signal?.aborted) return Promise.resolve();
    return this.checking ??= this.probe().finally(() => { this.checking = null; this.schedule(); });
  }
  readyForShare() {
    return this.shareCheck ??= this.checkForShare().finally(() => { this.shareCheck = null; });
  }
  async checkForShare() {
    await this.check();
    if (this.failures && !this.stopped && !this.signal?.aborted) {
      // A new room should survive one dropped handshake or stale TLS socket.
      const signal = this.signal ? AbortSignal.any([this.signal, this.abort.signal]) : this.abort.signal;
      await delay(1000, undefined, { signal }).catch(() => {});
      if (!signal.aborted && this.failures) await this.check();
    }
    return !this.stopped && !this.signal?.aborted && this.failures === 0;
  }
  async probe() {
    this.onCheck();
    const signal = AbortSignal.any([this.abort.signal, ...(this.signal ? [this.signal] : []), AbortSignal.timeout(this.timeoutMs)]);
    let result;
    try { result = await this.checkHealth(this.origin, { signal }); }
    catch { result = { ok: false }; }
    if (this.stopped || this.abort.signal.aborted || this.signal?.aborted) return;
    const ok = !signal.aborted && result?.ok;
    this.failures = ok ? 0 : this.failures + 1;
    const failure = ok ? {} : probeFailure(signal.aborted ? 'ETIMEDOUT' : result?.reason);
    const message = healthErrors[failure.reason];
    this.onStatus({ state: ok ? 'online' : this.failures >= this.failureLimit ? 'unavailable' : 'recovering',
      checkedAt: Date.now(), failures: this.failures, ...failure, ...(message ? { message } : {}) });
  }
  async close() {
    this.stopped = true; clearTimeout(this.timer); this.abort.abort();
    await Promise.all([this.checking, this.shareCheck]);
  }
}
