import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createVisitorResolver, deviceLabel, requestDevice, visitorDevice } from '../lib/visitor-device.mjs';

const request = ua => ({ headers: { 'user-agent': ua, 'x-forwarded-for': '10.0.0.99' },
  socket: { remoteAddress: '::ffff:192.168.40.23' } });

test('browser hints retain only known device and browser families, including overlapping UA tokens', () => {
  for (const [ua, label] of [
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/134.0 Safari/537.36', 'Mac · Chrome'],
    ['Mozilla/5.0 (Windows NT 10.0) Chrome/134.0 Safari/537.36 Edg/134.1', 'Windows · Edge'],
    ['Mozilla/5.0 (Linux; Android 10; K) Chrome/131.0 Mobile Safari/537.36', 'Android · Chrome'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17 like Mac OS X) CriOS/134.0 Mobile/15E148 Safari/604.1', 'iPhone · Chrome'],
    ['Mozilla/5.0 (iPad; CPU OS 17 like Mac OS X) Version/17.1 Mobile/15E148 Safari/604.1', 'iPad · Safari'],
    ['Mozilla/5.0 (X11; Linux x86_64) Firefox/130.0', 'Linux · Firefox'],
    ['Mozilla/5.0 (Macintosh) Chrome/130.0 Safari/537.36 DingTalk/7', 'Mac · DingTalk'],
    ['Mozilla/5.0 (Linux; Android) Chrome/130.0 MicroMessenger/8.0', 'Android · WeChat'],
    ['unrecognized browser', '访客'],
    [undefined, '访客'],
  ]) assert.equal(deviceLabel(requestDevice(request(ua), false)), label);
});

test('only a direct LAN socket can supply an address and relay claims cannot supply a computer name', () => {
  const req = request('Mozilla/5.0 (Windows NT 10.0) Firefox/130.0');
  const publicHints = { platform: 'Windows', browser: 'Firefox' };
  assert.deepEqual(requestDevice(req, false), publicHints);
  const lanHints = { ...publicHints, address: '192.168.40.23' };
  assert.deepEqual(requestDevice(req, true), lanHints);
  assert.deepEqual(visitorDevice({ ...lanHints, hostname: 'invented' }, false), publicHints);
  assert.deepEqual(visitorDevice({ ...lanHints, hostname: 'invented' }, true), lanHints);
  assert.equal(visitorDevice({ platform: '<img>', browser: 'name', address: '203.0.113.1' }, true), undefined);
  assert.equal(deviceLabel({ address: '192.168.40.23', hostname: 'workstation' }), '访客');
});

test('reverse lookup skips non-LAN addresses and ignores failures, numeric answers and invalid names', async () => {
  const calls = [];
  let hostname;
  const resolve = createVisitorResolver(async ip => {
    calls.push(ip);
    if (!hostname) throw new Error('no PTR record');
    return { hostname };
  });
  for (const address of ['localhost', '127.0.0.1', '203.0.113.1', '::1']) assert.equal(await resolve(address), undefined);
  assert.deepEqual(calls, []);
  for (hostname of [undefined, '192.168.40.23', 'localhost.local', 'bad\nname', '<script>', 'a'.repeat(64)]) {
    assert.equal(await resolve('192.168.40.23'), undefined);
  }
  hostname = 'Taylor-MacBook.local.';
  assert.equal(await resolve('192.168.40.23'), 'Taylor-MacBook');
  hostname = 'workstation.office.example.';
  assert.equal(await resolve('192.168.40.23'), 'workstation.office.example');
});

test('simultaneous tabs share a bounded lookup and slow DNS cannot replace the fallback after timeout', async () => {
  const calls = [], replies = [];
  const resolve = createVisitorResolver(ip => new Promise(reply => { calls.push(ip); replies.push(reply); }), 10);
  const results = ['10.0.0.1', '10.0.0.1', '10.0.0.2', '10.0.0.3'].map(resolve);
  await delay(30);
  assert.deepEqual(await Promise.all(results), [undefined, undefined, undefined, undefined]);
  assert.equal(await resolve('10.0.0.4'), undefined);
  assert.deepEqual(calls, ['10.0.0.1', '10.0.0.2']);
  for (const reply of replies) reply({ hostname: 'late.local' });
  await delay(0);
  const next = resolve('10.0.0.1');
  await Promise.resolve();
  replies.at(-1)({ hostname: 'current.local' });
  assert.equal(await next, 'current');
});
