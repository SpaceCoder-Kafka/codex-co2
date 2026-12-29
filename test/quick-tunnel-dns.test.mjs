import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import https from 'node:https';
import os from 'node:os';
import { quickTunnelGuestLookup, quickTunnelLookup } from '../lib/quick-tunnel-dns.mjs';

const host = 'synthetic-tunnel.trycloudflare.com', origin = 'https://' + host;
const error = Object.assign(Error('negative cache'), { code: 'ENOTFOUND' });
const miss = (_name, _options, callback) => callback(error);
const v4 = { address: '104.16.0.1', family: 4 }, v6 = { address: '2606:4700::1', family: 6 };
function find(lookup, options = { all: true }, name = host) {
  return new Promise((resolve, reject) => lookup(name, options, (err, records, family) =>
    err ? reject(err) : resolve(options.all ? records : { address: records, family })));
}

// All DNS traffic is simulated, including late and stalled responses.
function provider(t, respond = () => ({})) {
  const requests = [];
  t.mock.method(os, 'networkInterfaces', () => ({ test: [{ family: 'IPv6', address: '2001:db8::1', internal: false }] }));
  t.mock.method(https, 'get', (url, options, callback) => {
    const q = url.searchParams, type = q.get('type') === 'AAAA' ? 28 : 1;
    const req = new EventEmitter();
    const data = type === 1 ? v4.address : v6.address;
    const record = { type, name: host + '.' };
    const answer = { TC: false, Status: 0, Question: [record], Answer: [{ ...record, TTL: 60, data }] };
    requests.push({ url, options });
    const { stall, status = 200, mime = 'application/dns-json; charset=UTF-8', body = JSON.stringify(answer) } = respond(answer, type);
    if (stall) options.signal.addEventListener('abort', () => req.emit('error', Error('cancelled')), { once: true });
    else queueMicrotask(() => callback(Object.assign(Readable.from([body]), { statusCode: status, headers: { 'content-type': mime } })));
    return req;
  });
  return requests;
}

test('only an exact temporary name and a local resolution miss can trigger a provider query', async t => {
  const calls = provider(t);
  const signal = new AbortController().signal;
  for (const other of ['http://' + host, 'https://custom.example', origin + '/guest', origin + ':443', origin + '?room=x',
    origin + '#secret', origin + '.example', 'https://fixed.' + host, 'https://user@' + host, 'https://trycloudflare.com']) {
    assert.equal(quickTunnelLookup(other, miss, signal), miss);
  }
  await assert.rejects(find(quickTunnelLookup(origin, miss, signal), {}, 'other.trycloudflare.com'), error);
  const good = (_host, _options, cb) => cb(null, v4.address, v4.family);
  assert.deepEqual(await find(quickTunnelLookup(origin, good, signal), {}), v4);
  const denied = Object.assign(Error('not DNS'), { code: 'EACCES' });
  await assert.rejects(find(quickTunnelLookup(origin, (_n, _o, cb) => cb(denied), signal)), denied);
  assert.equal(calls.length, 0);
});

test('one probe shares A and AAAA across HTTPS and WSS, not across probes or unrelated names', async t => {
  const calls = provider(t), signal = new AbortController().signal;
  let fallback = 0;
  const lookup = quickTunnelLookup(origin, miss, signal, () => { fallback++; });
  const results = await Promise.all([find(lookup), find(lookup, { family: 4 }), find(lookup, 6)]);
  assert.deepEqual(results, [[v4, v6], v4, v6]);
  assert.equal(fallback, 1); assert.equal(calls.length, 2);
  for (const [i, {url, options}] of calls.entries()) {
    assert.equal(url.href, 'https://cloudflare-dns.com/dns-query?name=' + host + '&type=' + (i ? 'AAAA' : 'A'));
    assert.deepEqual(options.headers, { accept: 'application/dns-json' });
    assert.equal(options.agent, false); assert.equal(options.lookup, undefined);
    assert.equal(options.rejectUnauthorized, undefined);
  }
  await assert.rejects(find(lookup, {}, 'other.trycloudflare.com'), error);
  const transient = (_name, _options, cb) => cb(Object.assign(Error(), { code: 'EAI_AGAIN' }));
  assert.deepEqual(await find(quickTunnelLookup(origin, transient, signal)), [v4, v6]);
  assert.equal(calls.length, 4);
});

test('bad DNS replies, redirects, wrong owners and non-public addresses preserve the original DNS failure', async t => {
  let serve;
  provider(t, (answer, type) => serve(answer, type));
  const invalid = [
    () => ({ status: 302 }), () => ({ status: 503 }), () => ({ mime: 'text/html' }),
    () => ({ body: '{' }), () => ({ body: ' '.repeat(16385) }),
    () => ({ Status: 3 }), () => ({ TC: true }), () => ({ Question: [] }),
    a => ({ Question: [{ ...a.Question[0], name: 'other.trycloudflare.com' }] }),
    a => ({ Answer: [{ ...a.Answer[0], name: 'other.trycloudflare.com' }] }),
    a => ({ Answer: [{ ...a.Answer[0], type: 5 }] }),
    a => ({ Answer: ['0.0.0.0', '127.0.0.1', '10.0.0.1', '100.64.0.1', '169.254.169.254', '172.16.0.1', '192.168.0.1',
      '192.0.2.1', '198.18.0.1', '224.0.0.1', '::1', '::ffff:127.0.0.1', 'fe80::1', 'fc00::1', '2001:db8::1', '2002::1']
      .map(data => ({ ...a.Answer[0], data })) }),
  ];
  for (const fixture of invalid) {
    serve = answer => {
      const changes = fixture(answer);
      if ('status' in changes || 'mime' in changes || 'body' in changes) return changes;
      return { body: JSON.stringify({ ...answer, ...changes }) };
    };
    await assert.rejects(find(quickTunnelLookup(origin, miss, new AbortController().signal)), e => e === error);
  }
});

test('the second family cannot strand a valid address or cause an IPv4-only socket to dial IPv6', { timeout: 2500 }, async t => {
  const calls = provider(t, (_answer, type) => ({ stall: type === 1 }));
  const lookup = quickTunnelLookup(origin, miss, new AbortController().signal);
  assert.deepEqual(await find(lookup), [v6]);
  await assert.rejects(find(lookup, 4), error);
  assert.ok(calls.every(c => c.options.signal.aborted));
});

test('a partial AAAA-only lookup on an IPv4 network rechecks A without overriding a usable IPv6 network', async t => {
  const calls = provider(t), signal = new AbortController().signal;
  const partial = (_name, options, cb) => options.all ? cb(null, [v6]) : cb(null, v6.address, 6);
  assert.deepEqual(await find(quickTunnelLookup(origin, partial, signal)), [v6]);
  assert.equal(calls.length, 0);
  os.networkInterfaces.mock.mockImplementation(() => ({ test: [
    { family: 'IPv6', address: '::1', internal: true },
    { family: 'IPv6', address: 'fe80::1', internal: false },
    { family: 'IPv4', address: '192.0.2.1', internal: false },
  ] }));
  const lookup = quickTunnelLookup(origin, partial, signal);
  assert.deepEqual(await find(lookup, 6), v6);
  assert.equal(calls.length, 0);
  assert.deepEqual(await find(lookup), [v4]);
  assert.deepEqual(await find(lookup, {}), v4);
  assert.equal(calls.length, 2);
});

test('WSS uses the HTTPS peer even on a reused socket, scoped to this probe and this hostname', async () => {
  for (const peer of [v4, v6]) {
    const lookup = quickTunnelGuestLookup(origin, peer.address, miss);
    assert.deepEqual(await find(lookup), [peer]);
    assert.deepEqual(await find(lookup, peer.family), peer);
    await assert.rejects(find(lookup, peer.family === 4 ? 6 : 4), error);
    await assert.rejects(find(lookup, {}, 'other.trycloudflare.com'), error);
  }
  for (const peer of [undefined, '127.0.0.1', '10.0.0.1', '::1', 'fe80::1', 'not-a-peer']) {
    assert.equal(quickTunnelGuestLookup(origin, peer, miss), miss);
  }
  assert.equal(quickTunnelGuestLookup('https://fixed.example', v4.address, miss), miss);
});

test('aborting the probe cancels both DNS requests and prevents new ones', { timeout: 2000 }, async t => {
  const calls = provider(t, () => ({ stall: true })), controller = new AbortController();
  const lookup = quickTunnelLookup(origin, miss, controller.signal);
  const reply = find(lookup);
  assert.equal(calls.length, 2);
  controller.abort();
  await assert.rejects(reply, error);
  assert.ok(calls.every(c => c.options.signal.aborted));
  await assert.rejects(find(lookup), error);
  assert.equal(calls.length, 2);
});
