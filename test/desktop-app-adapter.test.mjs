import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { GuestUploads } from '../lib/guest-uploads.mjs';
import { createDesktopUploadHistory } from '../lib/desktop-upload-history.mjs';
import { ScopedThread } from '../lib/scoped-thread.mjs';
import { NATIVE_INPUT_DIGEST, NATIVE_INPUT_ID } from '../lib/user-presentation.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { attachDesktopApp, desktopAppCapabilities } from '../lib/desktop-app-adapter.mjs';

const THREAD = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const CLIENT = '33333333-3333-4333-8333-333333333333';
const page = (id = THREAD, turns = [], nextCursor = null) => ({ schemaVersion: 1,
  thread: { id, hostId: 'local', title: '合成会话', status: { type: 'idle' }, preview: 'do not project', cwd: '/synthetic' },
  page: { order: 'newest_first', limit: 10, nextCursor, hasMore: nextCursor !== null }, turns });
const turn = (id, items = []) => ({ id, status: 'completed', durationMs: 5, items });
const user = (id, text) => ({ id, type: 'userMessage', content: [{ type: 'text', text }] });

class Bridge extends EventEmitter {
  ready = Promise.resolve();
  connected = true;
  selected = new Set();
  selections = [];
  reads = [];
  handler = async id => page(id);
  async selectThread(id) { this.selections.push(id); this.selected.add(id); }
  async readPage(id, options) {
    assert.ok(this.selected.has(id));
    this.reads.push({ id, ...options }); return this.handler(id, options);
  }
  disconnect() { this.connected = false; this.emit('disconnected'); }
  async reconnect() { this.connected = false; }
  close() { this.connected = false; this.emit('closed'); }
}

async function fixture(t, options = {}) {
  const bridge = options.bridge ?? new Bridge(), calls = [], indexed = new Set([THREAD, OTHER]);
  const catalog = { contains: async id => indexed.has(id), list: async () => [...indexed].map(id => ({ id, name: '合成目录项' })) };
  const queue = options.queue ?? { async submit(p) {
    if (!p.canDispatch()) throw Object.assign(new Error('revoked'), { code: 'SUBMISSION_REVOKED', outcome: 'notSubmitted' });
    calls.push(p); return { id: 'native-queue-id', clientUserMessageId: p.clientUserMessageId, wakePending: false };
  } };
  const attachment = await attachDesktopApp({ bridge, catalog, queue, ...options });
  t.after(() => attachment.close());
  return { bridge, calls, indexed, attachment };
}
const submit = (rpc, input = [{ type: 'text', text: '合成访客输入' }], options = { canDispatch: () => true }) =>
  rpc.request('turn/start', { threadId: THREAD, input, clientUserMessageId: CLIENT }, options);

test('catalog membership and explicit selection precede all body reads', async t => {
  const { bridge, attachment, indexed } = await fixture(t);
  const rpc = await attachment.rpcFactory();
  await assert.rejects(rpc.request('thread/read', { threadId: THREAD }), { code: 'DESKTOP_APP_SCOPE' });
  assert.equal(bridge.reads.length, 0);
  indexed.delete(OTHER);
  await assert.rejects(attachment.selectThread(OTHER), { code: 'DESKTOP_APP_SCOPE' });
  assert.deepEqual(bridge.selections, []);
  await attachment.selectThread(THREAD);
  assert.equal((await rpc.request('thread/read', { threadId: THREAD })).thread.id, THREAD);
  assert.equal(bridge.reads.every(call => call.id === THREAD), true);
  assert.equal(attachment.read, undefined);
});

test('pagination preserves complete text and stable IDs without invented identity or attachment capabilities', async t => {
  const bridge = new Bridge();
  const body = '  合成正文\n' + '长'.repeat(22000) + '\n  ';
  const original = { ...user('user-new', body), clientId: CLIENT, createdAt: 123, messageMetadata: { secret: true },
    attachments: [{ fsPath: '/synthetic/private.txt' }], content: [
      { type: 'text', text: body },
      { type: 'localImage', path: '/synthetic/safe.png' },
      { type: 'mention', name: 'not-an-attachment', path: '/synthetic/private.txt' },
      { type: 'localFile', path: '/synthetic/private.txt' },
      { type: 'image', url: 'data:image/png;base64,AAAA', fileId: 'opaque' }, null,
    ] };
  bridge.handler = async (id, { cursor }) => cursor
    ? page(id, [turn('old', [user('user-old', '历史合成消息')])])
    : page(id, [turn('new', [original, { id: 'assistant', type: 'agentMessage', text: body, phase: 'commentary' },
      { id: 'reasoning', type: 'reasoning', content: ['private reasoning'] },
      { id: 'child', type: 'collabAgentToolCall', receiverThreadIds: [OTHER] }])], 'older');
  const { attachment } = await fixture(t, { bridge });
  await attachment.selectThread(THREAD);
  const rpc = await attachment.rpcFactory(), { thread } = await rpc.request('thread/read', { threadId: THREAD, includeTurns: true });
  assert.deepEqual(thread.turns.map(t => t.id), ['old', 'new']);
  assert.equal(thread.turns[1].items[0].content[0].text, body);
  assert.deepEqual(thread.turns[1].items[0].content, [{ type: 'text', text: body }, { type: 'localImage', path: '/synthetic/safe.png' }]);
  assert.equal(thread.turns[1].items[0].clientId, undefined);
  assert.equal(thread.turns[1].items[0].createdAt, undefined);
  assert.equal(thread.turns[1].items[1].text, body);
  assert.equal(thread.turns[1].items.length, 2);
  assert.equal(thread.preview, undefined);
  assert.equal(thread.historyTruncated, undefined);
  assert.deepEqual(bridge.reads[0], { id: THREAD, turnLimit: 10, includeTurns: true, includeOutputs: true, maxOutputCharsPerItem: 20000 });
});

test('structured delegated user input projects only its bounded text and has no upload or author evidence', async t => {
  const bridge = new Bridge(), lookups = [];
  const ordinary = '  合成普通正文\n精确保留  ';
  const delegated = '  合成转交正文\n精确保留  ';
  const attachment = { type: 'localFile', path: path.resolve('synthetic', 'ordinary-receipt.txt') };
  const marked = codexDelegation => ({ type: 'text', text: 'synthetic transport-only text', codexDelegation });
  const valid = { sourceThreadId: 'synthetic-origin-field', sourceOrbitId: 'synthetic-orbit-field', input: delegated };
  const nativeImage = { type: 'localImage', path: path.resolve('synthetic', 'native.png') };
  const oversized = '长'.repeat(Math.floor(desktopAppCapabilities.singleTurnResponseMaxBytes / Buffer.byteLength('长')) + 1);
  bridge.handler = async id => page(id, [turn('turn', [
    { ...user('ordinary', ordinary), clientId: CLIENT },
    { id: 'delegated', type: 'userMessage', clientId: CLIENT, content: [marked(valid)] },
    { id: 'missing-input', type: 'userMessage', content: [marked({ sourceThreadId: 'synthetic-origin-field' })] },
    { id: 'null-delegation', type: 'userMessage', content: [marked(null)] },
    { id: 'oversized', type: 'userMessage', content: [marked({ ...valid, input: oversized })] },
    { id: 'mixed', type: 'userMessage', content: [marked({ input: 42 }), { type: 'text', text: 'safe sibling' }, marked(valid), nativeImage] },
  ])]);
  const uploadHistory = { filesFor: (...args) => { lookups.push(args); return [attachment]; } };
  const { attachment: desktop } = await fixture(t, { bridge, uploadHistory });
  await desktop.selectThread(THREAD);
  const { thread } = await (await desktop.rpcFactory()).request('thread/read', { threadId: THREAD });
  const items = new Map(thread.turns[0].items.map(item => [item.id, item]));

  assert.deepEqual([...items.keys()], ['ordinary', 'delegated', 'mixed']);
  assert.deepEqual(items.get('ordinary').content, [{ type: 'text', text: ordinary }, attachment]);
  assert.equal(Object.hasOwn(items.get('ordinary'), 'displayOnly'), false);
  assert.equal(items.get('ordinary')[NATIVE_INPUT_ID], CLIENT);
  assert.match(items.get('ordinary')[NATIVE_INPUT_DIGEST], /^[a-f0-9]{64}$/);
  assert.deepEqual(items.get('delegated').content, [{ type: 'text', text: delegated }]);
  assert.deepEqual(items.get('mixed').content, [{ type: 'text', text: 'safe sibling' }, { type: 'text', text: delegated }, nativeImage]);
  for (const id of ['delegated', 'mixed']) {
    const item = items.get(id);
    assert.equal(item.displayOnly, true);
    assert.equal(Object.hasOwn(item, NATIVE_INPUT_ID), false);
    assert.equal(Object.hasOwn(item, NATIVE_INPUT_DIGEST), false);
    assert.equal(Object.hasOwn(item, 'source'), false);
  }
  assert.ok(lookups.length > 0 && lookups.every(args => args[0] === THREAD && args[1] === ordinary));
  assert.doesNotMatch(JSON.stringify(thread), /codexDelegation|synthetic transport-only text|synthetic-origin-field|synthetic-orbit-field/);
});

test('a verified mixed summary page shares immediately without optional reads that would fail', async t => {
  const bridge = new Bridge();
  const summary = (id, type) => ({ id, type, truncated: true, preview: 'Synthetic incomplete preview' });
  const toolTypes = ['functionCallOutput', 'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'plan'];
  bridge.handler = async id => {
    if (bridge.reads.length > 1) throw Object.assign(new Error('Synthetic optional completion failure'), { code: 'desktop_read_failed' });
    return page(id, [{ ...turn('new', [user('complete-input', 'Complete input'), summary('input', 'userMessage'),
      summary('answer', 'agentMessage'), ...toolTypes.map(type => summary(`summary-${type}`, type)),
      { id: 'complete-answer', type: 'agentMessage', text: 'Complete answer', phase: 'final_answer' },
      { id: 'complete-command', type: 'commandExecution', command: 'synthetic', status: 'completed',
        output: { text: 'Complete output', truncated: false } }]), nextItemCursor: 'older-items' },
      { ...turn('same-page', [user('same-page-input', 'Same page sibling')]), nextItemCursor: 'other-older-items' }], 'older-turns');
  };
  const { attachment } = await fixture(t, { bridge });
  const diagnostics = [];
  attachment.on('diagnostic', event => diagnostics.push(event));
  const selection = await attachment.selectThread(THREAD);
  const { thread } = await selection.openScopedRpc().request('thread/read', { threadId: THREAD });
  assert.deepEqual(thread.turns.map(turn => turn.id), ['same-page', 'new']);
  assert.equal(thread.turns[0].items[0].content[0].text, 'Same page sibling');
  assert.deepEqual(thread.turns[1].items.map(item => item.id), ['complete-input', 'input', 'answer', 'complete-answer', 'complete-command']);
  assert.equal(thread.turns[1].items[0].content[0].text, 'Complete input');
  assert.deepEqual(thread.turns[1].items[1], { id: 'input', type: 'userMessage',
    content: [{ type: 'text', text: '格式不支持' }], displayOnly: true });
  assert.deepEqual(thread.turns[1].items[2], { id: 'answer', type: 'agentMessage', text: '格式不支持' });
  assert.deepEqual(thread.turns[1].items[3], { id: 'complete-answer', type: 'agentMessage', text: 'Complete answer', phase: 'final_answer' });
  assert.equal(thread.turns[1].items[4].aggregatedOutput, 'Complete output');
  assert.equal(thread.turns[1].items[4].activityTruncated, undefined);
  assert.equal(thread.historyTruncated, true);
  assert.equal(thread.historyDetailsOmitted, true);
  assert.doesNotMatch(JSON.stringify({ thread, diagnostics }), /incomplete preview|summary-functionCallOutput|summary-commandExecution/);
  assert.deepEqual(bridge.reads.map(({ cursor, itemCursor, turnLimit, itemLimit }) =>
    [cursor ?? null, itemCursor ?? null, turnLimit ?? null, itemLimit ?? null]), [[null, null, 10, null]]);
  assert.deepEqual(diagnostics, [
    ...['userMessage', 'agentMessage'].map(itemType => ({ event: 'desktop-message-format',
      code: 'DESKTOP_APP_MESSAGE_SUMMARY', itemType, fallback: 'placeholder' })),
    ...toolTypes.map(itemType => ({ event: 'desktop-message-format',
      code: 'DESKTOP_APP_MESSAGE_SUMMARY', itemType, fallback: 'omitted' })),
  ]);
});

test('assistant summaries become placeholders without blocking sharing or exposing previews', async t => {
  const bridge = new Bridge();
  bridge.handler = async id => page(id, [turn('turn', [{ id: 'answer', type: 'agentMessage',
    truncated: true, preview: 'Synthetic incomplete preview' }])]);
  const { attachment } = await fixture(t, { bridge });
  const diagnostics = [];
  attachment.on('diagnostic', event => diagnostics.push(event));
  const selection = await attachment.selectThread(THREAD);
  assert.equal(bridge.reads.length, 1);
  const { thread } = await selection.openScopedRpc().request('thread/read', { threadId: THREAD });
  assert.deepEqual(thread.turns[0].items, [{ id: 'answer', type: 'agentMessage', text: '格式不支持' }]);
  assert.equal(thread.historyTruncated, true);
  assert.equal(thread.historyDetailsOmitted, undefined);
  assert.doesNotMatch(JSON.stringify({ thread, diagnostics }), /Synthetic incomplete preview/);
  assert.deepEqual(diagnostics, [{ event: 'desktop-message-format', code: 'DESKTOP_APP_MESSAGE_SUMMARY',
    itemType: 'agentMessage', fallback: 'placeholder' }]);
});

test('mixed native message summaries preserve sharing without restoring user attachments or identity evidence', async t => {
  const bridge = new Bridge();
  const summaries = [{ id: 'input', type: 'userMessage', truncated: true, preview: 'Synthetic private user preview' },
    { id: 'answer', type: 'agentMessage', truncated: true, preview: 'Synthetic private assistant preview' }];
  bridge.handler = async id => page(id, [turn('turn', summaries)]);
  const { attachment } = await fixture(t, { bridge,
    uploadHistory: { filesFor: () => assert.fail('A user summary cannot restore uploads') } });
  const diagnostics = [];
  attachment.on('diagnostic', event => diagnostics.push(event));
  const selection = await attachment.selectThread(THREAD);
  const rpc = selection.openScopedRpc();
  const { thread } = await rpc.request('thread/read', { threadId: THREAD });
  const input = thread.turns[0].items[0];
  assert.deepEqual(input, { id: 'input', type: 'userMessage', content: [{ type: 'text', text: '格式不支持' }], displayOnly: true });
  assert.equal(Object.hasOwn(input, NATIVE_INPUT_ID), false);
  assert.equal(Object.hasOwn(input, NATIVE_INPUT_DIGEST), false);
  assert.equal(thread.turns[0].items[1].text, '格式不支持');
  assert.equal(thread.historyTruncated, true);
  assert.deepEqual(diagnostics, ['userMessage', 'agentMessage'].map(itemType => ({ event: 'desktop-message-format',
    code: 'DESKTOP_APP_MESSAGE_SUMMARY', itemType, fallback: 'placeholder' })));
  const imports = [];
  const scoped = new ScopedThread({ rpc, threadId: THREAD, ownerName: 'Synthetic owner',
    importAttachments: (role, text) => { imports.push([role, text]); return []; } });
  t.after(() => scoped.close());
  await scoped.start();
  const displayed = scoped.snapshot.items.find(item => item.id === 'input');
  assert.equal(displayed.text, '格式不支持');
  assert.equal(displayed.author.kind, 'unknown');
  for (const field of ['images', 'files', 'createdAt', 'source', 'presentation']) assert.equal(Object.hasOwn(displayed, field), false);
  assert.equal(imports.some(([role]) => role === 'user'), false);
  assert.doesNotMatch(JSON.stringify({ thread, snapshot: scoped.snapshot, diagnostics }), /Synthetic private/);
});

test('unknown user bodies retain their strict failure behavior', async t => {
  for (const content of [undefined, null, 'unsupported']) {
    const bridge = new Bridge();
    bridge.handler = async id => page(id, [turn('turn', [{ id: 'input', type: 'userMessage', content }])]);
    const { attachment } = await fixture(t, { bridge });
    await assert.rejects(attachment.selectThread(THREAD), { code: 'DESKTOP_APP_INCOMPATIBLE' });
  }
});

test('an older item summary page is retained and stops further history reads without dropping verified siblings', async t => {
  const bridge = new Bridge();
  bridge.handler = async (id, options) => {
    if (bridge.reads.length > 2) throw Object.assign(new Error('Synthetic optional history failure'), { code: 'desktop_read_failed' });
    if (options.itemCursor) {
      assert.equal(options.itemCursor, 'older-items');
      assert.equal(options.turnId, 'new');
      return { threadId: id, turnId: options.turnId, nextItemCursor: 'unavailable-older-items', items: [
        { id: 'input', type: 'userMessage', truncated: true, preview: 'Synthetic private preview' },
        { id: 'tool', type: 'mcpToolCall', truncated: true, preview: 'Synthetic private preview' },
        { id: 'older-answer', type: 'agentMessage', text: 'Complete older answer' },
      ] };
    }
    return page(id, [{ ...turn('new', [{ id: 'answer', type: 'agentMessage', text: 'Complete latest answer' }]),
      nextItemCursor: 'older-items' }, { ...turn('same-page', [user('sibling', 'Complete sibling')]),
      nextItemCursor: 'unavailable-sibling-items' }], 'unavailable-older-turns');
  };
  const { attachment } = await fixture(t, { bridge });
  const selection = await attachment.selectThread(THREAD);
  const { thread } = await selection.openScopedRpc().request('thread/read', { threadId: THREAD });
  assert.equal(bridge.reads.length, 2);
  assert.deepEqual(thread.turns.map(turn => turn.id), ['same-page', 'new']);
  assert.equal(thread.turns[0].items[0].content[0].text, 'Complete sibling');
  assert.deepEqual(thread.turns[1].items.map(item => item.id), ['input', 'older-answer', 'answer']);
  assert.equal(thread.turns[1].items[0].displayOnly, true);
  assert.equal(thread.turns[1].items[1].text, 'Complete older answer');
  assert.equal(thread.turns[1].items[2].text, 'Complete latest answer');
  assert.equal(thread.historyTruncated, true);
  assert.equal(thread.historyDetailsOmitted, true);
  assert.doesNotMatch(JSON.stringify(thread), /Synthetic private preview/);
});

test('summary fallbacks still reject wrong thread or turn scopes and malformed page metadata', async t => {
  const summary = { id: 'answer', type: 'agentMessage', truncated: true, preview: 'Synthetic private preview' };
  const invalidTopPages = [page(OTHER, [turn('turn', [summary])]),
    { ...page(THREAD, [turn('turn', [summary])]), schemaVersion: 2 },
    { ...page(THREAD, [turn('turn', [summary])]), page: { order: 'newest_first', hasMore: true, nextCursor: null } },
    page(THREAD, [{ ...turn('turn', [summary]), nextItemCursor: 42 }]),
    page(THREAD, [turn('turn', [summary]), { id: 'invalid-sibling', status: 'completed', items: null }]),
    page(THREAD, [turn('turn', [summary, { id: 'invalid-user', type: 'userMessage', content: null }])])];
  for (const badPage of invalidTopPages) {
    const bridge = new Bridge(); bridge.handler = async () => badPage;
    const { attachment } = await fixture(t, { bridge });
    await assert.rejects(attachment.selectThread(THREAD), { code: 'DESKTOP_APP_INCOMPATIBLE' });
    assert.equal(bridge.reads.length, 1);
    await assert.rejects((await attachment.rpcFactory()).request('thread/read', { threadId: THREAD }), { code: 'DESKTOP_APP_SCOPE' });
  }
  for (const badScope of [{ threadId: OTHER }, { turnId: 'other-turn' }, { nextItemCursor: 42 }]) {
    const bridge = new Bridge();
    bridge.handler = async (id, options) => options.itemCursor
      ? { threadId: id, turnId: 'turn', nextItemCursor: null, items: [summary], ...badScope }
      : page(id, [{ ...turn('turn', [user('complete', 'Complete input')]), nextItemCursor: 'older-items' }]);
    const { attachment } = await fixture(t, { bridge });
    await assert.rejects(attachment.selectThread(THREAD), { code: 'DESKTOP_APP_INCOMPATIBLE' });
    assert.equal(bridge.reads.length, 2);
    await assert.rejects((await attachment.rpcFactory()).request('thread/read', { threadId: THREAD }), { code: 'DESKTOP_APP_SCOPE' });
  }
});

test('malformed assistant bodies are isolated to one placeholder and emit only structural diagnostics', async t => {
  for (const body of [{}, { text: null }, { text: { secret: 'synthetic private metadata' } },
    { text: { text: 'synthetic private metadata', truncated: false, reasoning: 'synthetic private metadata' } },
    { truncated: false, preview: 'synthetic private metadata' }, { truncated: true, preview: 42 }]) {
    const bridge = new Bridge();
    bridge.handler = async id => page(id, [turn('turn', [user('input', 'Complete input'),
      { id: 'answer', type: 'agentMessage', phase: 'commentary', ...body },
      { id: 'next', type: 'agentMessage', text: 'Complete answer', phase: 'final_answer' }])]);
    const { attachment } = await fixture(t, { bridge });
    const diagnostics = [];
    attachment.on('diagnostic', event => diagnostics.push(event));
    const selection = await attachment.selectThread(THREAD);
    assert.equal(bridge.reads.length, 1);
    const { thread } = await selection.openScopedRpc().request('thread/read', { threadId: THREAD });
    assert.deepEqual(thread.turns[0].items.map(item => item.id), ['input', 'answer', 'next']);
    assert.equal(thread.turns[0].items[0].content[0].text, 'Complete input');
    assert.deepEqual(thread.turns[0].items[1], { id: 'answer', type: 'agentMessage', text: '格式不支持', phase: 'commentary' });
    assert.equal(thread.turns[0].items[2].text, 'Complete answer');
    assert.equal(thread.historyTruncated, true);
    assert.deepEqual(diagnostics, [{ event: 'desktop-message-format', code: 'DESKTOP_APP_ASSISTANT_BODY_UNSUPPORTED',
      itemType: 'agentMessage', fallback: 'placeholder' }]);
    assert.doesNotMatch(JSON.stringify({ thread, diagnostics }), /synthetic private metadata/);
  }
});

test('recognized assistant text envelopes convert only their plain text and diagnostics cannot break sharing', async t => {
  const bridge = new Bridge();
  bridge.handler = async id => page(id, [turn('turn', [
    { id: 'complete', type: 'agentMessage', text: { text: 'Complete text', truncated: false } },
    { id: 'partial', type: 'agentMessage', text: { text: 'Partial text', truncated: true, originalChars: 42 } },
  ])]);
  const { attachment } = await fixture(t, { bridge });
  const diagnostics = [];
  attachment.on('diagnostic', event => diagnostics.push(event));
  attachment.on('diagnostic', () => { throw new Error('Synthetic failed logger'); });
  const selection = await attachment.selectThread(THREAD);
  const { thread } = await selection.openScopedRpc().request('thread/read', { threadId: THREAD });
  assert.deepEqual(thread.turns[0].items.map(item => item.text), ['Complete text', 'Partial text\n\n（正文不完整）']);
  assert.equal(thread.historyTruncated, true);
  assert.equal(diagnostics.length, 2);
  assert.ok(diagnostics.every(event => event.fallback === 'text'));
  assert.doesNotMatch(JSON.stringify(diagnostics), /Complete text|Partial text|originalChars|Synthetic failed logger/);
});

test('clients bind one previously selected thread even when the manager shares several', async t => {
  const { attachment } = await fixture(t);
  await attachment.selectThread(THREAD); await attachment.selectThread(OTHER);
  const a = await attachment.rpcFactory(), b = await attachment.rpcFactory();
  assert.equal((await a.request('thread/resume', { threadId: THREAD })).thread.id, THREAD);
  assert.equal((await b.request('thread/read', { threadId: OTHER })).thread.id, OTHER);
  await assert.rejects(a.request('thread/read', { threadId: OTHER }), { code: 'DESKTOP_APP_SCOPE' });
  await assert.rejects(a.request('thread/list', {}), { code: 'DESKTOP_APP_METHOD' });
  await assert.rejects(a.request('thread/read', { threadId: THREAD, cwd: '/elsewhere' }), { code: 'DESKTOP_APP_OPTIONS' });
  await assert.rejects(a.request('thread/read', { threadId: THREAD }, { model: 'another' }), { code: 'DESKTOP_APP_OPTIONS' });
});

test('Desktop app tools report only the selected thread’s native approval state to the owner', async t => {
  const { bridge, attachment } = await fixture(t);
  let status = { type: 'active', activeFlags: ['waitingOnApproval'] };
  bridge.handler = async id => {
    const response = page(id);
    response.thread.status = status;
    return response;
  };
  await attachment.selectThread(THREAD);
  const rpc = await attachment.rpcFactory(), notifications = [];
  rpc.on('notification', event => notifications.push(event));
  await rpc.request('thread/read', { threadId: THREAD });
  await rpc.request('thread/read', { threadId: THREAD });
  status = { type: 'active', activeFlags: ['waitingOnUserInput'] };
  await rpc.request('thread/read', { threadId: THREAD });
  assert.deepEqual(notifications.filter(event => event.method === 'thread/approval/changed'), [true, false].map(pending => ({
    method: 'thread/approval/changed', params: { threadId: THREAD, pending },
  })));
});

test('a share opened while the Desktop app is waiting starts with approval pending', async t => {
  const { bridge, attachment } = await fixture(t);
  let status = { type: 'active', activeFlags: ['waitingOnApproval'] };
  bridge.handler = async id => {
    const response = page(id);
    response.thread.status = status;
    return response;
  };
  const selection = await attachment.selectThread(THREAD);
  const rpc = selection.openScopedRpc(), scoped = new ScopedThread({ rpc, threadId: THREAD });
  const approvals = [];
  scoped.on('approval-state', ({ pending }) => approvals.push(pending));
  t.after(() => { scoped.close(); rpc.close(); });

  await scoped.start();
  assert.deepEqual(approvals, [true]);
  assert.equal(scoped.rawView().notice, undefined);
  await scoped.refresh();
  assert.deepEqual(approvals, [true]);

  status = { type: 'active', activeFlags: ['waitingOnUserInput'] };
  await scoped.refresh();
  assert.deepEqual(approvals, [true, false]);
  assert.deepEqual(scoped.rawView().notice, { kind: 'waitingForInput' });
});

test('Desktop app tools project selected terminal and tool errors without turning filtered history into empty failures', async t => {
  const { bridge, attachment } = await fixture(t);
  const error = { message: '额度已用完，请在 18:30 重试。', additionalDetails: 'private-details', headers: { token: 'private-token' } };
  const tool = { id: 'tool', type: 'mcpToolCall', tool: 'example', status: 'failed',
    argumentsPreview: { text: 'private-arguments' }, error: { message: '没有权限', stack: 'private-stack' } };
  bridge.handler = async id => page(id, [
    { ...turn('failure', [user('prompt', '测试'), tool]), status: 'failed', error },
    { ...turn('empty'), status: 'failed', error },
    { ...turn('filtered', [{ type: 'reasoning', id: 'hidden', text: 'private-reasoning' }]), status: 'failed', error },
  ]);
  const selection = await attachment.selectThread(THREAD);
  const rpc = selection.openScopedRpc(), scoped = new ScopedThread({ rpc, threadId: THREAD });
  t.after(() => { scoped.close(); rpc.close(); });
  const { thread } = await rpc.request('thread/read', { threadId: THREAD });
  assert.deepEqual(thread.turns.at(-1).items.at(-1).error, { message: '没有权限' });
  assert.doesNotMatch(JSON.stringify(thread), /private-/);
  await scoped.start();
  const { turnPresentation } = scoped.rawView();
  assert.deepEqual(turnPresentation.get('failure').notice, { kind: 'failed', text: error.message });
  assert.equal(turnPresentation.get('empty').empty, true);
  assert.equal(turnPresentation.get('filtered').empty, undefined);
  assert.doesNotMatch(JSON.stringify(scoped.snapshot), /额度已用完|没有权限|private-/);
});

test('native queued acknowledgement is immediate and never fabricates a turn or input readback', async t => {
  const { attachment, calls } = await fixture(t);
  await attachment.selectThread(THREAD);
  const rpc = await attachment.rpcFactory();
  const result = await submit(rpc);
  assert.deepEqual(result, { queued: { id: 'native-queue-id', clientUserMessageId: CLIENT }, wakePending: false });
  assert.equal(result.turn, undefined);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].input, [{ type: 'text', text: '合成访客输入', text_elements: [] }]);
  assert.equal(rpc.supportsClientMessageId, true);
  assert.equal(rpc.capabilities.authorBinding, false);
  assert.equal(rpc.supportsUploadedAttachments, true);
  assert.equal(rpc.canUploadAttachments(), false);
  assert.throws(() => rpc.validateUploadedAttachments(), { code: 'DESKTOP_APP_UPLOAD_UNAVAILABLE' });
  assert.equal(attachment.capabilities, desktopAppCapabilities);
});

test('queue authorization is rechecked after asynchronous worker preparation', async t => {
  let permitted = true, writes = 0, release;
  const prepared = new Promise(resolve => { release = resolve; });
  const { attachment } = await fixture(t, { queue: { async submit(p) {
    await prepared;
    if (!p.canDispatch()) throw Object.assign(new Error('revoked'), { code: 'SUBMISSION_REVOKED' });
    writes++; return { id: 'queue', clientUserMessageId: p.clientUserMessageId, wakePending: false };
  } } });
  await attachment.selectThread(THREAD);
  const rpc = await attachment.rpcFactory(), pending = submit(rpc, undefined, { canDispatch: () => permitted });
  permitted = false; release();
  await assert.rejects(pending, { code: 'SUBMISSION_REVOKED' });
  assert.equal(writes, 0);
  await assert.rejects(submit(rpc, undefined, {}), { code: 'SUBMISSION_REVOKED' });
});

test('unsupported inputs and execution options never reach the queue', async t => {
  const { attachment, calls } = await fixture(t);
  await attachment.selectThread(THREAD);
  const rpc = await attachment.rpcFactory();
  for (const input of [[{ type: 'localImage', path: '/synthetic/a.png' }], [{ type: 'text', text: 'x', text_elements: [{}] }],
    [{ type: 'text', text: ' ' }], [{ type: 'text', text: 'a'.repeat(8001) }]]) {
    await assert.rejects(submit(rpc, input), { code: 'DESKTOP_APP_OPTIONS' });
  }
  await assert.rejects(rpc.request('turn/start', { threadId: THREAD, input: [{ type: 'text', text: 'x' }], model: 'other' }, { canDispatch: () => true }), { code: 'DESKTOP_APP_OPTIONS' });
  await assert.rejects(rpc.request('turn/start', { threadId: THREAD, input: [{ type: 'text', text: 'x' }], attachments: [] }, { canDispatch: () => true }), { code: 'DESKTOP_APP_OPTIONS' });
  assert.equal(calls.length, 0);
});

test('unknown enqueue outcomes are not retried and a confirmed enqueue survives wake failure', async t => {
  let calls = 0;
  const error = Object.assign(new Error('lost reply'), { code: 'QUEUE_UNKNOWN', outcome: 'unknown' });
  const { attachment } = await fixture(t, { queue: { async submit() { calls++; throw error; } } });
  await attachment.selectThread(THREAD);
  const rpc = await attachment.rpcFactory();
  await assert.rejects(submit(rpc), caught => caught === error);
  assert.equal(calls, 1);
  const second = await fixture(t, { queue: { async submit(p) { return { id: 'queued', clientUserMessageId: p.clientUserMessageId, wakePending: true }; } } });
  await second.attachment.selectThread(THREAD);
  assert.equal((await submit(await second.attachment.rpcFactory())).wakePending, true);
});

test('changed queue acknowledgement identity is uncertain, never accepted', async t => {
  const { attachment } = await fixture(t, { queue: { async submit() { return { id: 'queue', clientUserMessageId: OTHER, wakePending: false }; } } });
  await attachment.selectThread(THREAD);
  await assert.rejects(submit(await attachment.rpcFactory()), { code: 'SUBMISSION_UNCERTAIN', outcome: 'unknown' });
});

test('poll notifications carry only the bound target and stop after disconnect', async t => {
  const { attachment, bridge } = await fixture(t, { pollIntervalMs: 10 });
  await attachment.selectThread(THREAD);
  const rpc = await attachment.rpcFactory();
  await rpc.request('thread/read', { threadId: THREAD });
  // The production poller is unref'ed. Keep the synthetic client alive until its notification arrives.
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 3000);
  const [notification] = await once(rpc, 'notification', { signal: controller.signal }).finally(() => clearTimeout(deadline));
  assert.deepEqual(notification, { method: 'thread/status/changed', params: { threadId: THREAD } });
  const closed = once(rpc, 'closed'); bridge.disconnect(); await closed;
  let count = 0; rpc.on('notification', () => count++);
  await delay(30); assert.equal(count, 0);
  await assert.rejects(attachment.rpcFactory(), { code: 'DESKTOP_APP_DISCONNECTED' });
});

test('disconnect invalidates an in-flight snapshot and local queue authorization', async t => {
  const { attachment, bridge } = await fixture(t);
  await attachment.selectThread(THREAD);
  const rpc = await attachment.rpcFactory();
  let release;
  bridge.handler = () => new Promise(resolve => { release = resolve; });
  const pending = rpc.request('thread/read', { threadId: THREAD });
  bridge.disconnect(); release(page());
  await assert.rejects(pending, { code: 'DESKTOP_APP_DISCONNECTED' });
  assert.equal(rpc.closed, true);
});

test('canceled manager selection does not authorize a later read', async t => {
  const opened = [];
  const { attachment, bridge } = await fixture(t, { openThread: async id => { opened.push(id); } });
  let current = true;
  bridge.handler = async id => { current = false; return page(id); };
  await assert.rejects(attachment.selectThread(THREAD, { activate: true, canContinue: () => current }), { code: 'DESKTOP_APP_SCOPE' });
  await assert.rejects((await attachment.rpcFactory()).request('thread/read', { threadId: THREAD }), { code: 'DESKTOP_APP_SCOPE' });
  assert.deepEqual(opened, []);
});

test('an archived or malformed selection cannot focus a thread', async t => {
  const opened = [];
  const { attachment, bridge, indexed } = await fixture(t, { openThread: async id => { opened.push(id); } });
  await assert.rejects(attachment.selectThread([THREAD], { activate: true }), { code: 'DESKTOP_APP_SCOPE' });
  assert.deepEqual(bridge.selections, []);
  bridge.handler = async id => { indexed.delete(id); return page(id); };
  await assert.rejects(attachment.selectThread(THREAD, { activate: true }), { code: 'DESKTOP_APP_SCOPE' });
  assert.deepEqual(opened, []);
});

test('an in-flight focus does not publish a selection after the bridge disconnects', async t => {
  const opened = [], opening = Promise.withResolvers(), complete = Promise.withResolvers();
  const { attachment, bridge } = await fixture(t, { openThread: async id => {
    opened.push(id); opening.resolve(); await complete.promise;
  } });
  const selecting = attachment.selectThread(THREAD, { activate: true });
  await Promise.race([opening.promise, selecting]);
  bridge.disconnect(); complete.resolve();
  await assert.rejects(selecting, { code: 'DESKTOP_APP_SCOPE' });
  assert.deepEqual(opened, [THREAD]);
});

test('startup reads a fresh snapshot after slow public setup and rejects an abandoned selection', async t => {
  const { attachment, bridge } = await fixture(t, { pollIntervalMs: 20 });
  let current = true;
  const slowSelection = await attachment.selectThread(THREAD, { canContinue: () => current });
  await delay(45);
  bridge.handler = async id => page(id, [turn('new-turn', [user('new-item', 'After tunnel setup')])]);
  const { thread } = await slowSelection.openScopedRpc().request('thread/read', { threadId: THREAD });
  assert.equal(thread.turns[0].items[0].id, 'new-item');
  assert.equal(bridge.reads.length, 2);
  const abandoned = await attachment.selectThread(THREAD, { canContinue: () => current });
  current = false;
  assert.throws(() => abandoned.openScopedRpc(), { code: 'DESKTOP_APP_SCOPE' });
});

test('wrong scopes, repeated cursors and reused item IDs fail closed', async t => {
  for (const handler of [
    async () => page(OTHER),
    async id => page(id, [], 'same-cursor'),
    async id => page(id, [turn('one', [user('same-item', 'a')]), turn('two', [user('same-item', 'b')])]),
  ]) {
    const bridge = new Bridge(); bridge.handler = handler;
    const opened = [];
    const { attachment } = await fixture(t, { bridge, openThread: async id => { opened.push(id); } });
    await assert.rejects(attachment.selectThread(THREAD, { activate: true }), { code: 'DESKTOP_APP_INCOMPATIBLE' });
    assert.deepEqual(opened, []);
  }
});

test('overlapping history pages keep the latest authoritative version', async t => {
  const bridge = new Bridge();
  bridge.handler = async (id, { cursor }) => cursor
    ? page(id, [turn('new', [user('new-user', 'stale')]), turn('old', [user('old-user', 'older')])])
    : page(id, [turn('new', [user('new-user', 'latest')])], 'older');
  const { attachment } = await fixture(t, { bridge }); await attachment.selectThread(THREAD);
  const { thread } = await (await attachment.rpcFactory()).request('thread/read', { threadId: THREAD });
  assert.deepEqual(thread.turns.map(t => t.id), ['old', 'new']);
  assert.equal(thread.turns[1].items[0].content[0].text, 'latest');
});

test('activity truncation is preserved and incomplete delegation is not leaked', async t => {
  const bridge = new Bridge(); bridge.handler = async id => page(id, [turn('turn', [
    { id: 'command', type: 'commandExecution', command: 'synthetic-command', commandTruncated: true, output: { text: 'partial', truncated: true }, status: 'completed' },
    { id: 'diff', type: 'fileChange', changes: [{ path: '/synthetic/a', kind: { type: 'update' }, diff: { text: '+partial', truncated: true } }], status: 'completed' },
    { id: 'delegation', type: 'functionCallOutput', name: 'send_message_to_thread', namespace: 'codex_app', output: { text: `<codex_delegation><source_thread_id>${OTHER}`, truncated: true } },
  ])]);
  const { attachment } = await fixture(t, { bridge }); await attachment.selectThread(THREAD);
  const { thread } = await (await attachment.rpcFactory()).request('thread/read', { threadId: THREAD });
  assert.equal(thread.turns[0].items.length, 2);
  assert.equal(thread.turns[0].items[0].activityTruncated, true);
  assert.equal(thread.turns[0].items[0].aggregatedOutput, 'partial');
  assert.equal(thread.turns[0].items[1].activityTruncated, true);
  assert.ok(!JSON.stringify(thread).includes(OTHER));
});

test('a complete native delegation tool output remains display-only when the shared view is built', async t => {
  const bridge = new Bridge(), importLookups = [];
  const body = '查看合成说明';
  bridge.handler = async id => page(id, [turn('turn', [
    user('ordinary', '普通测试输入'),
    { id: 'delegation', type: 'functionCallOutput', name: 'handoff_thread', namespace: 'codex_app',
      output: { text: `<codex_delegation><source_thread_id>${OTHER}</source_thread_id><input>${body}</input></codex_delegation>`, truncated: false } },
  ])]);
  const { attachment } = await fixture(t, { bridge });
  const selection = await attachment.selectThread(THREAD);
  const rpc = await selection.openScopedRpc();
  const scoped = new ScopedThread({ rpc, threadId: THREAD,
    importAttachments: (role, text) => { importLookups.push([role, text]); return []; } });
  t.after(() => scoped.close());
  await scoped.start();
  const item = scoped.snapshot.items.find(row => row.id === 'delegation');
  assert.equal(item.text, body);
  assert.deepEqual(item.source, { kind: 'cross_chat' });
  assert.deepEqual(importLookups.filter(([role]) => role === 'user'), [['user', '普通测试输入']]);
  assert.ok(!JSON.stringify(scoped.snapshot).includes(OTHER));
});

test('size-like error messages without the safe code never trigger a weaker read', async t => {
  const bridge = new Bridge();
  bridge.handler = async () => { throw new Error('Tool response exceeds the size limit. Request fewer turns.'); };
  const { attachment } = await fixture(t, { bridge });
  await assert.rejects(attachment.selectThread(THREAD), /Tool response exceeds/);
  assert.equal(bridge.reads.length, 1);
  await assert.rejects((await attachment.rpcFactory()).request('thread/read', { threadId: THREAD }), { code: 'DESKTOP_APP_SCOPE' });
});

test('safe oversized response codes reduce the page size and reject an oversized single turn', async t => {
  const bridge = new Bridge();
  const oversized = () => Object.assign(new Error('The tool response is unavailable.'), { code: 'DESKTOP_APP_RESPONSE_TOO_LARGE' });
  bridge.handler = async (id, { turnLimit }) => {
    if (turnLimit > 1) throw oversized();
    return page(id, [turn('one', [user('u', 'complete')])]);
  };
  const { attachment } = await fixture(t, { bridge }); await attachment.selectThread(THREAD);
  assert.deepEqual(bridge.reads.map(r => r.turnLimit), [10, 1]);
  bridge.handler = async () => { throw oversized(); };
  const rpc = await attachment.rpcFactory();
  await assert.rejects(rpc.request('thread/read', { threadId: THREAD }), { code: 'DESKTOP_APP_TURN_TOO_LARGE' });
  assert.deepEqual(bridge.reads.slice(-3).map(({ turnLimit, includeOutputs, maxOutputCharsPerItem }) => ({ turnLimit, includeOutputs, maxOutputCharsPerItem })), [
    { turnLimit: 10, includeOutputs: true, maxOutputCharsPerItem: 20000 },
    { turnLimit: 1, includeOutputs: true, maxOutputCharsPerItem: 20000 },
    { turnLimit: 1, includeOutputs: false, maxOutputCharsPerItem: 0 },
  ]);
  assert.equal(rpc.closed, true);
});

test('omitting oversized execution details preserves same-cursor text, continues older pages and reports limits', async t => {
  const bridge = new Bridge();
  const text = 'Unmodified synthetic user input\n<xml>body</xml>';
  bridge.handler = async (id, options) => {
    if (!options.cursor && options.includeOutputs) throw Object.assign(new Error('Safe size code'), { code: 'DESKTOP_APP_RESPONSE_TOO_LARGE' });
    if (options.cursor === 'older') return page(id, [turn('older-turn', [user('older-input', 'Older input')])]);
    return page(id, [turn('newest-turn', [user('user-text', text),
      { id: 'command', type: 'commandExecution', command: 'synthetic', status: 'completed' },
      { id: 'assistant-text', type: 'agentMessage', text: 'Unmodified response\nwith details' }])], 'older');
  };
  const { attachment } = await fixture(t, { bridge }); await attachment.selectThread(THREAD);
  const { thread } = await (await attachment.rpcFactory()).request('thread/read', { threadId: THREAD });
  assert.equal(thread.historyTruncated, true); assert.equal(thread.historyDetailsOmitted, true);
  assert.deepEqual(thread.turns.map(turn => turn.id), ['older-turn', 'newest-turn']);
  assert.equal(thread.turns[1].items[0].content[0].text, text);
  assert.equal(thread.turns[1].items[1].activityTruncated, true);
  assert.equal(thread.turns[1].items[2].text, 'Unmodified response\nwith details');
  assert.deepEqual(bridge.reads.slice(0, 4).map(({ cursor, turnLimit, includeOutputs, maxOutputCharsPerItem }) =>
    [cursor ?? null, turnLimit, includeOutputs, maxOutputCharsPerItem]), [
    [null, 10, true, 20000], [null, 1, true, 20000], [null, 1, false, 0], ['older', 10, true, 20000],
  ]);
  assert.ok(bridge.reads.every(read => read.id === THREAD));
});

test('unrelated errors at every fallback stage abort without skipping a page or authorizing the scope', async t => {
  for (const failureStage of [0, 1, 2]) {
    const bridge = new Bridge(); let stage = 0;
    bridge.handler = async () => { throw Object.assign(new Error('Synthetic failure'), {
      code: stage++ === failureStage ? 'desktop_read_failed' : 'DESKTOP_APP_RESPONSE_TOO_LARGE',
    }); };
    const { attachment } = await fixture(t, { bridge });
    await assert.rejects(attachment.selectThread(THREAD), { code: 'desktop_read_failed' });
    assert.equal(bridge.reads.length, failureStage + 1);
    await assert.rejects((await attachment.rpcFactory()).request('thread/read', { threadId: THREAD }), { code: 'DESKTOP_APP_SCOPE' });
  }
});

test('bounded history explicitly reports that older pages remain', async t => {
  const bridge = new Bridge();
  bridge.handler = async (id, { cursor }) => {
    const index = Number(cursor ?? 0);
    return page(id, [turn(`turn-${index}`, [user(`user-${index}`, `synthetic ${index}`)])], String(index + 1));
  };
  const { attachment } = await fixture(t, { bridge }); await attachment.selectThread(THREAD);
  const { thread } = await (await attachment.rpcFactory()).request('thread/read', { threadId: THREAD });
  assert.equal(thread.historyTruncated, true);
  assert.equal(thread.turns.length, 256);
  assert.equal(thread.turns.at(-1).id, 'turn-0');
});

test('item pagination shares the history bound and preserves available turns with an older bridge', async t => {
  const bridge = new Bridge();
  bridge.handler = async (id, { cursor, itemCursor, turnId }) => {
    if (cursor) return page(id, [turn('earlier-turn', [user('earlier-input', 'Older turn')])]);
    if (itemCursor) {
      const index = Number(itemCursor);
      return { threadId: id, turnId, items: [user(`input-${index}`, 'Older item')], nextItemCursor: String(index + 1) };
    }
    return page(id, [{ ...turn('recent-turn', [user('recent-input', 'Latest item')]), nextItemCursor: '1' }], 'older');
  };
  const { attachment } = await fixture(t, { bridge });
  await attachment.selectThread(THREAD);
  const rpc = await attachment.rpcFactory();
  const { thread } = await rpc.request('thread/read', { threadId: THREAD });
  assert.equal(thread.historyTruncated, true);
  assert.equal(bridge.reads.length, 512, 'selection and the next snapshot each cap all page requests at 256');
  assert.equal(thread.turns[0].items.length, 256);
  assert.equal(thread.turns[0].items.at(-1).id, 'recent-input');
  bridge.supportsItemPaging = false;
  const before = bridge.reads.length;
  const legacy = (await rpc.request('thread/read', { threadId: THREAD })).thread;
  assert.equal(legacy.historyTruncated, true);
  assert.deepEqual(legacy.turns.map(item => item.id), ['earlier-turn', 'recent-turn']);
  assert.deepEqual(bridge.reads.slice(before).map(read => read.itemCursor), [undefined, undefined]);
});

test('reconnect launches only the bridge and requires manager reselection without enqueue replay', async t => {
  let launches = 0;
  const bridge = new Bridge();
  const { attachment, calls } = await fixture(t, { bridge, launchBridge: async () => { launches++; bridge.connected = true; bridge.emit('connected'); } });
  await attachment.selectThread(THREAD); await submit(await attachment.rpcFactory());
  await attachment.reconnect();
  assert.equal(launches, 1); assert.equal(calls.length, 1);
  await assert.rejects((await attachment.rpcFactory()).request('thread/read', { threadId: THREAD }), { code: 'DESKTOP_APP_SCOPE' });
  await attachment.selectThread(THREAD);
  assert.equal((await (await attachment.rpcFactory()).request('thread/read', { threadId: THREAD })).thread.id, THREAD);
});

test('attachment close is idempotent and waits for bridge cleanup', async t => {
  const { attachment, bridge } = await fixture(t);
  let resolveClose, closedCalls = 0, settled = false;
  bridge.close = () => { closedCalls++; return new Promise(resolve => { resolveClose = resolve; }); };
  const first = attachment.close(), second = attachment.close();
  assert.equal(first, second);
  first.then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(closedCalls, 1); assert.equal(settled, false);
  await assert.rejects(attachment.rpcFactory(), { code: 'DESKTOP_APP_DISCONNECTED' });
  resolveClose(); await first;
  assert.equal(settled, true);
  assert.equal(attachment.close(), first);
});

test('attachment forwards real bridge recovery once and removes connection listeners on close', async t => {
  const bridge = new Bridge();
  const { attachment } = await fixture(t, { bridge, launchBridge: async () => {
    bridge.connected = true; bridge.emit('connected');
  } });
  let recoveries = 0; attachment.on('connected', () => { recoveries++; });
  bridge.disconnect(); bridge.connected = true; bridge.emit('connected');
  assert.equal(recoveries, 1, 'a plugin recovery is visible without calling attachment.reconnect');
  await attachment.reconnect();
  assert.equal(recoveries, 2, 'manual reconnect does not emit a duplicate completion');
  await attachment.close();
  assert.equal(bridge.listenerCount('connected'), 0);
  bridge.connected = true; bridge.emit('connected'); assert.equal(recoveries, 2);
});

test('the room can enable attachments on ordinary local Desktop reads, while incompatible targets revoke that permission', async t => {
  const bridge = new Bridge();
  let metadata = { kind: 'codex' };
  bridge.handler = async id => {
    const result = page(id);
    Object.assign(result.thread, metadata);
    return result;
  };
  const { attachment } = await fixture(t, { bridge, uploadHistory: { filesFor: () => [] } });
  await attachment.selectThread(THREAD);
  const rpc = await attachment.rpcFactory(), refresh = () => rpc.request('thread/read', { threadId: THREAD });
  assert.equal(rpc.canConfigureLocalUploads(), false);
  for (const incompatible of [{ kind: 'chatgpt' }, { kind: 'codex', mode: 'durable' }, { kind: 'codex', mode: 'new-mode' },
    { kind: 'codex', environments: [{ environmentId: 'local' }, { environmentId: 'remote' }] },
    { kind: 'codex', environments: [{}] }]) {
    // The current native schema omits execution mode and environments.
    metadata = { kind: 'codex' }; await refresh();
    assert.equal(rpc.canConfigureLocalUploads(), true);
    assert.equal(rpc.canUploadAttachments(), false, 'only the room establishes its effective policy');
    rpc.setLocalUploadPermission(true);
    assert.equal(rpc.canUploadAttachments(), true);
    metadata = incompatible; await refresh();
    assert.equal(rpc.canConfigureLocalUploads(), false);
    assert.equal(rpc.canUploadAttachments(), false);
    assert.throws(() => rpc.setLocalUploadPermission(true), { code: 'DESKTOP_APP_UPLOAD_UNAVAILABLE' });
  }
});

test('room-authorized uploads and originals recover in the selected thread after re-sharing', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'co2-native-attachments-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const runtime = path.join(dir, '.coop'), store = new GuestUploads(runtime, randomUUID());
  t.after(() => store.close());
  const samples = [
    ['screenshot.png', Buffer.from('89504e470d0a1a0a', 'hex')],
    ['review.pdf', Buffer.from('%PDF-1.7\nsynthetic')],
    ['report.docx', Buffer.from('504b0304', 'hex')],
    ['empty.bin', Buffer.alloc(0)],
  ];
  const ids = samples.map(([name, bytes]) => {
    const uploadId = randomUUID();
    store.receive('guest', { type: 'upload-start', uploadId, name, size: bytes.length });
    if (bytes.length) store.receive('guest', { type: 'upload-chunk', uploadId, index: 0, data: bytes.toString('base64') });
    store.receive('guest', { type: 'upload-finish', uploadId });
    return uploadId;
  });
  const attachments = store.claim('guest', ids), bridge = new Bridge();
  let messages = [], gated = false, mode, pending, resume;
  bridge.handler = async id => {
    const result = page(id, [turn('turn', messages)]);
    Object.assign(result.thread, { kind: 'codex', mode }); return result;
  };
  const setup = async (id = THREAD) => {
    const { attachment } = await fixture(t, { bridge, uploadHistory: createDesktopUploadHistory(runtime),
      queue: { async submit(request) {
        if (gated) { pending(); await new Promise(resolve => { resume = resolve; }); }
        if (!request.canDispatch()) throw Object.assign(new Error('revoked'), { code: 'SUBMISSION_REVOKED', outcome: 'notSubmitted' });
        messages = [{ id: 'native-item-id', type: 'userMessage', content: request.input }];
        return { id: randomUUID(), clientUserMessageId: request.clientUserMessageId, wakePending: false };
      } } });
    await attachment.selectThread(id);
    const rpc = await attachment.rpcFactory(), scoped = new ScopedThread({ rpc, threadId: id });
    t.after(() => scoped.close()); await scoped.start();
    return { rpc, scoped };
  };
  const { rpc, scoped } = await setup();
  assert.equal(rpc.canConfigureLocalUploads(), true);
  assert.equal(rpc.canUploadAttachments(), false);
  await assert.rejects(scoped.submitApproved('', randomUUID(), { canDispatch: () => true, attachments }), { code: 'ATTACHMENT_INVALID' });
  rpc.setLocalUploadPermission(true);
  const receipt = await scoped.submitApproved('Review together', randomUUID(), { canDispatch: () => true, attachments });
  assert.equal(receipt.kind, 'queued'); await scoped.refresh();
  assert.deepEqual(messages[0].content.map(p => p.type), ['text', 'localImage']);
  // Desktop can persist an inline image, whose bytes app-tools omits on read.
  messages[0].content = [messages[0].content[0], { type: 'image' }];
  const reopened = await setup();
  assert.equal(reopened.rpc.canUploadAttachments(), false);
  const [item] = reopened.scoped.snapshot.items;
  assert.equal(item.text, 'Review together');
  assert.equal(item.images.length, 1);
  assert.deepEqual(item.files.map(f => f.name), samples.map(([name]) => name));
  assert.equal(item.files[0].previewImageId, item.images[0].id);
  for (const [i, file] of item.files.entries()) {
    assert.deepEqual((await reopened.scoped.readFile(file.id, { representation: 'original' })).bytes, samples[i][1]);
  }
  // Pasting the exact task text into a different thread grants no file rights.
  messages = [user('copy', messages[0].content[0].text)];
  assert.equal((await setup(OTHER)).scoped.snapshot.items[0].files, undefined);

  // Turning off and on during worker startup cannot authorize the original submission.
  gated = true;
  const started = new Promise(resolve => { pending = resolve; });
  const rejected = scoped.submitApproved('', randomUUID(), { canDispatch: () => true, attachments });
  await started; rpc.setLocalUploadPermission(false); rpc.setLocalUploadPermission(true); resume();
  await assert.rejects(rejected, { code: 'SUBMISSION_REVOKED' });
  mode = 'durable'; await scoped.refresh();
  assert.equal(rpc.canUploadAttachments(), false);
  assert.throws(() => rpc.setLocalUploadPermission(true), { code: 'DESKTOP_APP_UPLOAD_UNAVAILABLE' });
});

test('a moved native item cursor restarts the complete snapshot once before sharing', async t => {
  const bridge = new Bridge(), diagnostics = []; let snapshots = 0, itemReads = 0;
  bridge.handler = async (id, options) => {
    if (options.itemCursor) {
      if (++itemReads === 1) throw Object.assign(new Error('never log native detail'), { code: 'DESKTOP_APP_READ_CURSOR_INVALID' });
      return { threadId: id, turnId: options.turnId, items: [user('early', 'Recovered original input')], nextItemCursor: null };
    }
    snapshots++;
    return page(id, [{ ...turn('long', [{ id: 'latest', type: 'agentMessage', text: `Complete reply ${snapshots}` }]), nextItemCursor: 'old-items' }]);
  };
  const { attachment } = await fixture(t, { bridge });
  attachment.on('diagnostic', event => diagnostics.push(event));
  const selection = await attachment.selectThread(THREAD);
  const { thread } = await selection.openScopedRpc().request('thread/read', { threadId: THREAD });
  assert.deepEqual(thread.turns[0].items.map(item => item.id), ['early', 'latest']);
  assert.equal(thread.turns[0].items[1].text, 'Complete reply 2');
  assert.equal(thread.historyTruncated, undefined);
  assert.equal(snapshots, 2); assert.equal(itemReads, 2);
  assert.equal(diagnostics.find(event => event.recovery)?.recovery, 'retry-snapshot');
  assert.doesNotMatch(JSON.stringify(diagnostics), /never log native detail|old-items/);
});

test('repeated history movement shares only the fresh recent page with an explicit history limit', async t => {
  const bridge = new Bridge(), diagnostics = []; let snapshots = 0;
  bridge.handler = async (id, options) => {
    if (options.itemCursor === 'fragment') return { threadId: id, turnId: options.turnId,
      items: [user('fragment-input', 'Discard this older fragment')], nextItemCursor: 'moved' };
    if (options.itemCursor) throw Object.assign(new Error('native moving cursor'), { code: 'DESKTOP_APP_READ_CURSOR_INVALID' });
    snapshots++;
    return page(id, [{ ...turn('long', [{ id: 'latest', type: 'agentMessage', text: `Recent reply ${snapshots}` }]), nextItemCursor: 'fragment' }]);
  };
  const { attachment } = await fixture(t, { bridge });
  attachment.on('diagnostic', event => diagnostics.push(event));
  const selection = await attachment.selectThread(THREAD);
  const { thread } = await selection.openScopedRpc().request('thread/read', { threadId: THREAD });
  assert.equal(thread.historyTruncated, true);
  assert.deepEqual(thread.turns[0].items, [{ id: 'latest', type: 'agentMessage', text: 'Recent reply 2' }]);
  assert.equal(snapshots, 2);
  assert.ok(diagnostics.some(event => event.recovery === 'recent-history'));
});

test('an unavailable older history page retains verified recent turns after one fresh read', async t => {
  const bridge = new Bridge(); let snapshots = 0;
  bridge.handler = async (id, options) => {
    if (options.cursor) throw Object.assign(new Error('History details unavailable'), { code: 'DESKTOP_APP_READ_HISTORY_INCOMPLETE' });
    snapshots++;
    return page(id, [turn('recent', [user('u', `Fresh input ${snapshots}`)])], 'older');
  };
  const { attachment } = await fixture(t, { bridge });
  const selection = await attachment.selectThread(THREAD);
  const { thread } = await selection.openScopedRpc().request('thread/read', { threadId: THREAD });
  assert.equal(thread.historyTruncated, true);
  assert.deepEqual(thread.turns.map(turn => turn.id), ['recent']);
  assert.equal(thread.turns[0].items[0].content[0].text, 'Fresh input 2');
  assert.equal(snapshots, 2);
});

test('first-page history incompatibility never invents an empty shared conversation', async t => {
  const bridge = new Bridge();
  bridge.handler = async () => { throw Object.assign(new Error('History unavailable'), { code: 'DESKTOP_APP_READ_HISTORY_INCOMPLETE' }); };
  const { attachment } = await fixture(t, { bridge });
  await assert.rejects(attachment.selectThread(THREAD), { code: 'DESKTOP_APP_READ_HISTORY_INCOMPLETE' });
  assert.equal(bridge.reads.length, 2);
  await assert.rejects((await attachment.rpcFactory()).request('thread/read', { threadId: THREAD }), { code: 'DESKTOP_APP_SCOPE' });
});

test('only an explicitly selected local Codex thread can establish a project through catalog metadata', async t => {
  const bridge = new Bridge(), lookedUp = [];
  let mode = 'local';
  bridge.handler = async id => {
    const value = page(id, [turn('t', [{ id: 'short', type: 'agentMessage',
      text: { text: '[hidden](/synthetic/example.js)', truncated: true } }])]);
    Object.assign(value.thread, { kind: 'codex', mode });
    return value;
  };
  const catalog = { list: async () => [], contains: async id => id === THREAD, projectFor: async id => {
    lookedUp.push(id); return '/selected/project';
  } };
  const { attachment } = await fixture(t, { bridge, catalog });
  const selection = await attachment.selectThread(THREAD);
  const rpc = selection.openScopedRpc();
  const scoped = new ScopedThread({ rpc, threadId: THREAD });
  t.after(() => scoped.close());
  await scoped.start();
  assert.equal(await rpc.projectPath(), '/selected/project');
  assert.equal(scoped.snapshot.items[0].files, undefined);
  mode = 'durable'; await scoped.refresh();
  assert.equal(rpc.localPreviewAvailable(), false);
  assert.equal(await rpc.projectPath(), null);
  assert.deepEqual(lookedUp, [THREAD]);
});

test('omitted execution output alone does not mark an otherwise complete export as missing dialogue', async t => {
  const bridge = new Bridge();
  bridge.handler = async id => page(id, [turn('only', [user('u', 'question'),
    { type: 'commandExecution', id: 'c', truncated: true, preview: 'tool summary' },
    { type: 'agentMessage', id: 'a', text: 'reply' }])]);
  const { attachment } = await fixture(t, { bridge });
  const rpc = (await attachment.selectThread(THREAD)).openScopedRpc();
  const scoped = new ScopedThread({ rpc, threadId: THREAD });
  t.after(() => scoped.close());
  await scoped.start();
  assert.equal(scoped.snapshot.historyTruncated, true);
  assert.equal(scoped.rawView().historyTruncated, false);
  assert.equal(scoped.rawView().historyDetailsOmitted, true);
  assert.deepEqual(scoped.rawView().items.map(item => item.text), ['question', 'reply']);
});

test('fork status uses only the live capability and catalog, then creation rechecks an idle local source without prompting', async t => {
  const { bridge, attachment, indexed, calls } = await fixture(t);
  const invoked = [], options = { canContinue: () => true };
  assert.deepEqual(await attachment.forkStatus(THREAD), { status: 'unavailable', reason: 'bridge' });
  bridge.supportsFork = true;
  bridge.forkThread = async id => { invoked.push(id); return OTHER; };
  assert.deepEqual(await attachment.forkStatus(CLIENT), { status: 'unavailable', reason: 'closed' });
  assert.deepEqual(await attachment.forkStatus(THREAD), { status: 'native' });
  assert.deepEqual(bridge.reads, []);
  const source = page(THREAD, [turn('previous', [user('u', 'original')])]);
  source.thread.kind = 'codex';
  for (const override of [{ kind: 'other' }, { mode: 'remote' }, { status: { type: 'active', activeFlags: [] } }, { status: { type: 'systemError' } }]) {
    bridge.handler = async () => ({ ...source, thread: { ...source.thread, ...override } });
    await assert.rejects(attachment.forkThread(THREAD, options), { outcome: 'notSubmitted' });
  }
  bridge.handler = async () => ({ ...source, turns: [] });
  await assert.rejects(attachment.forkThread(THREAD, options), { code: 'fork_empty', outcome: 'notSubmitted' });
  bridge.handler = async () => { indexed.delete(THREAD); return source; };
  await assert.rejects(attachment.forkThread(THREAD, options), { outcome: 'notSubmitted' });
  indexed.add(THREAD);
  bridge.handler = async () => source;
  await assert.rejects(attachment.forkThread(THREAD, { canContinue: () => false }), { outcome: 'notSubmitted' });
  assert.deepEqual(invoked, []);
  assert.equal(await attachment.forkThread(THREAD, options), OTHER);
  assert.deepEqual(invoked, [THREAD]); assert.deepEqual(calls, []);
  assert.ok(bridge.reads.every(call => call.id === THREAD && call.includeOutputs === false && call.turnLimit === 1));
  bridge.forkThread = async () => THREAD;
  await assert.rejects(attachment.forkThread(THREAD, options), { code: 'fork_unconfirmed' });
});
