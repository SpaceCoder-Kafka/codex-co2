import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { createDesktopAppBridge } from '../lib/desktop-app-bridge.mjs';
import { startDesktopBridge } from '../plugins/co2-desktop-bridge/server.mjs';
import { attachDesktopApp } from '../lib/desktop-app-adapter.mjs';
import { createDesktopAppLauncher } from '../lib/desktop-app-launcher.mjs';
import { ScopedThread } from '../lib/scoped-thread.mjs';
import { SharedRoom, startOwner, secret } from '../lib/host.mjs';
import { startRelay } from '../lib/relay.mjs';
import { createHostHub } from '../lib/host-hub.mjs';
import { createCodexProvider } from '../lib/codex-provider.mjs';
import { withHostProviders } from '../lib/host-sources.mjs';
import { openShareHistory } from '../lib/share-history.mjs';
import { materializeImportAttachments } from '../lib/import-attachments.mjs';
import { saveImportAttachmentReceipt } from '../lib/import-attachment-receipts.mjs';
import { sealedGuest } from './helpers/e2ee-peers.mjs';

async function until(predicate) {
  for (let end = Date.now() + 6000; Date.now() < end;) {
    const result = predicate();
    if (result) return result;
    await delay(10);
  }
  assert.fail('Timed out waiting for encrypted guest workflow');
}

test('Windows opens the local manager before starting the Desktop bridge or public tunnel', {
  skip: process.platform !== 'win32', timeout: 60000,
}, async t => {
  const fixtureDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'co2-windows-manager-')));
  const resourceRoot = fileURLToPath(new URL('../', import.meta.url));
  const child = spawn(process.execPath, [path.join(resourceRoot, 'bin', 'desktop-service.mjs'),
    '--resource-root', resourceRoot, '--runtime-dir', path.join(fixtureDir, '.coop'),
    '--cloudflared', path.join(fixtureDir, 'absent-cloudflared.exe'), '--attach', '--parent-ready'], {
    env: { ...process.env, USERPROFILE: fixtureDir, HOME: fixtureDir }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = new Promise(resolve => child.once('close', resolve));
  const lines = createInterface({ input: child.stdout });
  const deadline = setTimeout(() => child.kill(), 45000);
  t.after(async () => { clearTimeout(deadline); lines.close(); child.kill(); await exited; await fs.rm(fixtureDir, { recursive: true, force: true }); });
  child.stderr.resume(); child.stdin.on('error', () => {});
  child.stdin.write('CO2_PARENT_READY\n');
  for await (const line of lines) {
    const message = JSON.parse(line);
    assert.notEqual(message.type, 'error', message.message);
    if (message.type !== 'ready') continue;
    const owner = new URL(message.ownerUrl);
    assert.equal(owner.hostname, '127.0.0.1');
    const response = await fetch(owner, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /src="\/owner\.js"/);
    child.stdin.end('{"type":"shutdown"}\n');
    assert.equal(await exited, 0);
    return;
  }
  assert.fail('Windows manager exited before serving its local page');
});

test('new and history invitations through the owner, host protocol and Desktop bridge never navigate a readable session', {
  skip: process.platform === 'win32',
}, async t => {
  const fixtureDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'co2-share-background-')));
  const runtimeDir = path.join(fixtureDir, '.coop'), bridge = createDesktopAppBridge({ runtimeDir });
  let plugin, attachment, hub, provider, owner, relay, history, local;
  t.after(async () => {
    local?.terminate(); await owner?.close(); provider?.stop(); await hub?.close();
    await attachment?.close(); plugin?.close(); await bridge.close(); await relay?.close();
    await history?.flush(); await fs.rm(fixtureDir, { recursive: true, force: true });
  });
  const targets = [randomUUID(), randomUUID()], source = randomUUID(), opened = [], reads = [];
  attachment = await attachDesktopApp({ bridge, catalog: {
    contains: async id => targets.includes(id), list: async () => targets.map(id => ({ id, name: 'Synthetic share' })),
  }, queue: { submit: async () => assert.fail('creating invitations must not submit input') },
  openThread: async id => { opened.push(id); },
  launchBridge: async () => { plugin = await startDesktopBridge({ runtimeDir, sourceThreadId: source,
    nativeRequest: async (method, params) => {
      if (method === 'tools/list') return { tools: [{ name: 'read_thread' }] };
      assert.equal(params.threadId, source);
      const id = params.arguments.threadId; assert.ok(targets.includes(id)); reads.push(id);
      if (params.arguments.itemLimit) return { success: false,
        contentItems: [{ type: 'inputText', text: 'Synthetic optional completion failed' }] };
      return { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({ schemaVersion: 1,
        thread: { id, hostId: 'local', kind: 'codex', status: { type: 'idle' }, title: 'Synthetic share' },
        page: { order: 'newest_first', nextCursor: null, hasMore: false },
        turns: [{ id: 'turn', status: 'completed', items: id === targets[0]
          ? [{ id: 'answer', type: 'agentMessage', text: { unsupported: 'Synthetic private metadata' } }]
          : [
            { id: 'input-summary', type: 'userMessage', truncated: true, preview: 'Synthetic private preview' },
            { id: 'answer-summary', type: 'agentMessage', truncated: true, preview: 'Synthetic private preview' },
            { id: 'tool-summary', type: 'commandExecution', truncated: true, preview: 'Synthetic private preview' },
            { id: 'complete-answer', type: 'agentMessage', text: 'Synthetic response' },
          ] }],
      }) }] };
    } }); }, pollIntervalMs: 10000 });
  hub = createHostHub({ runtimeDir }); await hub.ready;
  provider = createCodexProvider({ attachment, runtimeDirs: [runtimeDir] }).start();
  await until(() => hub.providers().length === 1);
  const backend = withHostProviders({ listThreads: attachment.listThreads, selectThread: attachment.selectThread }, hub);
  const registrationSecret = secret(); relay = await startRelay({ registrationSecret });
  history = await openShareHistory(path.join(runtimeDir, 'history.json'));
  owner = await startOwner({ relayUrl: relay.url, registrationSecret, history,
    listThreads: backend.listThreads, selectThread: backend.selectThread,
    ownerDir: fileURLToPath(new URL('../owner', import.meta.url)),
    rpcFactory: async () => assert.fail('sharing must use the host protocol') });
  local = new WebSocket(owner.baseUrl.replace('http:', 'ws:') + '/owner', { origin: owner.baseUrl });
  const messages = []; local.on('message', bytes => messages.push(JSON.parse(bytes)));
  await once(local, 'open');
  local.send(JSON.stringify({ type: 'auth', token: new URLSearchParams(new URL(owner.url).hash.slice(1)).get('owner') }));
  await until(() => messages.some(m => m.type === 'state'));
  const share = async (threadId, type = 'share') => {
    const offset = messages.length; local.send(JSON.stringify({ type, threadId }));
    const result = await until(() => messages.slice(offset).find(m => m.type === 'share-result' || m.type === 'error'));
    assert.equal(result.type, 'share-result', result.message);
    const room = owner.rooms.get(result.roomId);
    assert.ok(new URL(room.view().inviteUrl).hash.includes('room='));
    const snapshot = room.thread.snapshot;
    if (threadId === targets[0]) assert.equal(snapshot.items[0].text, '格式不支持');
    else {
      assert.equal(snapshot.items.find(item => item.id === 'complete-answer')?.text, 'Synthetic response');
      assert.equal(snapshot.items.find(item => item.id === 'answer-summary')?.text, '格式不支持');
      const input = snapshot.items.find(item => item.id === 'input-summary');
      assert.equal(input?.text, '格式不支持');
      assert.ok(input.author === undefined || input.author.kind === 'unknown');
      assert.equal(input.images, undefined);
      assert.equal(input.files, undefined);
      assert.equal(snapshot.items.some(item => item.id === 'tool-summary'), false);
      assert.equal(snapshot.historyDetailsOmitted, true);
      assert.equal(room.view().historyTruncated, true);
    }
    assert.equal(snapshot.historyTruncated, true);
    assert.ok(!JSON.stringify(room.thread.snapshot).includes('Synthetic private metadata'));
    assert.ok(!JSON.stringify(room.thread.snapshot).includes('Synthetic private preview'));
    assert.deepEqual(opened, [], 'generating an invitation must keep the manager in front');
    return room;
  };
  const first = await share(targets[0]); await share(targets[1]);
  first.close(); await share(targets[0], 'reshare');
  assert.ok(targets.every(id => reads.includes(id)));
  assert.equal(reads.filter(id => id === targets[1]).length, 1,
    'a verified summary page must create an invitation without the failing optional completion');
});

test('owner fork goes through the host hub and Desktop bridge, and only the new thread receives branch messages', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'co2-stack-fork-')));
  const runtimeDir = path.join(root, '.coop'), bridge = createDesktopAppBridge({ runtimeDir });
  const [bridgeThread, a, b] = [randomUUID(), randomUUID(), randomUUID()];
  const known = new Set([a]), reads = [], forks = [], submissions = [];
  let plugin, attachment, hub, provider, owner, relay, local;
  t.after(async () => {
    local?.terminate(); await owner?.close(); provider?.stop(); await hub?.close();
    await attachment?.close(); plugin?.close(); await bridge.close(); await relay?.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const response = data => ({ success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(data) }] });
  const nativeRequest = async (method, params) => {
    if (method === 'tools/list') return { tools: [{ name: 'read_thread' }, { name: 'fork_thread', inputSchema: { properties: {
      threadId: { type: 'string' }, environment: { anyOf: [{ properties: { type: { enum: ['same-directory'] } } }] },
    } } }] };
    assert.equal(params.threadId, bridgeThread);
    const id = params.arguments.threadId;
    assert.ok(known.has(id));
    if (params.tool === 'fork_thread') {
      assert.deepEqual(params.arguments, { threadId: a, environment: { type: 'same-directory' } });
      forks.push(id); known.add(b);
      return response({ status: 'created', sourceThreadId: a, threadId: b, environment: { type: 'same-directory' },
        synchronization: { status: 'complete' } });
    }
    assert.equal(params.tool, 'read_thread'); reads.push(id);
    return response({ schemaVersion: 1, thread: { id, hostId: 'local', kind: 'codex', status: { type: 'idle' } },
      page: { order: 'newest_first', nextCursor: null, hasMore: false },
      turns: [{ id: 'first', status: 'completed', items: [
        { id: 'question', type: 'userMessage', content: [{ type: 'text', text: 'Synthetic question' }] },
        { id: 'answer', type: 'agentMessage', text: 'Synthetic answer' },
      ] }] });
  };
  attachment = await attachDesktopApp({ bridge, catalog: { contains: async id => known.has(id), list: async () => [] },
    queue: { submit: async request => {
      assert.equal(request.canDispatch(), true);
      submissions.push(request.threadId);
      return { id: randomUUID(), clientUserMessageId: request.clientUserMessageId, wakePending: true };
    } }, openThread: async () => assert.fail('do not focus a readable session'),
    launchBridge: async () => { plugin = await startDesktopBridge({ runtimeDir, sourceThreadId: bridgeThread, nativeRequest }); },
    pollIntervalMs: 10000 });
  hub = createHostHub({ runtimeDir }); await hub.ready;
  provider = createCodexProvider({ attachment, runtimeDirs: [runtimeDir] }).start();
  await until(() => hub.providers().length === 1);
  const registrationSecret = secret(); relay = await startRelay({ registrationSecret });
  owner = await startOwner({ runtimeDir, relayUrl: relay.url, registrationSecret, attached: true,
    ...withHostProviders({}, hub), ownerDir: fileURLToPath(new URL('../owner', import.meta.url)),
    rpcFactory: async () => assert.fail('forking must use the Desktop host protocol') });
  local = new WebSocket(owner.baseUrl.replace('http:', 'ws:') + '/owner', { origin: owner.baseUrl });
  const messages = []; local.on('message', bytes => messages.push(JSON.parse(bytes)));
  await once(local, 'open');
  local.send(JSON.stringify({ type: 'auth', token: new URLSearchParams(new URL(owner.url).hash.slice(1)).get('owner') }));
  await until(() => messages.some(m => m.type === 'state'));
  const request = async (type, expected = 'share-result') => {
    const offset = messages.length;
    local.send(JSON.stringify({ type, threadId: a, ...(type === 'fork-status' && { requestId: 1 }) }));
    const reply = await until(() => messages.slice(offset).find(m => m.type === expected || m.type === 'error'));
    assert.equal(reply.type, expected, reply.message);
    return reply;
  };
  assert.equal((await request('fork-status', 'fork-status')).status, 'native');
  assert.deepEqual(reads, []); assert.deepEqual(forks, []);
  const forked = await request('share-fork');
  assert.equal(forked.threadId, b); assert.equal(forked.sourceId, a);
  assert.deepEqual(forks, [a]); assert.ok(reads.includes(a) && reads.includes(b));
  const normal = await request('share');
  assert.equal(normal.threadId, a); assert.notEqual(normal.roomId, forked.roomId);
  assert.deepEqual(submissions, []);
  const branch = owner.rooms.get(forked.roomId).thread;
  assert.equal(branch.snapshot.items.at(-1).text, 'Synthetic answer');
  assert.equal((await branch.submitApproved('Branch only', randomUUID())).kind, 'queued');
  assert.deepEqual(submissions, [b]);
  assert.equal((await owner.rooms.get(normal.roomId).thread.submitApproved('Original only', randomUUID())).kind, 'queued');
  assert.deepEqual(submissions, [b, a]);
});

test('real bridge, adapter and scope compose through selected read, requested focus and queued acknowledgement', async t => {
  const fixtureDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'co2-desktop-stack-')));
  const runtimeDir = path.join(fixtureDir, '.coop');
  const manager = createDesktopAppBridge({ runtimeDir });
  let plugin, attachment, scoped;
  t.after(async () => { scoped?.close(); attachment?.close(); plugin?.close(); await manager.close(); await fs.rm(fixtureDir, { recursive: true, force: true }); });
  const target = randomUUID(), source = randomUUID(), opened = []; let reads = 0, writes = 0;
  const nativeRequest = async (method, params) => {
    if (method === 'tools/list') return { tools: [{ name: 'read_thread' }] };
    assert.equal(params.tool, 'read_thread'); assert.equal(params.threadId, source);
    assert.equal(params.arguments.threadId, target); reads++;
    return { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({ schemaVersion: 1,
      thread: { id: target, hostId: 'local', status: { type: 'idle' } },
      page: { order: 'newest_first', nextCursor: null, hasMore: false },
      turns: [{ id: 'synthetic-turn', status: 'completed', items: [{ id: 'synthetic-message', type: 'agentMessage', text: 'Synthetic response' }] }],
    }) }] };
  };
  const launcher = await createDesktopAppLauncher({ runtimeDir, resourceRoot: fileURLToPath(new URL('../', import.meta.url)),
    executables: { cliPath: process.execPath, nodePath: process.execPath },
    openUrl: async uri => { assert.equal(reads, 1); opened.push(uri); } });
  attachment = await attachDesktopApp({ bridge: manager, catalog: { contains: async id => id === target, list: async () => [],
    titleFor: async id => { assert.equal(id, target); return 'Synthetic imported title'; } },
    queue: { submit: async request => { assert.equal(request.canDispatch(), true); writes++;
      return { id: randomUUID(), clientUserMessageId: request.clientUserMessageId, wakePending: true }; } },
    openThread: id => launcher.openThread(id),
    launchBridge: async () => { plugin = await startDesktopBridge({ runtimeDir, sourceThreadId: source, nativeRequest }); }, pollIntervalMs: 10000 });
  assert.equal(reads, 0);
  const selection = await attachment.selectThread(target, { activate: true });
  assert.deepEqual(opened, [`codex://threads/${target}`]);
  const rpc = selection.openScopedRpc();
  scoped = new ScopedThread({ rpc, threadId: target, ownerName: 'Synthetic host' });
  await scoped.start();
  assert.equal(scoped.snapshot.title, 'Synthetic imported title');
  assert.equal(scoped.snapshot.items[0].text, 'Synthetic response');
  assert.equal(reads, 1, 'a short chat needs one native read from selection through initial polling snapshot');
  const requestId = randomUUID();
  assert.equal((await scoped.submitApproved('Synthetic input', requestId, { canDispatch: () => true })).kind, 'queued');
  await scoped.submitApproved('Synthetic input', requestId, { canDispatch: () => true });
  assert.equal(writes, 1);
  await attachment.selectThread(target, { activate: false });
  await attachment.selectThread(target);
  assert.deepEqual(opened, [`codex://threads/${target}`]);
  plugin.close();
  await new Promise(resolve => rpc.once('closed', resolve));
  assert.equal(scoped.snapshot.status, 'offline');
  await assert.rejects(scoped.submitApproved('Not dispatched', randomUUID(), { canDispatch: () => true }));
  assert.equal(writes, 1);
});

test('native outer size errors traverse the bridge and preserve paged dialogue with omitted-detail limits', async t => {
  const fixtureDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'co2-desktop-size-stack-')));
  const runtimeDir = path.join(fixtureDir, '.coop');
  const manager = createDesktopAppBridge({ runtimeDir });
  let plugin, attachment;
  t.after(async () => { await attachment?.close(); await plugin?.close(); await manager.close(); await fs.rm(fixtureDir, { recursive: true, force: true }); });
  const target = randomUUID(), source = randomUUID(), calls = [];
  const nativeSizeError = 'Tool response exceeds the size limit. Request fewer turns or omit outputs. A single oversized turn cannot be returned by this tool.';
  const nativeRequest = async (method, params) => {
    if (method === 'tools/list') return { tools: [{ name: 'read_thread' }] };
    assert.equal(params.tool, 'read_thread'); assert.equal(params.threadId, source);
    assert.equal(params.arguments.threadId, target);
    const options = params.arguments; calls.push(options);
    if (!options.cursor && options.includeOutputs) return { success: false, contentItems: [{ type: 'inputText', text: nativeSizeError }] };
    const older = options.cursor === 'older';
    return { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({ schemaVersion: 1,
      thread: { id: target, hostId: 'local', title: 'Synthetic sized conversation', status: { type: 'idle' } },
      page: { order: 'newest_first', nextCursor: older ? null : 'older', hasMore: !older },
      turns: [{ id: older ? 'older-turn' : 'newer-turn', status: 'completed', items: older
        ? [{ id: 'older-message', type: 'userMessage', content: [{ type: 'text', text: 'Older unmodified input' }] }]
        : [{ id: 'newer-message', type: 'agentMessage', text: 'Newer unmodified response' }] }],
    }) }] };
  };
  attachment = await attachDesktopApp({ bridge: manager, catalog: { contains: async id => id === target, list: async () => [] },
    queue: { submit: async () => assert.fail('read fallback cannot submit input') },
    launchBridge: async () => { plugin = await startDesktopBridge({ runtimeDir, sourceThreadId: source, nativeRequest }); } });
  await attachment.selectThread(target);
  const { thread } = await (await attachment.rpcFactory()).request('thread/read', { threadId: target });
  assert.equal(thread.historyDetailsOmitted, true); assert.equal(thread.historyTruncated, true);
  assert.deepEqual(thread.turns.map(turn => turn.id), ['older-turn', 'newer-turn']);
  assert.equal(thread.turns[0].items[0].content[0].text, 'Older unmodified input');
  assert.equal(thread.turns[1].items[0].text, 'Newer unmodified response');
  assert.deepEqual(calls.slice(0, 4).map(options => [options.cursor ?? null, options.turnLimit, options.includeOutputs, options.maxOutputCharsPerItem]), [
    [null, 10, true, 20000], [null, 1, true, 20000], [null, 1, false, 0], ['older', 10, true, 20000],
  ]);
  await assert.rejects((await attachment.rpcFactory()).request('thread/read', { threadId: source }), { code: 'DESKTOP_APP_SCOPE' });
});

test('a long Desktop turn retains its original user message across native item pages', async t => {
  const fixtureDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'co2-desktop-item-pages-')));
  const runtimeDir = path.join(fixtureDir, '.coop');
  const manager = createDesktopAppBridge({ runtimeDir });
  let plugin, attachment;
  t.after(async () => { await attachment?.close(); plugin?.close(); await manager.close(); await fs.rm(fixtureDir, { recursive: true, force: true }); });
  const target = randomUUID(), source = randomUUID(), turnId = 'synthetic-long-turn';
  const text = '  First synthetic input in this turn\nStill required in the transcript  ';
  const messages = [
    { id: 'early-user', type: 'userMessage', content: [{ type: 'text', text }] },
    ...Array.from({ length: 35 }, (_, index) => ({ id: `reply-${index}`, type: 'agentMessage', text: `Synthetic reply ${index}` })),
  ];
  const cursor = index => JSON.stringify({ hostId: 'local', threadId: target, turnId, before: { index, id: messages[index].id } });
  const calls = [];
  const nativeRequest = async (method, params) => {
    if (method === 'tools/list') return { tools: [{ name: 'read_thread' }] };
    assert.equal(params.tool, 'read_thread');
    assert.equal(params.threadId, source);
    assert.equal(params.arguments.threadId, target);
    assert.equal(params.arguments.hostId, 'local');
    assert.equal(params.arguments.turnId, undefined, 'bridge validation metadata stays local');
    calls.push(params.arguments.itemCursor);
    let body;
    if (params.arguments.itemCursor === cursor(3)) {
      body = { threadId: target, turnId, items: messages.slice(2, 4), nextItemCursor: cursor(1) };
    } else if (params.arguments.itemCursor === cursor(1)) {
      body = { threadId: target, turnId, items: messages.slice(0, 2), nextItemCursor: null };
    } else {
      assert.equal(params.arguments.itemCursor, undefined);
      body = { schemaVersion: 1, thread: { id: target, hostId: 'local', kind: 'codex', status: { type: 'idle' } },
        page: { order: 'newest_first', nextCursor: null, hasMore: false },
        turns: [{ id: turnId, status: 'completed', items: messages.slice(4), nextItemCursor: cursor(3) }] };
    }
    return { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(body) }] };
  };
  attachment = await attachDesktopApp({ bridge: manager, catalog: { contains: async id => id === target, list: async () => [] },
    queue: { submit: async () => assert.fail('read pagination cannot submit input') },
    launchBridge: async () => { plugin = await startDesktopBridge({ runtimeDir, sourceThreadId: source, nativeRequest }); } });
  const selected = await attachment.selectThread(target);
  const { thread } = await selected.openScopedRpc().request('thread/read', { threadId: target });
  assert.deepEqual(thread.turns[0].items.map(item => item.id), messages.map(item => item.id));
  assert.equal(thread.turns[0].items[0].content[0].text, text);
  assert.equal(thread.historyTruncated, undefined);
  assert.deepEqual(calls, [undefined, cursor(3), cursor(1)]);
});

test('an admitted guest opens a verified imported file and sends across transient Desktop reads without reconnecting', { timeout: 15000 }, async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'co2-guest-bridge-')));
  const runtimeDir = path.join(dir, '.coop');
  const manager = createDesktopAppBridge({ runtimeDir, readTimeoutMs: 180 });
  const registrationSecret = secret(), relay = await startRelay({ registrationSecret });
  let plugin, attachment, room, guest;
  t.after(async () => {
    guest?.terminate(); room?.close(); plugin?.close();
    await attachment?.close(); await manager.close(); await relay.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await manager.ready;
  const target = randomUUID(), workspace = path.join(runtimeDir, 'imported-projects', randomUUID());
  const fileBody = 'Synthetic imported attachment';
  const { messages, savedNames } = await materializeImportAttachments({ messages: [{
    role: 'user', text: 'Original synthetic prompt', attachments: [{ kind: 'file', id: '1'.repeat(64), name: '附件 (sample).txt' }],
  }] }, workspace, async () => Buffer.from(fileBody));
  await saveImportAttachmentReceipt(runtimeDir, target, workspace, messages, savedNames);
  const user = (id, text) => ({ type: 'userMessage', id, content: [{ type: 'text', text }] });
  const input = [], faults = [];
  const hostText = 'Owner message after guest input';
  let hostSent = false;
  let nextRead, lateReply = false, wrongThread = false;
  const nativeRequest = async (method, params) => {
    if (method === 'tools/list') return { tools: [{ name: 'read_thread' }] };
    assert.equal(params.arguments.threadId, target);
    const behavior = nextRead;
    nextRead = null;
    if (behavior === 'late') { await delay(240); lateReply = true; }
    if (behavior === 'timeout') throw Object.assign(new Error('synthetic pipe timeout'), { code: 'desktop_request_timeout' });
    const page = { schemaVersion: 1, thread: { id: wrongThread ? randomUUID() : target, kind: 'codex', hostId: 'local',
      status: input.length ? { type: 'active', activeFlags: [] } : { type: 'idle' } },
    page: { order: 'newest_first', nextCursor: null, hasMore: false },
    turns: [
      ...(hostSent ? [{ id: 'owner-turn', status: 'completed', items: [user('owner-message', hostText)] }] : []),
      ...input.map(({ text, clientId }, i) => ({ id: 'sent-' + i, status: 'inProgress',
        items: [{ ...user('guest-' + i, text), ...(i === 1 ? { clientId } : {}) }] })).reverse(),
      { id: 'unreadable-changes', status: 'completed', items: [{ id: 'missing-changes', type: 'fileChange', status: 'completed' }] },
      { id: 'imported', status: 'completed', items: [user('imported-message', messages[0].text),
        { id: 'mixed-changes', type: 'fileChange', status: 'completed', changes: [
          { path: 'valid.txt', kind: 'update', diff: { text: '-before\n+after', truncated: false } },
          { path: 'unreadable.txt', kind: 'update', diff: { unexpected: 'unreadable output' } },
        ] },
        user('plain-path', 'A path in text ' + path.join(workspace, 'attachments', savedNames[0][0]))] },
    ] };
    return { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(page) }] };
  };
  attachment = await attachDesktopApp({ bridge: manager, catalog: { contains: async id => id === target, list: async () => [] },
    queue: { submit: async request => {
      assert.equal(request.canDispatch(), true);
      nextRead = input.length ? 'timeout' : 'late';
      input.push({ text: request.input[0].text, clientId: request.clientUserMessageId });
      return { id: randomUUID(), clientUserMessageId: request.clientUserMessageId, wakePending: false };
    } },
    launchBridge: async () => { plugin = await startDesktopBridge({ runtimeDir, sourceThreadId: randomUUID(), nativeRequest }); }, pollIntervalMs: 35 });
  await attachment.selectThread(target);
  room = await new SharedRoom({ runtimeDir, threadId: target, relayUrl: relay.url, registrationSecret, ownerName: 'Synthetic owner',
    rpcFactory: attachment.rpcFactory, onDiagnostic: event => {
      if (event.kind === 'desktop-read-failure') faults.push(event.code);
    } }).start();
  guest = new WebSocket(relay.url.replace('http:', 'ws:') + '/guest', { origin: relay.url });
  sealedGuest(guest, { key: room.e2eeKey });
  const frames = [];
  guest.on('message', data => frames.push(JSON.parse(data).payload));
  await once(guest, 'open');
  const send = message => guest.send(JSON.stringify(message));
  send({ type: 'join', roomId: room.roomId, inviteToken: room.inviteToken, name: 'Synthetic guest' });
  const member = await until(() => [...room.guests.values()].find(item => item.status === 'pending'));
  room.admit(member.id, true);
  const snapshot = await until(() => frames.find(item => item?.type === 'snapshot' && item.items.length === 4));
  const diffs = snapshot.items.filter(item => item.kind === 'diff');
  assert.deepEqual(diffs.map(item => [item.invalidChanges, item.summary.fileCount]), [[true, 1], [true, 0]]);
  assert.deepEqual(diffs[0].summary.files.map(file => file.path), ['valid.txt']);
  assert.equal(snapshot.items.find(item => item.id === 'imported-message').text, messages[0].text);
  send({ type: 'activity-request', activityId: diffs[0].detailId });
  const activity = await until(() => frames.find(item => item?.type === 'activity-chunk' && item.activityId === diffs[0].detailId));
  const detail = JSON.parse(Buffer.from(activity.data, 'base64').toString());
  assert.equal(detail.invalidChanges, true);
  assert.deepEqual(detail.files, [{ path: 'valid.txt', kind: 'update', diff: '-before\n+after' }]);
  const ref = snapshot.items.find(item => item.id === 'imported-message').files[0];
  assert.equal(ref.name, '001-附件 (sample).txt');
  assert.equal(snapshot.items.find(item => item.id === 'plain-path').files, undefined);
  send({ type: 'file-request', fileId: ref.id });
  const chunk = await until(() => frames.find(item => item?.type === 'file-chunk' && item.fileId === ref.id));
  assert.equal(Buffer.from(chunk.data, 'base64').toString(), fileBody);
  for (const [index, text] of ['First synthetic guest message', 'Second synthetic guest message'].entries()) {
    const requestId = randomUUID();
    send({ type: 'proposal', requestId, text });
    const receipt = await until(() => frames.find(item => item?.requestId === requestId && item.status === 'queued'));
    assert.equal(receipt.authorName, 'Synthetic guest');
    const observed = await until(() => frames.find(item => item?.type === 'snapshot'
      && item.status === 'running' && item.items.some(item => item.text === text)));
    const message = observed.items.find(item => item.text === text);
    assert.equal(message.author.kind, index === 0 ? 'unknown' : 'guest');
    if (index === 1) assert.equal(message.author.name, 'Synthetic guest');
    assert.equal(Object.hasOwn(message, 'receiptName'), false);
    assert.equal(JSON.stringify(observed).includes(input[index].clientId), false);
    assert.equal(guest.readyState, WebSocket.OPEN);
    assert.equal(room.state, 'online');
  }
  // Use a regular native user item without clientId, as on Windows. The first
  // guest's unresolved native ID must not block a different share-owner input.
  hostSent = true;
  const afterHostSent = await until(() => frames.find(frame =>
    frame?.type === 'snapshot' && frame.items.some(item => item.text === hostText)));
  assert.equal(afterHostSent.items.find(item => item.text === hostText).author?.name, 'Synthetic owner');
  assert.equal(afterHostSent.items.find(item => item.text === hostText).author?.kind, 'host');
  assert.deepEqual(input.map(({ text }) => text), ['First synthetic guest message', 'Second synthetic guest message']);
  assert.equal(lateReply, true);
  wrongThread = true;
  await until(() => room.closed);
  assert.deepEqual(faults, ['desktop_thread_mismatch']);
  assert.equal(manager.connected, true);
});

test('a moving long history still creates an invitation from the verified recent page', async t => {
  const fixtureDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'co2-moving-share-')));
  const runtimeDir = path.join(fixtureDir, '.coop'), bridge = createDesktopAppBridge({ runtimeDir });
  let plugin, attachment, hub, provider, owner, relay, local;
  t.after(async () => {
    local?.terminate(); await owner?.close(); provider?.stop(); await hub?.close();
    await attachment?.close(); plugin?.close(); await bridge.close(); await relay?.close();
    await fs.rm(fixtureDir, { recursive: true, force: true });
  });
  const target = randomUUID(), source = randomUUID(); let starts = 0;
  attachment = await attachDesktopApp({ bridge,
    catalog: { contains: async id => id === target, list: async () => [{ id: target, name: 'Synthetic moving history' }] },
    queue: { submit: async () => assert.fail('an invitation must never submit input') }, pollIntervalMs: 10000,
    launchBridge: async () => { plugin = await startDesktopBridge({ runtimeDir, sourceThreadId: source, nativeRequest: async (method, params) => {
      if (method === 'tools/list') return { tools: [{ name: 'read_thread' }] };
      assert.equal(params.threadId, source); assert.equal(params.arguments.threadId, target);
      if (params.arguments.itemCursor) return { success: false,
        contentItems: [{ type: 'inputText', text: 'Item cursor no longer matches this turn' }] };
      starts++;
      return { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({ schemaVersion: 1,
        thread: { id: target, hostId: 'local', kind: 'codex', title: 'Synthetic moving history', status: { type: 'active', activeFlags: [] } },
        page: { order: 'newest_first', nextCursor: null, hasMore: false },
        turns: [{ id: 'long', status: 'inProgress', items: [{ id: 'recent', type: 'agentMessage', text: 'Verified recent response' }], nextItemCursor: 'older' }],
      }) }] };
    } }); },
  });
  hub = createHostHub({ runtimeDir }); await hub.ready;
  provider = createCodexProvider({ attachment, runtimeDirs: [runtimeDir] }).start();
  await until(() => hub.providers().length === 1);
  const backend = withHostProviders({ listThreads: attachment.listThreads, selectThread: attachment.selectThread }, hub);
  const registrationSecret = secret(); relay = await startRelay({ registrationSecret });
  owner = await startOwner({ relayUrl: relay.url, registrationSecret,
    listThreads: backend.listThreads, selectThread: backend.selectThread, ownerDir: fileURLToPath(new URL('../owner', import.meta.url)) });
  local = new WebSocket(owner.baseUrl.replace('http:', 'ws:') + '/owner', { origin: owner.baseUrl });
  const messages = []; local.on('message', bytes => messages.push(JSON.parse(bytes)));
  await once(local, 'open');
  local.send(JSON.stringify({ type: 'auth', token: new URLSearchParams(new URL(owner.url).hash.slice(1)).get('owner') }));
  await until(() => messages.some(m => m.type === 'state'));
  local.send(JSON.stringify({ type: 'share', threadId: target, ownerName: 'Synthetic owner' }));
  const result = await until(() => messages.find(m => m.type === 'share-result' || m.type === 'error'));
  assert.equal(result.type, 'share-result', result.message);
  const room = owner.rooms.get(result.roomId);
  assert.ok(room.view().inviteUrl.includes('#room='));
  assert.equal(room.thread.snapshot.historyTruncated, true);
  assert.equal(room.view().historyTruncated, true);
  assert.deepEqual(room.thread.snapshot.items.map(item => item.text), ['Verified recent response']);
  assert.equal(starts, 2, 'one fresh snapshot retry precedes the limited-history invitation');
});
