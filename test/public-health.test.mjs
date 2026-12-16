import test from 'node:test';
import assert from 'node:assert/strict';
import { PublicHealth, waitForPublicHealth } from '../lib/public-health.mjs';

test('readiness reports only fixed probe categories and rejects a success after the deadline', async () => {
  const signal = new AbortController().signal;
  for (const [raw, reason] of [['ERR_TLS_CERT_ALTNAME_INVALID', 'tls'], ['HTTP 502', 'http'],
    ['Health timeout', 'timeout'], ['websocket', 'websocket'], ['NEVER_EXPORT_PRIVATE_TEXT', 'connection']]) {
    const observations = [];
    await assert.rejects(waitForPublicHealth('https://synthetic.invalid', {
      checkHealth: async () => ({ ok: false, reason: raw }), signal, timeoutMs: 30,
      onFailure: details => observations.push(details),
    }), { code: 'PUBLIC_HEALTH_TIMEOUT', reason });
    assert.deepEqual(observations, [{ reason, failures: 1, ...(reason === 'http' ? { httpStatus: 502 } : {}) }]);
  }
  await assert.rejects(waitForPublicHealth('https://synthetic.invalid', {
    checkHealth: () => new Promise(resolve => setTimeout(() => resolve({ ok: true }), 60)),
    signal, timeoutMs: 20,
  }), { code: 'PUBLIC_HEALTH_TIMEOUT', message: /检查超时/ });
});

test('public monitoring tolerates transient failure, marks sustained failure and recovers without replacing an origin', async () => {
  const states = [], origins = []; let ok = false, checks = 0;
  const monitor = new PublicHealth({ origin: 'https://synthetic.invalid', checkHealth: async origin => { origins.push(origin); return { ok }; },
    onStatus: state => states.push(state.state), onCheck: () => checks++ });
  for (let i = 0; i < 3; i++) await monitor.check();
  ok = true; await monitor.check();
  assert.deepEqual(states, ['recovering', 'recovering', 'unavailable', 'online']);
  assert.equal(checks, 4); assert.equal(new Set(origins).size, 1);
  await monitor.close(); await monitor.check(); assert.equal(checks, 4);
});

test('overlapping probes coalesce and shutdown aborts an outstanding request without publishing failure', async () => {
  let calls = 0; const states = [];
  const monitor = new PublicHealth({ origin: 'https://synthetic.invalid', onStatus: value => states.push(value),
    checkHealth: (_origin, { signal }) => { calls++; return new Promise(resolve => signal.addEventListener('abort', () => resolve({ ok: false }), { once: true })); } });
  const first = monitor.check(), second = monitor.check();
  assert.equal(first, second); assert.equal(calls, 1);
  await monitor.close(); await first; assert.deepEqual(states, []);
});

test('new share attempts during a disruption share the same retry and closing cancels the backoff', async () => {
  let calls = 0;
  const states = [];
  const monitor = new PublicHealth({ origin: 'https://synthetic.invalid', onStatus: value => states.push(value),
    checkHealth: async () => ({ ok: ++calls === 2, reason: 'websocket' }) });
  const first = monitor.readyForShare();
  await monitor.checking;
  const next = monitor.readyForShare();
  assert.equal(first, next);
  assert.equal(await next, true);
  assert.equal(calls, 2);
  assert.deepEqual(states.map(state => state.state), ['recovering', 'online']);
  assert.match(states[0].message, /WebSocket/);
  assert.equal(states[1].message, undefined);
  const cancelled = monitor.readyForShare();
  await monitor.checking;
  await monitor.close();
  assert.equal(await cancelled, false);
  assert.equal(calls, 3);
});

test('public monitoring rechecks a disruption after 5s and 10s, then restores its usual cadence', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let checks = 0;
  const states = [];
  const monitor = new PublicHealth({ origin: 'https://synthetic.invalid', checkHealth: async () => ({ ok: ++checks > 2 }),
    onStatus: status => states.push(status.state) }).start();
  for (const ms of [30000, 5000, 10000, 30000]) {
    const before = checks;
    t.mock.timers.tick(ms - 1);
    assert.equal(checks, before);
    t.mock.timers.tick(1);
    await monitor.checking;
    assert.equal(checks, before + 1);
  }
  assert.deepEqual(states, ['recovering', 'recovering', 'online', 'online']);
  await monitor.close();
  t.mock.timers.tick(120000);
  assert.equal(checks, 4);
});
