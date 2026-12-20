import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import dns from 'node:dns';
import { startTunnel, validateTunnelOptions } from '../lib/tunnel.mjs';
import { checkHealth, lookupFresh } from '../lib/network.mjs';

test('a cached DNS miss retries both address families and does not strand an IPv6 answer behind a stalled IPv4 lookup', async t => {
  const error = Object.assign(new Error('Synthetic negative cache'), { code: 'ENOTFOUND' });
  const found = (options) => new Promise((resolve, reject) => lookupFresh('synthetic.invalid', options,
    (err, addresses, family) => err ? reject(err) : resolve(options.all ? addresses : { address: addresses, family })));
  const lookup = t.mock.method(dns, 'lookup', (_name, _options, callback) => callback(error));
  let cancel = 0, stalled = false, late;
  const resolvers = t.mock.method(dns, 'Resolver', function () {
    this.cancel = () => { cancel++; };
    this.resolve4 = (_host, callback) => {
      if (stalled) late = callback;
      else callback(null, ['192.0.2.10']);
    };
    this.resolve6 = (_host, callback) => callback(null, ['2001:db8::10']);
  });
  const v4 = { address: '192.0.2.10', family: 4 }, v6 = { address: '2001:db8::10', family: 6 };
  assert.deepEqual(await found({ all: true }), [v4, v6]);
  assert.deepEqual(await found({ family: 4 }), v4);
  assert.deepEqual(await found({ family: 6 }), v6);
  stalled = true;
  const result = await found({ all: true });
  assert.equal(cancel, 1);
  late(null, ['192.0.2.10']);
  assert.deepEqual(result, [v6]);
  lookup.mock.mockImplementation((_name, _options, callback) => callback(null, '192.0.2.10', 4));
  assert.deepEqual(await found({}), v4);
  assert.equal(resolvers.mock.callCount(), 4, 'the system answer wins without a fresh query');
});

test('tunnel uses an explicit binary, reports its child and waits for shutdown without external access', async t => {
  const root = await fs.mkdtemp('/tmp/co2-tunnel-'); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const binary = path.join(root, 'synthetic-cloudflared');
  await fs.writeFile(binary, '#!/bin/sh\necho "https://synthetic.trycloudflare.com Registered tunnel connection" >&2\nexec /bin/sleep 60\n', { mode: 0o700 });
  let spawned;
  const tunnel = await startTunnel('http://127.0.0.1:1', { binary, onSpawn: child => { spawned = child; } });
  assert.equal(tunnel.url, 'https://synthetic.trycloudflare.com');
  assert.equal(spawned.pid, tunnel.pid);
  await tunnel.close(); await tunnel.close();
  assert.ok(spawned.exitCode != null || spawned.signalCode != null);
  assert.throws(() => process.kill(spawned.pid, 0), { code: 'ESRCH' });
});

test('the assigned Quick Tunnel address survives noisy registration retries', { timeout: 4000 }, async t => {
  const root = await fs.mkdtemp('/tmp/co2-tunnel-log-');
  const binary = path.join(root, 'synthetic-cloudflared'), controller = new AbortController();
  t.after(async () => { controller.abort(); await fs.rm(root, { recursive: true, force: true }); });
  await fs.writeFile(binary, '#!/bin/sh\necho "https://synthetic.trycloudflare.com" >&2\n'
    + 'printf "%20000s" " " >&2\necho "Registered tunnel connection" >&2\nexec /bin/sleep 60\n', { mode: 0o700 });
  const tunnel = await startTunnel('http://127.0.0.1:1', { binary, signal: controller.signal });
  assert.equal(tunnel.url, 'https://synthetic.trycloudflare.com');
  await tunnel.close();
});

test('missing and prematurely exiting tunnel binaries report separate startup failures', async t => {
  const root = await fs.mkdtemp('/tmp/co2-tunnel-exit-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const binary = path.join(root, 'synthetic-cloudflared');
  await assert.rejects(startTunnel('http://127.0.0.1:1', { binary }), { code: 'PUBLIC_TUNNEL_UNAVAILABLE' });
  await fs.writeFile(binary, '#!/bin/sh\nexit 23\n', { mode: 0o700 });
  await assert.rejects(startTunnel('http://127.0.0.1:1', { binary }), { code: 'PUBLIC_TUNNEL_EXITED' });
});

test('cancel during tunnel startup terminates the exact child and rejects readiness', async t => {
  const root = await fs.mkdtemp('/tmp/co2-tunnel-abort-'); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const binary = path.join(root, 'synthetic-cloudflared');
  await fs.writeFile(binary, '#!/bin/sh\nexec /bin/sleep 60\n', { mode: 0o700 });
  const controller = new AbortController(); let child;
  await assert.rejects(startTunnel('http://127.0.0.1:1', { binary, signal: controller.signal,
    onSpawn: spawned => { child = spawned; controller.abort(); } }), /exited|aborted/);
  assert.ok(child); assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
});

test('named tunnel uses a private token file and fixed HTTPS origin without reading a token into argv', async t => {
  const root = await fs.mkdtemp('/tmp/co2-named-'); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const tokenFile = path.join(root, 'token'), binary = path.join(root, 'cloudflared');
  await fs.writeFile(tokenFile, 'synthetic-secret-not-in-argv', { mode: 0o600 });
  await fs.writeFile(binary, '#!/bin/sh\nprintf "%s\\n" "$@" > "$0.args"\necho "Registered tunnel connection" >&2\nexec /bin/sleep 60\n', { mode: 0o700 });
  const origin = 'https://co2.example.com';
  const tunnel = await startTunnel('http://127.0.0.1:8787', { binary, tokenFile, origin });
  t.after(() => tunnel.close()); assert.equal(tunnel.url, origin);
  assert.deepEqual((await fs.readFile(binary + '.args', 'utf8')).trim().split('\n'),
    ['tunnel', '--no-autoupdate', '--protocol', 'http2', 'run', '--token-file', tokenFile, '--url', 'http://127.0.0.1:8787']);
  await tunnel.close();
  await fs.chmod(tokenFile, 0o644);
  await assert.rejects(startTunnel('http://127.0.0.1:8787', { binary, tokenFile, origin }), /private same-user/);
  await fs.chmod(tokenFile, 0o600);
  const alias = path.join(root, 'alias'); await fs.symlink(tokenFile, alias);
  await assert.rejects(startTunnel('http://127.0.0.1:8787', { binary, tokenFile: alias, origin }), /private same-user/);
  for (const origin of [undefined, 'http://co2.example.com', 'https://co2.example.com/path', 'https://co2.example.com/']) {
    assert.throws(() => validateTunnelOptions({ tokenFile, origin }), /origin|HTTPS/);
  }
  assert.throws(() => validateTunnelOptions({ tokenFile: 'relative', origin }), /absolute/);
});

test('a stalled HTTP error page or oversized interstitial fails promptly without exposing the body', { timeout: 3000 }, async t => {
  const server = http.createServer((req, res) => {
    res.writeHead(status);
    res.write('private'.repeat(1024));
  });
  let status = 503;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual(await checkHealth(origin), { ok: false, reason: 'HTTP 503' });
  status = 200;
  assert.deepEqual(await checkHealth(origin), { ok: false, reason: 'HTTP 200' });
});

test('public health cancellation interrupts a server that never responds', async t => {
  const controller = new AbortController();
  let stall = false;
  const server = http.createServer((_req, res) => {
    if (stall) controller.abort();
    else res.end('{"ok":true}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await checkHealth(origin)).ok, true);
  assert.equal((await checkHealth(origin, { direct: true, expectedAddress: '127.0.0.1' })).ok, true);
  assert.equal((await checkHealth(origin, { direct: true, expectedAddress: '192.168.40.2' })).ok, false);
  stall = true;
  const result = await checkHealth(origin, { signal: controller.signal });
  assert.deepEqual(result, { ok: false, reason: 'ABORT_ERR' });
});
