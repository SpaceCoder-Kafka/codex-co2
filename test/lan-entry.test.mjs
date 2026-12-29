import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { serveLanEntry, serveLanEntryProbe } from '../lib/lan-entry.mjs';

const canonicalOrigin = 'http://desk-co2-35001.local:35001';
const entryOrigin = 'http://v4-c0a82802.desk-co2-35001.local:35001';
const probeId = '946e5c6a-2a01-404e-b8d5-d82f704c28a9';
const ipOrigin = 'http://192.168.40.2:35001';
const options = { entryOrigin, canonicalOrigin, ipOrigin, probeId };
const fragment = '#room=synthetic-room&invite=' + 'a'.repeat(43) + '&scope=synthetic-scope';

function request(handler, url, { method = 'GET', headers = {}, ...config } = {}) {
  const res = {
    headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    writeHead(status, fields = {}) {
      this.status = status;
      for (const [key, value] of Object.entries(fields)) this.setHeader(key, value);
      return this;
    },
    end(body = '') { this.body = body; },
  };
  handler({ url, method, headers }, res, { ...options, ...config });
  return res;
}

test('address-specific entry serves a non-cacheable landing page and its script only', () => {
  const page = request(serveLanEntry, '/');
  assert.equal(page.status, 200);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.ok(page.headers['content-security-policy'].includes("connect-src 'self' " + canonicalOrigin + ";"));
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.ok(page.body.includes('data-canonical-origin="' + canonicalOrigin + '"'));
  assert.ok(page.body.includes('data-ip-origin="' + ipOrigin + '"'));
  assert.match(page.body, /正在打开共享会话/);
  assert.equal(request(serveLanEntry, '/', { method: 'HEAD' }).body, '');
  for (const resource of ['/?invite=synthetic', '/guest', '/guest.js', '/owner', '/lan-entry-check', '/recovery']) {
    assert.equal(request(serveLanEntry, resource).status, 404);
  }
  assert.equal(request(serveLanEntry, '/', { method: 'POST' }).status, 405);
  for (const target of ['https://remote.example', 'http://malicious@desk.local:1111', canonicalOrigin + '/evil']) {
    assert.equal(request(serveLanEntry, '/', { canonicalOrigin: target }).status, 503);
  }
  for (const target of ['http://8.8.8.8:35001', 'http://192.168.40.2:35002', ipOrigin + '/evil', 'http://user@192.168.40.2:35001']) {
    assert.equal(request(serveLanEntry, '/', { ipOrigin: target }).status, 503);
  }
  assert.equal(request(serveLanEntry, '/', { probeId: 'bad"marker' }).status, 503);
});

test('only the exact published landing origin can read the canonical listener marker', () => {
  const headers = { origin: entryOrigin };
  const allowed = request(serveLanEntryProbe, '/lan-entry-check', { headers });
  assert.equal(allowed.status, 204);
  assert.equal(allowed.body, '');
  assert.equal(allowed.headers['access-control-allow-origin'], entryOrigin);
  assert.equal(allowed.headers['x-co2-lan-entry'], probeId);
  assert.equal(allowed.headers['access-control-allow-credentials'], undefined);
  assert.equal(allowed.headers['cache-control'], 'no-store');
  for (const origin of [undefined, 'null', canonicalOrigin, 'http://another.local:35001']) {
    const denied = request(serveLanEntryProbe, '/lan-entry-check', { headers: { origin } });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers['x-co2-lan-entry'], undefined);
    assert.equal(denied.headers['access-control-allow-origin'], undefined);
  }
  assert.equal(request(serveLanEntryProbe, '/lan-entry-check?room=synthetic', { headers }).status, 404);
  assert.equal(request(serveLanEntryProbe, '/lan-entry-check', { method: 'POST', headers }).status, 405);
});

async function openInBrowser(hash, replies) {
  const status = { textContent: '' }, navigations = [], probes = [];
  const script = request(serveLanEntry, '/entry.js').body;
  let attempts = 0;
  await vm.runInNewContext(script, {
    URLSearchParams, AbortController, document: {
      body: { dataset: { canonicalOrigin, ipOrigin, probeId } },
      getElementById: id => { assert.equal(id, 'entry-status'); return status; },
    },
    location: { hash, replace: url => navigations.push(url) },
    setTimeout(callback, ms) {
      assert.equal(ms, 2000);
      if (replies[0] === 'timeout') queueMicrotask(callback);
      return 1;
    },
    clearTimeout() {},
    fetch: async (url, settings) => {
      probes.push({ url, settings, navigationsBeforeRequest: navigations.length });
      const next = replies[attempts++];
      if (next === 'timeout') return new Promise((_, reject) => settings.signal.addEventListener('abort', () => reject(Error('timeout'))));
      if (next instanceof Error) throw next;
      return { status: next.status, headers: new Headers({ 'X-Co2-Lan-Entry': next.marker }) };
    },
  });
  return { probes, navigations, status: status.textContent };
}

test('unresolvable, slow, stale and mismatching names automatically fall back to the selected IP once', async () => {
  const full = fragment + '&k=' + 'k'.repeat(43);
  for (const replies of [[Error('ERR_NAME_NOT_RESOLVED')], ['timeout'], [{ status: 403, marker: probeId }],
    [{ status: 204, marker: 'previous-listener' }, { status: 200, marker: probeId }]]) {
    const result = await openInBrowser(full + '&next=https://elsewhere.example', replies);
    assert.equal(result.probes.length, replies.length);
    assert.deepEqual(result.navigations, [ipOrigin + '/lan-ip' + full]);
    assert.equal(result.probes.some(probe => probe.url.includes('#')), false);
  }
});

test('only a matching hostname receives the fragment and probes carry no credentials', async () => {
  const full = fragment + '&k=' + 'k'.repeat(43);
  const result = await openInBrowser(full, [{ status: 204, marker: probeId }]);
  assert.equal(result.probes.length, 1);
  for (const { url, settings, navigationsBeforeRequest } of result.probes) {
    assert.equal(navigationsBeforeRequest, 0);
    if (url === '/') { assert.equal(settings.mode, 'same-origin'); assert.equal(settings.method, 'HEAD'); }
    else { assert.equal(url, canonicalOrigin + '/lan-entry-check'); assert.equal(settings.mode, 'cors'); }
    assert.equal(settings.credentials, 'omit');
    assert.equal(settings.cache, 'no-store');
    assert.equal(settings.redirect, 'error');
    assert.equal(settings.referrerPolicy, 'no-referrer');
    assert.equal(settings.headers, undefined);
  }
  assert.deepEqual(result.navigations, [canonicalOrigin + '/' + full]);
});

test('only room, invitation, and optional scope are relayed to the guest application', async () => {
  for (const hash of ['', '#invite=short', '#room=r&invite=short']) {
    const result = await openInBrowser(hash, []);
    assert.match(result.status, /完整邀请/);
    assert.deepEqual(result.probes, []); assert.deepEqual(result.navigations, []);
  }
  const result = await openInBrowser(fragment + '&next=https://foreign.example&unrelated=value', [{ status: 204, marker: probeId }]);
  assert.deepEqual(result.navigations, [canonicalOrigin + '/' + fragment]);
});

test('the landing page survives a host restart while waiting on a cached address', async () => {
  const replacement = '19a1915b-ef39-4115-a41f-36e5505a37a3';
  const result = await openInBrowser(fragment, [{ status: 204, marker: replacement }, { status: 200, marker: replacement }]);
  assert.equal(result.probes[1].url, '/');
  assert.deepEqual(result.navigations, [canonicalOrigin + '/' + fragment]);
});

test('a single-use API ticket stays in the fragment across both LAN landing routes', async () => {
  const full = fragment + '&k=' + 'k'.repeat(43) + '&visit=' + 'v'.repeat(43);
  for (const bad of [fragment + '&visit=', full + '&visit=' + 'x'.repeat(43)]) {
    const res = await openInBrowser(bad, []);
    assert.match(res.status, /完整邀请/);
    assert.deepEqual(res.navigations, []);
    assert.deepEqual(res.probes, []);
  }
  for (const online of [true, false]) {
    const res = await openInBrowser(full, [online ? { status: 204, marker: probeId } : new Error('no mDNS')]);
    assert.deepEqual(res.navigations, [(online ? canonicalOrigin + '/' : ipOrigin + '/lan-ip') + full]);
    assert.ok(res.probes.every(probe => !probe.url.includes('visit')));
  }
});
