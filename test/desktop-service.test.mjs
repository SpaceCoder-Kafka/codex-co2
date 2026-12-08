import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

async function fixture(t, { ipc = false, attach = true, parentReady = false, daemon = false, foreground = false, backgroundEnabled } = {}) {
  const root = await fs.mkdtemp('/tmp/co2-helper-');
  const runtimeDir = path.join(root, '.coop');
  const resourceRoot = process.env.CO2_TEST_RESOURCE_ROOT ?? fileURLToPath(new URL('../', import.meta.url));
  const cloudflared = path.join(root, 'cloudflared');
  if (backgroundEnabled !== undefined) {
    await fs.mkdir(runtimeDir, { mode: 0o700 });
    await fs.writeFile(path.join(runtimeDir, 'background-settings.json'), JSON.stringify({ version: 1, enabled: backgroundEnabled }), { mode: 0o600 });
  }
  await fs.writeFile(cloudflared, '#!/bin/sh\nif [ "$1" = --version ]; then touch "$0.version"; echo "cloudflared version 2026.10.1 (synthetic)"; exit 0; fi\nexit 99\n', { mode: 0o700 });
  const requests = [], sockets = new Set();
  let server;
  if (ipc) {
    const directory = path.join(root, '.codex/ipc');
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    server = net.createServer(socket => {
      sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {});
      let buffer = Buffer.alloc(0);
      socket.on('data', bytes => {
        buffer = Buffer.concat([buffer, bytes]);
        while (buffer.length >= 4) {
          const size = buffer.readUInt32LE();
          if (buffer.length < size + 4) return;
          const request = JSON.parse(buffer.subarray(4, size + 4)); buffer = buffer.subarray(size + 4);
          requests.push(request.method);
          const response = Buffer.from(JSON.stringify({ type: 'response', resultType: 'success', method: request.method,
            requestId: request.requestId, result: { clientId: randomUUID() } }));
          const header = Buffer.alloc(4); header.writeUInt32LE(response.length);
          socket.write(Buffer.concat([header, response]));
        }
      });
    });
    server.listen(path.join(directory, 'ipc.sock')); await once(server, 'listening');
    await fs.chmod(path.join(directory, 'ipc.sock'), 0o600);
  }
  const child = spawn(process.execPath, [path.join(resourceRoot, 'bin/desktop-service.mjs'), '--runtime-dir', runtimeDir,
    '--resource-root', resourceRoot, '--cloudflared', cloudflared, ...(attach ? ['--attach'] : []), ...(parentReady ? ['--parent-ready'] : []),
    ...(daemon ? ['--daemon'] : []), ...(foreground ? ['--foreground'] : [])], {
    env: { HOME: root, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', CODEX_COOP_CLI: '/missing/codex' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const messages = []; let buffer = '', stderr = '';
  const exited = once(child, 'exit');
  child.stdout.on('data', bytes => {
    buffer += bytes;
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      messages.push(JSON.parse(buffer.slice(0, i))); buffer = buffer.slice(i + 1);
    }
  });
  child.stderr.on('data', bytes => { stderr += bytes; });
  t.after(async () => {
    if (child.exitCode == null && child.signalCode == null) { child.kill('SIGKILL'); await exited; }
    for (const socket of sockets) socket.destroy();
    if (server) await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  });
  const waitFor = async predicate => {
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      const found = messages.find(predicate);
      if (found) return found;
      if (child.exitCode != null || child.signalCode != null) throw new Error(`Helper exited: ${stderr}`);
      await delay(10);
    }
    throw new Error('Helper response timeout');
  };
  return { root, runtimeDir, resourceRoot, cloudflared, child, exited, requests, messages, waitFor, get stderr() { return stderr; } };
}

async function connectManager(t, f) {
  for (let i = 0; i < 300; i++) {
    if (await fs.stat(path.join(f.runtimeDir, 'bg.sock')).then(() => true, () => false)) break;
    if (f.child.exitCode !== null) throw new Error(`Daemon stopped: ${f.stderr}`);
    await delay(10);
  }
  const child = spawn(process.execPath, [path.join(f.resourceRoot, 'bin/desktop-service.mjs'), '--runtime-dir', f.runtimeDir,
    '--resource-root', f.resourceRoot, '--cloudflared', f.cloudflared, '--attach', '--connect'], {
    env: { HOME: f.root, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit'); const messages = []; let buffer = '', errors = '';
  child.stdout.on('data', bytes => {
    buffer += bytes; let i;
    while ((i = buffer.indexOf('\n')) >= 0) { messages.push(JSON.parse(buffer.slice(0, i))); buffer = buffer.slice(i + 1); }
  });
  child.stderr.on('data', bytes => { errors += bytes; });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; } });
  const waitFor = async predicate => {
    for (let i = 0; i < 500; i++) {
      const found = messages.find(predicate); if (found) return found;
      if (child.exitCode !== null) throw new Error(`Manager bridge stopped: ${errors}`);
      await delay(10);
    }
    throw new Error('Manager bridge timed out');
  };
  return { child, messages, exited, waitFor };
}

test('packaged helper attaches without a CLI and never creates an isolated backend or home', { timeout: 10000 }, async t => {
  const f = await fixture(t, { ipc: true });
  const ready = await f.waitFor(m => m.type === 'ready');
  assert.ok(ready.ownerUrl.startsWith('http://127.0.0.1:'));
  f.child.stdin.write('{"type":"account","id":1}\n{"type":"connect-current","id":2}\n');
  assert.equal((await f.waitFor(m => m.id === 1)).attached, true);
  assert.equal((await f.waitFor(m => m.id === 2)).ok, true);
  f.child.stdin.write('{"type":"collect-diagnostics","id":3}\n');
  const collected = await f.waitFor(m => m.id === 3);
  assert.equal(collected.command, 'collect-diagnostics');
  assert.equal(collected.path, undefined);
  assert.match(collected.fileName, /^Codex-Co2-diagnostics-\d{8}T\d{6}Z-[a-f0-9]{8}\.json$/);
  const report = JSON.parse(await fs.readFile(path.join(f.runtimeDir, 'diagnostics/exports', collected.fileName), 'utf8'));
  assert.equal(report.privacy.automaticUpload, false);
  assert.ok(report.events.some(event => event.event === 'service-lifecycle'));
  assert.deepEqual(f.requests, ['initialize', 'initialize']);
  for (const name of ['home', 'server.json', 'Open-Test-Desktop.command']) {
    await assert.rejects(fs.stat(path.join(f.runtimeDir, name)), { code: 'ENOENT' });
  }
  f.child.stdin.write('{"type":"shutdown"}\n');
  assert.equal((await f.exited)[0], 0);
  await assert.rejects(fs.stat(path.join(f.runtimeDir, 'sharing.lock')), { code: 'ENOENT' });
});

test('packaged helper with unavailable Desktop fails closed without resolving a backend', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  assert.equal((await f.exited)[0], 0);
  assert.ok(f.messages.some(m => m.type === 'error'));
  assert.ok(!f.messages.some(m => m.type === 'ready'));
  for (const name of ['home', 'server.json', 'sharing.lock']) {
    await assert.rejects(fs.stat(path.join(f.runtimeDir, name)), { code: 'ENOENT' });
  }
});

test('isolated helper still requires an explicit CLI instead of using a global fallback', { timeout: 10000 }, async t => {
  const f = await fixture(t, { attach: false });
  assert.notEqual((await f.exited)[0], 0);
  assert.match(f.stderr, /requires an absolute CLI path/);
  await assert.rejects(fs.stat(f.runtimeDir), { code: 'ENOENT' });
});

test('manager lifecycle gate prevents runtime I/O and descendants until the parent contains the helper', { timeout: 10000 }, async t => {
  const f = await fixture(t, { ipc: true, parentReady: true });
  await delay(100);
  assert.deepEqual(f.requests, []);
  await assert.rejects(fs.stat(f.runtimeDir), { code: 'ENOENT' });
  await assert.rejects(fs.stat(f.cloudflared + '.version'), { code: 'ENOENT' });
  f.child.stdin.write('CO2_PARENT_'); await delay(20);
  await assert.rejects(fs.stat(f.cloudflared + '.version'), { code: 'ENOENT' });
  f.child.stdin.write('READY\n');
  await f.waitFor(m => m.type === 'ready');
  assert.deepEqual(f.requests, ['initialize']);
  f.child.stdin.write('{"type":"shutdown"}\n');
  assert.equal((await f.exited)[0], 0);
});

test('manager lifecycle gate rejects malformed input and parent EOF without starting any runtime', { timeout: 10000 }, async t => {
  for (const input of ['unexpected\n', '']) {
    const f = await fixture(t, { parentReady: true });
    f.child.stdin.end(input);
    assert.notEqual((await f.exited)[0], 0);
    await assert.rejects(fs.stat(f.runtimeDir), { code: 'ENOENT' });
    await assert.rejects(fs.stat(f.cloudflared + '.version'), { code: 'ENOENT' });
  }
});

test('packaged daemon survives native Quit and a new manager reconnects to the original service', { timeout: 10000 }, async t => {
  const f = await fixture(t, { ipc: true, daemon: true });
  const first = await connectManager(t, f);
  const ready = await first.waitFor(m => m.type === 'ready');
  first.child.stdin.end(); assert.equal((await first.exited)[0], 0);
  assert.equal(f.child.exitCode, null); assert.deepEqual(f.messages, []);
  const second = await connectManager(t, f);
  assert.equal((await second.waitFor(m => m.type === 'ready')).ownerUrl, ready.ownerUrl);
  second.child.stdin.write('{"type":"collect-diagnostics","id":76}\n');
  const collected = await second.waitFor(m => m.id === 76);
  assert.equal(collected.command, 'collect-diagnostics');
  assert.match(collected.fileName, /^Codex-Co2-diagnostics-\d{8}T\d{6}Z-[a-f0-9]{8}\.json$/);
  assert.equal(collected.path, undefined);
  assert.equal(f.messages.some(message => message.command === 'collect-diagnostics'), false, 'export results go only to the requesting manager');
  second.child.stdin.write('{"type":"set-background","enabled":false,"id":77}\n');
  assert.equal((await second.waitFor(m => m.id === 77)).ok, true);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.runtimeDir, 'background-settings.json'), 'utf8')).enabled, false);
  second.child.stdin.end(); assert.equal((await second.exited)[0], 0);
  assert.equal((await f.exited)[0], 0);
  for (const file of ['bg.sock', 'background.lock', 'sharing.lock', 'background-control.json']) {
    await assert.rejects(fs.stat(path.join(f.runtimeDir, file)), { code: 'ENOENT' });
  }
});

test('disabled automatic daemon does not attach Desktop or expose a management endpoint', { timeout: 10000 }, async t => {
  const f = await fixture(t, { ipc: true, daemon: true, backgroundEnabled: false });
  assert.equal((await f.exited)[0], 0); assert.deepEqual(f.requests, []); assert.deepEqual(f.messages, []);
  await assert.rejects(fs.stat(path.join(f.runtimeDir, 'bg.sock')), { code: 'ENOENT' });
});

test('background manager can start before Desktop without creating a substitute runtime', { timeout: 10000 }, async t => {
  const f = await fixture(t, { daemon: true });
  const manager = await connectManager(t, f);
  const ready = await manager.waitFor(m => m.type === 'ready');
  assert.ok(ready.ownerUrl.startsWith('http://127.0.0.1:'));
  for (const name of ['home', 'server.json', 'Open-Test-Desktop.command']) await assert.rejects(fs.stat(path.join(f.runtimeDir, name)), { code: 'ENOENT' });
  manager.child.stdin.write('{"type":"shutdown"}\n');
  await manager.waitFor(m => m.type === 'stopped');
  assert.equal((await f.exited)[0], 0);
});
