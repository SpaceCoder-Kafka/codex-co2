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
import { ScopedThread } from '../lib/scoped-thread.mjs';
import { SharedRoom, secret } from '../lib/host.mjs';
import { startRelay } from '../lib/relay.mjs';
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

test('real bridge, adapter and scope compose through startup, selected read and queued acknowledgement', async t => {
  const fixtureDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'co2-desktop-stack-')));
  const runtimeDir = path.join(fixtureDir, '.coop');
  const manager = createDesktopAppBridge({ runtimeDir });
  let plugin, attachment, scoped;
  t.after(async () => { scoped?.close(); attachment?.close(); plugin?.close(); await manager.close(); await fs.rm(fixtureDir, { recursive: true, force: true }); });
  const target = randomUUID(), source = randomUUID(); let reads = 0, writes = 0;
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
  attachment = await attachDesktopApp({ bridge: manager, catalog: { contains: async id => id === target, list: async () => [],
    titleFor: async id => { assert.equal(id, target); return 'Synthetic imported title'; } },
    queue: { submit: async request => { assert.equal(request.canDispatch(), true); writes++;
      return { id: randomUUID(), clientUserMessageId: request.clientUserMessageId, wakePending: true }; } },
    launchBridge: async () => { plugin = await startDesktopBridge({ runtimeDir, sourceThreadId: source, nativeRequest }); }, pollIntervalMs: 10000 });
  assert.equal(reads, 0);
  const selection = await attachment.selectThread(target);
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
      { id: 'imported', status: 'completed', items: [user('imported-message', messages[0].text),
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
  const snapshot = await until(() => frames.find(item => item?.type === 'snapshot' && item.items.length === 2));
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
    if (index === 0) assert.equal(message.receiptName, 'Synthetic guest');
    else {
      assert.equal(message.author.name, 'Synthetic guest');
      assert.equal(message.receiptName, undefined);
    }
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
