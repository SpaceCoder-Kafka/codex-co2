import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { runInNewContext } from 'node:vm';
import { createDesktopAppBridge } from '../lib/desktop-app-bridge.mjs';
import { createDesktopBridgeController, createNativeDesktopClient, readBridgeDescriptor, startDesktopBridge } from '../plugins/co2-desktop-bridge/server.mjs';

async function fixture(t) {
  const runtimeDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'co2-app-bridge-test-')));
  const manager = createDesktopAppBridge({ runtimeDir });
  await manager.ready;
  t.after(async () => { await manager.close(); await fs.rm(runtimeDir, { recursive: true, force: true }); });
  return { runtimeDir, manager, descriptor: await readBridgeDescriptor(runtimeDir) };
}

function catalogOrRead(calls) {
  return async (method, params) => {
    calls.push({ method, params });
    if (method === 'tools/list') return { tools: [{ name: 'read_thread' }] };
    return { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({
      schemaVersion: 1, thread: { id: params.arguments.threadId, hostId: 'local', title: 'Synthetic chat' },
      page: { order: 'newest_first', nextCursor: null, hasMore: false }, turns: [],
    }) }] };
  };
}

function connectRaw(descriptor, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: '127.0.0.1', port: descriptor.port, method: 'POST', path: '/bridge/connect', agent: false, headers: {
      Host: `127.0.0.1:${descriptor.port}`, Authorization: `Bearer ${descriptor.token}`,
      'X-Co2-Generation': descriptor.generation, 'Content-Type': 'application/x-ndjson', ...headers,
    } }, response => { response.resume(); resolve({ request, response }); });
    request.once('error', reject);
    request.write(body ?? `${JSON.stringify({ type: 'hello', protocol: 1, generation: descriptor.generation, sourceThreadId: 'synthetic-source' })}\n`);
  });
}

function mcpProcess(t, { runtimeDir, pipePath }) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../plugins/co2-desktop-bridge/server.mjs', import.meta.url))], {
    env: { PATH: process.env.PATH, CO2_BRIDGE_RUNTIME_DIR: runtimeDir, ...(pipePath ? { CODEX_APP_TOOLS_PIPE_PATH: pipePath } : {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let sequence = 0, buffer = '', stderr = '';
  const pending = new Map();
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
      pending.get(message.id)?.(message); pending.delete(message.id);
    }
  });
  t.after(async () => {
    child.stdin.end();
    const timeout = setTimeout(() => child.kill('SIGKILL'), 2000);
    const result = await exited; clearTimeout(timeout);
    assert.deepEqual(result, { code: 0, signal: null });
    assert.equal(stderr, '');
  });
  return (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timeout = setTimeout(() => { pending.delete(id); reject(new Error('Synthetic MCP request timed out')); }, 2000);
    pending.set(id, value => { clearTimeout(timeout); resolve(value); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}

test('only explicitly selected chats can cross the authenticated read-only Desktop bridge', async t => {
  const { runtimeDir, manager } = await fixture(t);
  const calls = [];
  let connectedEvents = 0;
  const onConnected = () => { connectedEvents += 1; };
  manager.on('connected', onConnected);
  manager.once('connected', () => { connectedEvents += 1; });
  manager.selectThread('synthetic-a');
  manager.selectThread('synthetic-b');
  const waiter = manager.waitConnected();
  const bridge = await startDesktopBridge({ runtimeDir, sourceThreadId: 'synthetic-extension', nativeRequest: catalogOrRead(calls) });
  t.after(() => bridge.close());
  await waiter;
  assert.equal(manager.connected, true);
  assert.equal(manager.sourceThreadId, 'synthetic-extension');
  assert.equal(connectedEvents, 2);
  manager.off('connected', onConnected);
  assert.equal(manager.eventEmitter.listenerCount('connected'), 0);
  await assert.rejects(manager.readPage('not-selected', {}), { code: 'thread_not_selected' });
  await assert.rejects(manager.readPage('synthetic-a', { tool: 'send_message_to_thread' }), { code: 'invalid_read_options' });
  const result = await manager.readPage('synthetic-a', { includeTurns: true, includeOutputs: true, turnLimit: 10, maxOutputCharsPerItem: 20000 });
  assert.equal(result.thread.id, 'synthetic-a');
  assert.deepEqual(calls.map(call => call.method), ['tools/list', 'tools/call']);
  const call = calls[1].params;
  assert.equal(call.tool, 'read_thread');
  assert.equal(call.threadId, 'synthetic-extension');
  assert.equal(call.arguments.threadId, 'synthetic-a');
  assert.equal(call.arguments.hostId, 'local');
  assert.equal(call.namespace, 'codex_app');
  await manager.readPage('synthetic-b', {});
  assert.equal(calls.at(-1).params.arguments.threadId, 'synthetic-b');
});

test('item pages are allowed only for the selected chat and matching turn', async t => {
  const { runtimeDir, manager } = await fixture(t);
  let calls = 0;
  let result = { threadId: 'synthetic-selected', turnId: 'synthetic-turn', items: [], nextItemCursor: null };
  const bridge = await startDesktopBridge({ runtimeDir, sourceThreadId: 'synthetic-source', nativeRequest: async (method, params) => {
    if (method === 'tools/list') return { tools: [{ name: 'read_thread' }] };
    calls++;
    assert.equal(params.tool, 'read_thread');
    assert.deepEqual(params.arguments, { itemCursor: 'synthetic-cursor', itemLimit: 1, threadId: 'synthetic-selected', hostId: 'local' });
    return { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(result) }] };
  } });
  t.after(() => bridge.close());
  manager.selectThread('synthetic-selected');
  const options = { itemCursor: 'synthetic-cursor', turnId: 'synthetic-turn', itemLimit: 1 };
  await assert.rejects(manager.readPage('synthetic-unselected', options), { code: 'thread_not_selected' });
  await assert.rejects(manager.readPage('synthetic-selected', { ...options, cursor: 'other-cursor' }), { code: 'invalid_read_options' });
  await assert.rejects(manager.readPage('synthetic-selected', { itemCursor: options.itemCursor }), { code: 'invalid_read_options' });
  assert.equal(calls, 0);
  assert.deepEqual(await manager.readPage('synthetic-selected', options), result);
  result = { ...result, turnId: 'synthetic-different-turn' };
  await assert.rejects(manager.readPage('synthetic-selected', options), { code: 'desktop_thread_mismatch' });
  result = { ...result, threadId: 'synthetic-unselected', turnId: options.turnId };
  await assert.rejects(manager.readPage('synthetic-selected', options), { code: 'desktop_thread_mismatch' });
});

test('token, generation, Host, Origin and duplicate connections are rejected', async t => {
  const { runtimeDir, manager, descriptor } = await fixture(t);
  for (const headers of [{ Authorization: 'Bearer wrong' }, { 'X-Co2-Generation': 'old' }, { Host: 'localhost' }, { Origin: 'http://127.0.0.1' }]) {
    const { request, response } = await connectRaw(descriptor, headers);
    assert.equal(response.statusCode, 403);
    request.destroy();
  }
  const bridge = await startDesktopBridge({ runtimeDir, sourceThreadId: 'synthetic-source', nativeRequest: catalogOrRead([]) });
  t.after(() => bridge.close());
  const { request, response } = await connectRaw(descriptor);
  assert.equal(response.statusCode, 409);
  request.destroy();
  assert.equal(manager.connected, true);
});

test('a delayed watchdog after sleep lets the original bridge resume before expiring it', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { manager, runtimeDir } = await fixture(t);
  const bridge = await startDesktopBridge({ runtimeDir, sourceThreadId: 'synthetic-source', nativeRequest: catalogOrRead([]) });
  t.after(() => bridge.close());
  manager.selectThread('synthetic-a');
  now += 600000;
  t.mock.timers.tick(10000);
  assert.equal(manager.connected, true, 'a suspended manager missed its own checks too');
  assert.equal((await manager.readPage('synthetic-a', {})).thread.id, 'synthetic-a');
});

test('a peer that stays silent still expires after normal watchdog checks', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  const { manager, descriptor } = await fixture(t);
  const { request } = await connectRaw(descriptor);
  t.after(() => request.destroy());
  const disconnected = once(manager.eventEmitter, 'disconnected');
  for (let i = 0; i < 3; i++) t.mock.timers.tick(10000);
  assert.equal(manager.connected, true);
  t.mock.timers.tick(10000);
  assert.equal(manager.connected, false);
  assert.deepEqual(await disconnected, [{ code: 'desktop_bridge_timeout' }]);
});

test('wake grace cannot be renewed indefinitely without a message', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { manager, descriptor } = await fixture(t);
  const { request } = await connectRaw(descriptor);
  t.after(() => request.destroy());
  now += 600000;
  t.mock.timers.tick(10000);
  assert.equal(manager.connected, true);
  now += 600000;
  t.mock.timers.tick(10000);
  assert.equal(manager.connected, false);
});

test('reconnect rotates credentials, rejects pending reads and restores only selected scopes', async t => {
  const { runtimeDir, manager, descriptor } = await fixture(t);
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  manager.selectThread('synthetic-a');
  const bridge = await startDesktopBridge({ runtimeDir, sourceThreadId: 'synthetic-source', nativeRequest: async method => method === 'tools/list'
    ? { tools: [{ name: 'read_thread' }] } : blocked });
  t.after(() => bridge.close());
  const pendingRead = manager.readPage('synthetic-a', {});
  const rejected = assert.rejects(pendingRead, { code: 'desktop_bridge_reconnecting' });
  await manager.reconnect();
  await rejected;
  assert.equal(manager.connected, false);
  assert.equal(manager.sourceThreadId, null);
  const next = await readBridgeDescriptor(runtimeDir);
  assert.notEqual(next.token, descriptor.token);
  assert.notEqual(next.generation, descriptor.generation);
  const { request, response } = await connectRaw(descriptor);
  assert.equal(response.statusCode, 403);
  request.destroy();
  const replacement = await startDesktopBridge({ runtimeDir, sourceThreadId: 'new-synthetic-source', nativeRequest: catalogOrRead([]) });
  t.after(() => replacement.close());
  assert.equal((await manager.readPage('synthetic-a', {})).thread.id, 'synthetic-a');
  await assert.rejects(manager.readPage('not-selected', {}), { code: 'thread_not_selected' });
  release({ success: false });
});

test('malformed or oversized peer frames disconnect and pause the bridge', async t => {
  const { manager, descriptor } = await fixture(t);
  const { request } = await connectRaw(descriptor);
  assert.equal(manager.connected, true);
  const disconnected = once(manager.eventEmitter, 'disconnected');
  request.write('x'.repeat(8 * 1024 * 1024 + 1));
  await disconnected;
  assert.equal(manager.connected, false);
  request.destroy();
});

test('a response for another chat is rejected before it reaches the adapter', async t => {
  const { manager, descriptor } = await fixture(t);
  manager.selectThread('synthetic-a');
  const { request, response } = await connectRaw(descriptor);
  t.after(() => request.destroy());
  let input = '';
  response.on('data', chunk => {
    input += chunk;
    let end;
    while ((end = input.indexOf('\n')) >= 0) {
      const message = JSON.parse(input.slice(0, end)); input = input.slice(end + 1);
      if (message.type === 'read_page') request.write(`${JSON.stringify({ type: 'reply', id: message.id, result: { thread: { id: 'another-chat' } } })}\n`);
    }
  });
  await assert.rejects(manager.readPage('synthetic-a', {}), { code: 'desktop_thread_mismatch' });
});

test('runtime state is private, symlinks are refused, and close revokes the descriptor', async t => {
  const { runtimeDir, manager } = await fixture(t);
  const descriptorPath = path.join(runtimeDir, 'desktop-app-bridge.json');
  assert.equal((await fs.stat(runtimeDir)).mode & 0o777, 0o700);
  assert.equal((await fs.stat(descriptorPath)).mode & 0o777, 0o600);
  await fs.chmod(runtimeDir, 0o755);
  await assert.rejects(readBridgeDescriptor(runtimeDir), { code: 'unsafe_runtime_directory' });
  await fs.chmod(runtimeDir, 0o700);
  await fs.chmod(descriptorPath, 0o640);
  await assert.rejects(readBridgeDescriptor(runtimeDir), { code: 'unsafe_bridge_descriptor' });
  await fs.chmod(descriptorPath, 0o600);
  const link = `${runtimeDir}-link`;
  await fs.symlink(runtimeDir, link);
  t.after(() => fs.unlink(link));
  const unsafe = createDesktopAppBridge({ runtimeDir: link });
  await assert.rejects(unsafe.ready, { code: 'unsafe_runtime_directory' });
  await assert.rejects(readBridgeDescriptor(link), { code: 'unsafe_runtime_directory' });
  await unsafe.close();
  const nestedUnsafe = createDesktopAppBridge({ runtimeDir: path.join(link, 'new-child') });
  await assert.rejects(nestedUnsafe.ready, { code: 'unsafe_runtime_directory' });
  await nestedUnsafe.close();
  await assert.rejects(fs.stat(path.join(runtimeDir, 'new-child')), { code: 'ENOENT' });
  const existingChild = path.join(runtimeDir, 'existing-child');
  await fs.mkdir(existingChild, { mode: 0o700 });
  await assert.rejects(readBridgeDescriptor(path.join(link, 'existing-child')), { code: 'unsafe_runtime_directory' });
  let nestedClose;
  manager.once('closed', () => { nestedClose = manager.close(); });
  const closePromise = manager.close();
  assert.equal(manager.close(), closePromise);
  assert.equal(nestedClose, closePromise);
  await closePromise;
  await assert.rejects(fs.stat(descriptorPath), { code: 'ENOENT' });
  await assert.rejects(manager.waitConnected(), { code: 'desktop_bridge_closed' });
});

test('only exact native size errors propagate as a safe adapter retry code', async t => {
  const { runtimeDir, manager } = await fixture(t);
  manager.selectThread('synthetic-a');
  const nativeErrors = [
    'Thread history exceeds the read size limit. Try fewer turns. A single oversized turn cannot be read by this tool.',
    'Thread history exceeds the read size limit. Update Codex to use paginated history reads.',
    'Tool response exceeds the size limit. Request fewer turns or omit outputs. A single oversized turn cannot be returned by this tool.',
    'secret synthetic response exceeds the size limit',
  ];
  const bridge = await startDesktopBridge({ runtimeDir, sourceThreadId: 'synthetic-source', nativeRequest: async method => {
    if (method === 'tools/list') return { tools: [{ name: 'read_thread' }] };
    return { success: false, contentItems: [{ type: 'inputText', text: nativeErrors.shift() }] };
  } });
  t.after(() => bridge.close());
  await assert.rejects(manager.readPage('synthetic-a', {}), { code: 'DESKTOP_APP_RESPONSE_TOO_LARGE' });
  await assert.rejects(manager.readPage('synthetic-a', {}), { code: 'DESKTOP_APP_RESPONSE_TOO_LARGE' });
  await assert.rejects(manager.readPage('synthetic-a', {}), { code: 'DESKTOP_APP_RESPONSE_TOO_LARGE' });
  await assert.rejects(manager.readPage('synthetic-a', {}), error => error.code === 'desktop_read_failed' && !error.message.includes('secret'));
  assert.equal(manager.connected, true);
});

test('native framed RPC hides arbitrary errors and recognizes only exact size failures', async t => {
  const runtimeDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'co2-native-client-test-')));
  const pipePath = path.join(runtimeDir, 'native.sock');
  let response = { jsonrpc: '2.0', id: 1, error: { message: 'Thread history exceeds the read size limit. Try fewer turns. A single oversized turn cannot be read by this tool.' } };
  const server = net.createServer(socket => socket.once('data', () => {
    const body = Buffer.from(JSON.stringify(response));
    const frame = Buffer.alloc(4 + body.length);
    frame.writeUInt32LE(body.length); body.copy(frame, 4); socket.end(frame);
  }));
  await new Promise(resolve => server.listen(pipePath, resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await fs.rm(runtimeDir, { recursive: true, force: true }); });
  const request = createNativeDesktopClient(pipePath);
  await assert.rejects(request('tools/call', {}), { code: 'DESKTOP_APP_RESPONSE_TOO_LARGE' });
  response = { jsonrpc: '2.0', id: 1, error: { message: 'Tool response exceeds the size limit. Request fewer turns or omit outputs. A single oversized turn cannot be returned by this tool.' } };
  await assert.rejects(request('tools/call', {}), { code: 'DESKTOP_APP_RESPONSE_TOO_LARGE' });
  response = { jsonrpc: '2.0', id: 1, error: { message: 'secret diagnostic' } };
  await assert.rejects(request('tools/call', {}), error => error.code === 'desktop_rpc_failed' && !error.message.includes('secret'));
  for (const [message, code] of [
    ['Thread history did not return full turn items', 'DESKTOP_APP_READ_HISTORY_INCOMPLETE'],
    ['read_thread received invalid arguments: expected a synthetic cursor.', 'DESKTOP_APP_READ_ARGUMENTS_REJECTED'],
    ["Item cursor does not match this thread's history", 'DESKTOP_APP_READ_CURSOR_INVALID'],
    ['Item cursor no longer matches this turn', 'DESKTOP_APP_READ_CURSOR_INVALID'],
    ['No Codex thread found for threadId: synthetic-private-thread', 'DESKTOP_APP_READ_THREAD_UNAVAILABLE'],
    ['Could not determine whether Codex thread synthetic-private-thread exists. Unavailable or failed hosts: synthetic-private-host', 'DESKTOP_APP_READ_THREAD_UNAVAILABLE'],
  ]) {
    response = { jsonrpc: '2.0', id: 1, error: { message } };
    await assert.rejects(request('tools/call', {}), error => error.code === code && error.message === code);
  }
  response = { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'private invalid parameter detail' } };
  await assert.rejects(request('tools/call', {}), { code: 'DESKTOP_APP_READ_ARGUMENTS_REJECTED', message: 'DESKTOP_APP_READ_ARGUMENTS_REJECTED' });
});

test('ambiguous or malformed native failures cannot trigger a smaller read through their text', async t => {
  const { runtimeDir, manager } = await fixture(t);
  manager.selectThread('synthetic-a');
  const size = 'Thread item pages exceed their shared size limit';
  const results = [
    { contentItems: [{ type: 'inputText', text: size }] },
    { success: false, contentItems: [{ type: 'inputText', text: size }, { type: 'inputText', text: 'private other failure' }] },
    { success: false, contentItems: [{ type: 'inputText', text: `private prefix ${size}` }] },
    { success: false, contentItems: 'private malformed content' },
  ];
  const bridge = await startDesktopBridge({ runtimeDir, sourceThreadId: 'synthetic-source', nativeRequest: async method => {
    if (method === 'tools/list') return { tools: [{ name: 'read_thread' }] };
    return results.shift();
  } });
  t.after(() => bridge.close());
  for (let i = 0; i < 4; i++) await assert.rejects(manager.readPage('synthetic-a', {}), error =>
    error.code === 'desktop_read_failed' && error.message === 'desktop_read_failed');
  assert.equal(manager.connected, true);
});

test('native read failures retain only their fixed category through the selected bridge', async t => {
  const { runtimeDir, manager } = await fixture(t);
  manager.selectThread('synthetic-a');
  const failures = [
    ['Thread history did not return full turn items', 'DESKTOP_APP_READ_HISTORY_INCOMPLETE'],
    ['read_thread received invalid arguments: synthetic invalid parameter.', 'DESKTOP_APP_READ_ARGUMENTS_REJECTED'],
    ["Item cursor does not match this thread's history", 'DESKTOP_APP_READ_CURSOR_INVALID'],
    ['Item cursor no longer matches this turn', 'DESKTOP_APP_READ_CURSOR_INVALID'],
    ['No Codex thread found for threadId: synthetic-private-thread', 'DESKTOP_APP_READ_THREAD_UNAVAILABLE'],
    ['Could not determine whether Codex thread synthetic-private-thread exists. Unavailable or failed hosts: synthetic-private-host', 'DESKTOP_APP_READ_THREAD_UNAVAILABLE'],
  ];
  const pending = failures.map(([text]) => text);
  const bridge = await startDesktopBridge({ runtimeDir, sourceThreadId: 'synthetic-source', nativeRequest: async method => {
    if (method === 'tools/list') return { tools: [{ name: 'read_thread' }] };
    return { success: false, contentItems: [{ type: 'inputText', text: pending.shift() }] };
  } });
  t.after(() => bridge.close());
  for (const [, code] of failures) await assert.rejects(manager.readPage('synthetic-a', {}), error =>
    error.code === code && error.message === code);
  assert.equal(manager.connected, true);
  await assert.rejects(manager.readPage('synthetic-private-thread', {}), { code: 'thread_not_selected' });
});

test('the plugin refuses a remote host or incompatible schema despite a matching thread id', async t => {
  const { runtimeDir, manager } = await fixture(t);
  manager.selectThread('synthetic-a');
  let page = { schemaVersion: 1, thread: { id: 'synthetic-a', hostId: 'remote' }, turns: [] };
  const bridge = await startDesktopBridge({ runtimeDir, sourceThreadId: 'synthetic-source', nativeRequest: async method => method === 'tools/list'
    ? { tools: [{ name: 'read_thread' }] }
    : { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(page) }] } });
  t.after(() => bridge.close());
  await assert.rejects(manager.readPage('synthetic-a', {}), { code: 'desktop_thread_mismatch' });
  page = { ...page, schemaVersion: 2, thread: { id: 'synthetic-a', hostId: 'local' } };
  await assert.rejects(manager.readPage('synthetic-a', {}), { code: 'desktop_thread_mismatch' });
});

test('connection waiting can be cancelled without leaving listeners', async t => {
  const { manager } = await fixture(t);
  const controller = new AbortController();
  const promise = manager.waitConnected({ signal: controller.signal });
  controller.abort(new Error('synthetic cancellation'));
  await assert.rejects(promise, /synthetic cancellation/);
  await assert.rejects(manager.waitConnected({ timeoutMs: 5 }), { code: 'desktop_bridge_connect_timeout' });
  assert.equal(manager.eventEmitter.listenerCount('connected'), 0);
});

test('an authenticated MCP process follows a new manager generation without another tool call', async t => {
  const { runtimeDir, manager } = await fixture(t);
  const calls = [];
  const controller = createDesktopBridgeController({ runtimeDir, nativeRequest: catalogOrRead(calls), pollMs: 5 });
  t.after(() => controller.close());
  manager.selectThread('synthetic-selected');
  await Promise.all([controller.start('synthetic-source'), controller.start('synthetic-source')]);
  assert.equal(calls.filter(call => call.method === 'tools/list').length, 1);
  await manager.reconnect();
  await manager.waitConnected({ timeoutMs: 1000 });
  assert.equal(manager.sourceThreadId, 'synthetic-source');
  assert.equal((await manager.readPage('synthetic-selected', {})).thread.id, 'synthetic-selected');
  await assert.rejects(manager.readPage('not-selected', {}), { code: 'thread_not_selected' });
  assert.equal(calls.filter(call => call.method === 'tools/list').length, 2);
  const closePromise = controller.close();
  assert.equal(controller.close(), closePromise);
  await closePromise;
  await manager.reconnect();
  await assert.rejects(manager.waitConnected({ timeoutMs: 30 }), { code: 'desktop_bridge_connect_timeout' });
});

test('a new genuine tool caller replaces the same-generation stream and preserves only selected targets', async t => {
  const { runtimeDir, manager, descriptor } = await fixture(t);
  const calls = [];
  const controller = createDesktopBridgeController({ runtimeDir, nativeRequest: catalogOrRead(calls), pollMs: 5 });
  t.after(() => controller.close());
  manager.selectThread('synthetic-selected');
  await controller.start('synthetic-source-before');
  await manager.readPage('synthetic-selected', {});
  await controller.start('synthetic-source-after');
  assert.equal(manager.sourceThreadId, 'synthetic-source-after');
  assert.equal((await readBridgeDescriptor(runtimeDir)).generation, descriptor.generation);
  await manager.readPage('synthetic-selected', {});
  await assert.rejects(manager.readPage('not-selected', {}), { code: 'thread_not_selected' });
  assert.deepEqual(calls.filter(call => call.method === 'tools/call').map(call => call.params.threadId),
    ['synthetic-source-before', 'synthetic-source-after']);
  assert.equal(calls.filter(call => call.method === 'tools/list').length, 2);
  await controller.start('synthetic-source-after');
  assert.equal(calls.filter(call => call.method === 'tools/list').length, 2, 'an unchanged genuine caller still reuses its stream');
});

test('automatic recovery requires genuine source metadata and never retries a failed generation', async t => {
  const { runtimeDir, manager } = await fixture(t);
  let catalogCalls = 0;
  const controller = createDesktopBridgeController({ runtimeDir, pollMs: 5, nativeRequest: async method => {
    assert.equal(method, 'tools/list');
    catalogCalls += 1;
    if (catalogCalls === 1) throw Object.assign(new Error('synthetic native rejection'), { code: 'desktop_ipc_unavailable' });
    return { tools: [{ name: 'read_thread' }] };
  } });
  t.after(() => controller.close());
  await assert.rejects(controller.start(undefined), { code: 'desktop_source_thread_required' });
  await manager.reconnect();
  await assert.rejects(manager.waitConnected({ timeoutMs: 25 }), { code: 'desktop_bridge_connect_timeout' });
  assert.equal(catalogCalls, 0);
  await assert.rejects(controller.start('synthetic-source'), { code: 'desktop_ipc_unavailable' });
  await assert.rejects(manager.waitConnected({ timeoutMs: 25 }), { code: 'desktop_bridge_connect_timeout' });
  assert.equal(catalogCalls, 1);
  await manager.reconnect();
  await manager.waitConnected({ timeoutMs: 1000 });
  assert.equal(catalogCalls, 2);
  assert.equal(manager.sourceThreadId, 'synthetic-source');
});

test('a genuine tool call made after manager timeout connects when a new descriptor appears', async t => {
  const runtimeDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'co2-late-manager-test-')));
  const calls = [];
  const controller = createDesktopBridgeController({ runtimeDir, nativeRequest: catalogOrRead(calls), pollMs: 5 });
  let manager;
  t.after(async () => { await controller.close(); await manager?.close(); await fs.rm(runtimeDir, { recursive: true, force: true }); });
  await assert.rejects(controller.start('synthetic-late-source'), { code: 'ENOENT' });
  assert.equal(calls.length, 0);
  manager = createDesktopAppBridge({ runtimeDir });
  await manager.ready;
  manager.selectThread('synthetic-selected');
  await manager.waitConnected({ timeoutMs: 1000 });
  assert.equal(manager.sourceThreadId, 'synthetic-late-source');
  assert.equal((await manager.readPage('synthetic-selected', {})).thread.id, 'synthetic-selected');
  assert.equal(calls.filter(call => call.method === 'tools/list').length, 1);
  await manager.reconnect();
  await manager.waitConnected({ timeoutMs: 1000 });
  assert.equal(manager.sourceThreadId, 'synthetic-late-source');
  assert.equal(calls.filter(call => call.method === 'tools/list').length, 2);
});

test('only the bridge App exposes start and reports waiting before a real connection', async t => {
  const runtimeDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'co2-mcp-status-test-')));
  const pipePath = path.join(runtimeDir, 'native.sock');
  let manager, nativeCalls = 0;
  const native = net.createServer(socket => socket.once('data', bytes => {
    assert.equal(JSON.parse(bytes.subarray(4)).method, 'tools/list');
    nativeCalls += 1;
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'read_thread' }] } }));
    const frame = Buffer.alloc(4 + body.length); frame.writeUInt32LE(body.length); body.copy(frame, 4); socket.end(frame);
  }));
  await new Promise(resolve => native.listen(pipePath, resolve));
  t.after(async () => { await manager?.close(); await new Promise(resolve => native.close(resolve)); await fs.rm(runtimeDir, { recursive: true, force: true }); });
  const request = mcpProcess(t, { runtimeDir, pipePath });
  const params = { name: 'start_bridge', arguments: {}, _meta: { threadId: 'synthetic-status-source' } };
  const initialized = await request('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'synthetic', version: '1' }, capabilities: {} });
  const catalog = await request('tools/list');
  assert.deepEqual(initialized.result.capabilities, { tools: {}, resources: {} });
  assert.deepEqual(catalog.result.tools.map(tool => tool.name), ['start_bridge']);
  assert.deepEqual(catalog.result.tools[0]._meta.ui, { resourceUri: 'ui://co2-desktop-bridge/status.html', visibility: ['app'] });
  assert.deepEqual(catalog.result.tools[0]._meta['openai/ui'].entrypoints, [{ type: 'global' }]);
  const waiting = await request('tools/call', params);
  assert.equal(waiting.error, undefined);
  assert.deepEqual(waiting.result.structuredContent, { status: 'waiting', reason: 'manager_not_ready' });
  assert.equal(waiting.result.isError, false);
  assert.equal(nativeCalls, 0);
  manager = createDesktopAppBridge({ runtimeDir });
  await manager.ready;
  await manager.waitConnected({ timeoutMs: 2000 });
  for (const meta of [
    { 'x-codex-turn-metadata': { thread_id: 'synthetic-status-source' } },
    { 'x-codex-turn-metadata': JSON.stringify({ thread_id: 'synthetic-status-source' }) },
    { thread: { id: 'synthetic-status-source' } },
    { codexThreadId: 'synthetic-status-source' },
  ]) {
    const retry = await request('tools/call', { ...params, _meta: meta });
    assert.deepEqual(retry.result.structuredContent, { status: 'connected' });
    assert.doesNotMatch(JSON.stringify(retry.result), /synthetic-status-source|ui:\/\//);
  }
  const connected = await request('tools/call', params);
  assert.deepEqual(connected.result.structuredContent, { status: 'connected' });
  assert.equal(manager.sourceThreadId, 'synthetic-status-source');
  assert.equal(nativeCalls, 1);
});

test('MCP connection errors fail closed without allowing arguments or invalid methods', async t => {
  const { runtimeDir, manager } = await fixture(t);
  const request = mcpProcess(t, { runtimeDir });
  await request('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'synthetic', version: '1' }, capabilities: {} });
  const missingSource = await request('tools/call', { name: 'start_bridge', arguments: {} });
  assert.deepEqual(missingSource.result.structuredContent, { status: 'unavailable', errorCode: 'desktop_source_thread_required' });
  const noNative = await request('tools/call', { name: 'start_bridge', arguments: {}, _meta: { threadId: 'synthetic-source' } });
  assert.deepEqual(noNative.result.structuredContent, { status: 'unavailable', errorCode: 'desktop_pipe_unavailable' });
  assert.equal(noNative.result.isError, false);
  assert.equal(manager.connected, false);
  await fs.chmod(runtimeDir, 0o755);
  const unsafe = await request('tools/call', { name: 'start_bridge', arguments: {}, _meta: { threadId: 'synthetic-source' } });
  assert.deepEqual(unsafe.result.structuredContent, { status: 'unavailable', errorCode: 'unsafe_runtime_directory' });
  assert.equal(unsafe.result.isError, false);
  await fs.chmod(runtimeDir, 0o700);
  for (const args of [{ threadId: 'synthetic-id' }, { thread_id: 'synthetic-id' }, [], null]) {
    const bad = await request('tools/call', { name: 'start_bridge', arguments: args, _meta: { threadId: 'synthetic-source' } });
    assert.equal(bad.error.message, 'invalid_bridge_arguments');
  }
  for (const meta of [{ 'x-codex-turn-metadata': '{' }, { 'x-codex-turn-metadata': { session_id: 'synthetic-id' } }, { threadId: '../bad' }]) {
    const bad = await request('tools/call', { name: 'start_bridge', arguments: {}, _meta: meta });
    assert.equal(bad.result.structuredContent.errorCode, 'desktop_source_thread_required');
  }
  const invalid = await request('not/a/method');
  assert.equal(invalid.result, undefined);
  assert.equal(typeof invalid.error.code, 'number');
});

async function bridgeView(t, openai) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { runtimeDir } = await fixture(t);
  const request = mcpProcess(t, { runtimeDir });
  const resource = await request('resources/read', { uri: 'ui://co2-desktop-bridge/status.html' });
  const script = resource.result.contents[0].text.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  const sent = [], elements = { status: { textContent: '' }, reconnect: {} };
  const parent = { postMessage(message, target) { assert.equal(target, '*'); sent.push(JSON.parse(JSON.stringify(message))); } };
  let receive;
  runInNewContext(script, {
    parent, openai, setTimeout, clearTimeout,
    document: { getElementById(id) { assert.ok(Object.hasOwn(elements, id)); return elements[id]; } },
    addEventListener(name, handler) { assert.equal(name, 'message'); receive = handler; },
  }, { timeout: 1000 });
  const calls = () => sent.filter(message => message.method === 'tools/call');
  const deliver = (data, source = parent) => receive({ source, data: { jsonrpc: '2.0', ...data } });
  const context = url => ({ 'openai/deepLink': { url } });
  const changed = (params, source) => deliver({ method: 'ui/notifications/host-context-changed', params }, source);
  return { sent, elements, calls, deliver, context, changed };
}

test('the App reconnects only for new parent deep links after initialization', async t => {
  const { sent, elements, calls, deliver, context, changed } = await bridgeView(t);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, 'ui/initialize');
  changed(context('/?nonce=initial'));
  elements.reconnect.onclick();
  deliver({ id: 'co2-init', result: { hostContext: context('/?nonce=forged') } }, {});
  assert.equal(calls().length, 0);

  deliver({ id: 'co2-init', result: { hostContext: context('/?nonce=initial') } });
  assert.equal(calls().length, 1);
  assert.equal(sent.filter(message => message.method === 'ui/notifications/initialized').length, 1);
  changed(context('/?nonce=initial'));
  changed({ theme: 'dark', containerDimensions: { width: 800, height: 600 } });
  changed({ 'openai/deepLink': { url: '' } });
  changed({ hostContext: context('/?nonce=wrong-shape') });
  changed(context('/?nonce=forged'), {});
  deliver({ jsonrpc: '1.0', method: 'ui/notifications/host-context-changed', params: context('/?nonce=invalid-rpc') });
  assert.equal(calls().length, 1);

  changed(context('/?nonce=next'));
  changed(context('/?nonce=next'));
  changed({ theme: 'light', ...context('/?nonce=next') });
  deliver({ id: 'co2-init', result: { hostContext: context('/?nonce=duplicate-init') } });
  assert.equal(calls().length, 2);
  // The URL is only an opaque trigger: no navigation or thread scope is derived from it.
  changed(context('opaque:thread=must-not-be-selected'));
  assert.equal(calls().length, 3);
  elements.reconnect.onclick();
  assert.equal(calls().length, 4);
  for (const call of calls()) assert.deepEqual(call.params, { name: 'start_bridge', arguments: {} });
});

const forkSourceId = '11111111-1111-4111-8111-111111111111', forkTargetId = '22222222-2222-4222-8222-222222222222';
const forkTool = { name: 'fork_thread', inputSchema: { properties: {
  threadId: { type: 'string' }, environment: { anyOf: [{ properties: { type: { enum: ['same-directory'] } } }] },
} } };
test('a live pre-fork plugin cannot monopolize a manager upgraded in place', async t => {
  const { runtimeDir, manager, descriptor } = await fixture(t);
  const legacy = await connectRaw(descriptor);
  t.after(() => legacy.request.destroy());
  assert.equal(manager.forkSupport, 'legacy');
  assert.equal(manager.supportsFork, false);
  manager.selectThread(forkSourceId);
  const events = [];
  for (const event of ['connected', 'disconnected', 'capabilities-changed']) manager.on(event, () => events.push(event));
  const attempt = async (fields, headers = {}) => {
    const peer = await connectRaw(descriptor, headers, JSON.stringify({ type: 'hello', protocol: 1,
      generation: descriptor.generation, sourceThreadId: 'other', itemPaging: true, ...fields }) + '\n');
    peer.request.destroy();
    return peer.response.statusCode;
  };
  assert.equal(await attempt({ forkThread: true }, { Authorization: 'Bearer invalid' }), 403);
  assert.equal(await attempt({ forkThread: true }, { Origin: 'http://invalid' }), 403);
  for (const forkThread of [undefined, false, 'true']) assert.equal(await attempt({ forkThread }), 409);
  assert.equal(manager.sourceThreadId, 'synthetic-source');
  const calls = [];
  const plugin = await startDesktopBridge({ runtimeDir, sourceThreadId: 'updated-plugin',
    nativeRequest: async (method, params) => method === 'tools/list'
      ? { tools: [{ name: 'read_thread' }, forkTool] } : catalogOrRead(calls)(method, params) });
  t.after(() => plugin.close());
  assert.equal(manager.forkSupport, 'native');
  assert.equal(manager.sourceThreadId, 'updated-plugin');
  assert.deepEqual(events, ['capabilities-changed']);
  assert.deepEqual(calls, [], 'negotiation never reads a conversation');
  assert.equal((await manager.readPage(forkSourceId, {})).thread.id, forkSourceId);
  await assert.rejects(manager.readPage(forkTargetId, {}), { code: 'thread_not_selected' });
  assert.equal(await attempt({ forkThread: true }), 409);
  assert.equal(manager.sourceThreadId, 'updated-plugin');
});

test('a competing plugin cannot interrupt an in-flight read or reduce paging support', async t => {
  const { runtimeDir, manager, descriptor } = await fixture(t);
  const old = await connectRaw(descriptor, {}, JSON.stringify({ type: 'hello', protocol: 1, generation: descriptor.generation,
    sourceThreadId: 'legacy', itemPaging: true }) + '\n');
  t.after(() => old.request.destroy());
  const peer = await connectRaw(descriptor, {}, JSON.stringify({ type: 'hello', protocol: 1, generation: descriptor.generation,
    sourceThreadId: 'reduced', forkThread: true }) + '\n');
  assert.equal(peer.response.statusCode, 409); peer.request.destroy();
  manager.selectThread(forkSourceId);
  const reading = manager.readPage(forkSourceId, {});
  await assert.rejects(startDesktopBridge({ runtimeDir, sourceThreadId: 'new-plugin',
    nativeRequest: async () => ({ tools: [{ name: 'read_thread' }, forkTool] }) }), { code: 'manager_connection_rejected' });
  assert.equal(manager.sourceThreadId, 'legacy');
  assert.equal(manager.connected, true);
  const rejected = assert.rejects(reading, { code: 'desktop_bridge_reconnecting' });
  await manager.reconnect();
  await rejected;
});

test('the native bridge sends only a selected source and same-directory to fork_thread, never a prompt or a worktree', async t => {
  const { runtimeDir, manager } = await fixture(t), calls = [];
  const valid = { status: 'created', synchronization: { status: 'complete' }, environment: { type: 'same-directory' },
    sourceThreadId: forkSourceId, threadId: forkTargetId, continuation: 'Private host detail' };
  let reply = valid;
  const bridge = await startDesktopBridge({ runtimeDir, sourceThreadId: 'fixture-bridge', nativeRequest: async (method, request) => {
    if (method === 'tools/list') return { tools: [{ name: 'read_thread' }, forkTool] };
    calls.push({ method, request });
    return reply === false ? { success: false } : { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(reply) }] };
  } });
  t.after(() => bridge.close()); await manager.waitConnected();
  assert.equal(manager.supportsFork, true);
  await assert.rejects(manager.forkThread(forkSourceId), { code: 'thread_not_selected' });
  manager.selectThread(forkSourceId);
  assert.deepEqual(calls, []);
  assert.equal(await manager.forkThread(forkSourceId), forkTargetId);
  assert.equal(calls.length, 1);
  const { method, request } = calls[0];
  assert.equal(method, 'tools/call'); assert.equal(request.tool, 'fork_thread');
  assert.equal(request.threadId, 'fixture-bridge'); assert.equal(request.hostId, 'local');
  assert.deepEqual(request.arguments, { threadId: forkSourceId, environment: { type: 'same-directory' } });
  await assert.rejects(manager.readPage(forkTargetId, {}), { code: 'thread_not_selected' });
  for (const bad of [{ threadId: forkSourceId }, { threadId: 'not-an-id' }, { sourceThreadId: forkTargetId }, { status: 'pending' },
    { environment: { type: 'worktree' } }, { synchronization: { status: 'failed' } }, { synchronization: null }]) {
    reply = { ...valid, ...bad };
    await assert.rejects(manager.forkThread(forkSourceId), { code: 'desktop_fork_unknown' });
  }
  reply = false;
  await assert.rejects(manager.forkThread(forkSourceId), { code: 'desktop_fork_rejected', outcome: 'rejected' });
  assert.ok(calls.every(call => call.request.tool === 'fork_thread'));
});

test('an incompatible native fork schema disables only forking and preserves ordinary Desktop reads', async t => {
  const { runtimeDir, manager } = await fixture(t), calls = [];
  const bridge = await startDesktopBridge({ runtimeDir, sourceThreadId: 'synthetic', nativeRequest: async (method, params) =>
    method === 'tools/list' ? { tools: [{ name: 'read_thread' }, { name: 'fork_thread', inputSchema: { properties: {
      threadId: { type: 'string' }, environment: { anyOf: [null, { properties: { type: { enum: 'same-directory' } } }] },
    } } }] } : catalogOrRead(calls)(method, params) });
  t.after(() => bridge.close()); await manager.waitConnected();
  manager.selectThread(forkSourceId); assert.equal(manager.supportsFork, false);
  await assert.rejects(manager.forkThread(forkSourceId), { outcome: 'notSubmitted' });
  assert.equal((await manager.readPage(forkSourceId, {})).thread.id, forkSourceId);
  assert.deepEqual(calls.map(c => c.params.tool), ['read_thread']);
});

const connectedResult = { structuredContent: { status: 'connected' } };
const dismissals = sent => sent.filter(message => message.method === 'ui/notifications/request-teardown');

test('only a fresh authenticated result requests dismissal and teardown leaves no timers or new calls', async t => {
  let closes = 0;
  const { sent, elements, calls, deliver, context, changed } = await bridgeView(t, { requestClose() { closes++; } });
  deliver({ id: 'co2-init', result: { hostContext: context('/?nonce=one') } });
  changed(context('/?nonce=two'));
  const [old, current] = calls();
  deliver({ id: old.id, result: connectedResult });
  deliver({ id: current.id, result: connectedResult }, {});
  deliver({ method: 'ui/notifications/tool-result', params: connectedResult });
  assert.equal(dismissals(sent).length, 0);
  assert.equal(elements.reconnect.hidden, true);
  deliver({ id: current.id, result: connectedResult });
  deliver({ id: current.id, result: connectedResult });
  assert.deepEqual(dismissals(sent), [{ jsonrpc: '2.0', method: 'ui/notifications/request-teardown', params: {} }]);
  assert.match(elements.status.textContent, /已连接/);
  assert.equal(elements.reconnect.hidden, true);
  deliver({ id: 7, method: 'ui/resource-teardown', params: {} });
  assert.deepEqual(sent.at(-1), { jsonrpc: '2.0', id: 7, result: {} });
  changed(context('/?nonce=three'));
  t.mock.timers.tick(60000);
  assert.equal(closes, 0);
  assert.equal(calls().length, 2);
});

test('failures offer a safe retry and never dismiss, including a late success after timeout', async t => {
  const { sent, elements, calls, deliver } = await bridgeView(t);
  deliver({ id: 'co2-init', result: {} });
  for (const [reply, text] of [
    [{ result: { structuredContent: { status: 'waiting' } } }, /请打开 Co²/],
    [{ result: { structuredContent: { status: 'unavailable', errorCode: 'desktop_request_timeout' } } }, /响应超时/],
    [{ result: { ...connectedResult, isError: true } }, /连接失败/],
    [{ error: { message: 'private' } }, /连接失败/],
    [{ result: { structuredContent: { status: 'unavailable', errorCode: 'private' } } }, /连接失败/],
  ]) {
    deliver({ id: calls().at(-1).id, ...reply });
    assert.match(elements.status.textContent, text);
    assert.doesNotMatch(elements.status.textContent, /private/);
    assert.equal(elements.reconnect.hidden, false);
    elements.reconnect.onclick();
  }
  t.mock.timers.tick(30000);
  deliver({ id: calls().at(-1).id, result: connectedResult });
  assert.match(elements.status.textContent, /连接超时/);
  assert.equal(elements.reconnect.hidden, false);
  assert.equal(dismissals(sent).length, 0);
  elements.reconnect.onclick();
  deliver({ id: calls().at(-1).id, result: connectedResult });
  t.mock.timers.tick(60000);
  assert.equal(dismissals(sent).length, 1);
  assert.match(elements.status.textContent, /返回原会话/);
});

test('an older host can close a successful view, but a new deep link cancels the prior fallback', async t => {
  let closes = 0;
  const { calls, deliver, context, changed } = await bridgeView(t, { requestClose() { closes++; } });
  deliver({ id: 'co2-init', result: {} });
  deliver({ id: calls().at(-1).id, result: connectedResult });
  changed(context('/?nonce=next'));
  t.mock.timers.tick(1000);
  assert.equal(closes, 0);
  deliver({ id: calls().at(-1).id, result: connectedResult });
  t.mock.timers.tick(1000);
  assert.equal(closes, 1);
});

test('a recovery hint is authenticated, scoped to one generation and grants no read access', async t => {
  const { manager, descriptor } = await fixture(t);
  function hint(headers = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: descriptor.port, path: '/bridge/recovering', method: 'POST',
        headers: { Authorization: `Bearer ${descriptor.token}`, 'X-Co2-Generation': descriptor.generation,
          'Content-Length': 0, ...headers } }, res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject);
      req.end();
    });
  }
  assert.equal(await hint({ Authorization: 'Bearer invalid' }), 403);
  assert.equal(await hint({ Origin: 'http://example.invalid' }), 403);
  assert.equal(await hint({ Host: 'example.invalid' }), 403);
  assert.equal(manager.hasSourceContext, false);
  assert.equal(await hint(), 204);
  assert.equal(manager.hasSourceContext, true);
  assert.equal(manager.connected, false);
  assert.equal(manager.sourceThreadId, null);
  manager.selectThread('synthetic-selected');
  await assert.rejects(manager.readPage('synthetic-selected', {}), { code: 'desktop_bridge_disconnected' });
  await manager.reconnect();
  assert.equal(await hint(), 403);
  assert.equal(manager.hasSourceContext, false);
});
