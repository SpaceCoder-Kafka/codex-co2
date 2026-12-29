import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { openDiagnostics } from '../lib/diagnostics.mjs';

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'co2-diagnostics-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const runtimeDir = path.join(root, '.coop');
  const store = await openDiagnostics({ runtimeDir, appInfo: { version: '0.6.3', build: 37003, channel: 'public' } });
  t.after(() => store.close());
  return { root, runtimeDir, store, journal: path.join(runtimeDir, 'diagnostics', 'events.json') };
}

test('diagnostics export only allowlisted structural data and known errors', async t => {
  const { runtimeDir, store, journal } = await fixture(t);
  const secret = 'NEVER_EXPORT_SYNTHETIC_PRIVATE_DATA';
  const event = { event: 'desktop-ipc-failure', code: 'DESKTOP_NO_OWNER', operation: 'share',
    method: 'thread-owner-discovery', phase: 'routing', elapsedMs: 10020,
    threadId: secret, roomId: secret, message: secret, stack: secret, path: secret, token: secret,
    at: secret, toJSON: () => { throw new Error('must not serialize original event'); } };
  store.record(event); event.code = secret;
  store.record({ kind: 'snapshot', revision: 2, status: 'idle', items: [{ id: secret, role: 'assistant', text: secret }] });
  store.record({ event: 'desktop-message-format', code: 'DESKTOP_APP_ASSISTANT_BODY_UNSUPPORTED',
    itemType: 'agentMessage', fallback: 'placeholder', text: secret });
  store.record({ event: 'operation-failure', code: secret, operation: secret, method: secret, phase: secret, elapsedMs: -1 });
  store.record({ event: secret, code: 'DESKTOP_NO_OWNER' });
  const result = await store.collect({ phase: 'ready', rooms: 1, pending: 0, public: false,
    connection: 'unavailable', desktop: { state: 'connected', transport: 'desktop-app-tools', connected: true, forkSupport: 'legacy', secret },
    network: { intranetOnly: true, lanAddress: secret }, ownerUrl: secret, hostname: secret });
  assert.match(result.fileName, /^Codex-Co2-diagnostics-\d{8}T\d{6}Z-[a-f0-9]{8}\.json$/);
  assert.equal(path.dirname(result.path), path.join(runtimeDir, 'diagnostics', 'exports'));
  assert.equal(result.eventCount, 4);
  const raw = await fs.readFile(result.path, 'utf8'), exported = JSON.parse(raw);
  assert.doesNotMatch(raw, new RegExp(secret));
  assert.doesNotMatch(await fs.readFile(journal, 'utf8'), new RegExp(secret));
  assert.deepEqual(exported.app, { name: 'Codex Co²', version: '0.6.3', build: 37003, channel: 'public' });
  assert.deepEqual(exported.status, { phase: 'ready', rooms: 1, pending: 0, public: false, intranetOnly: true,
    connectionState: 'unavailable', desktopState: 'connected', desktopConnected: true, desktopForkSupport: 'legacy', transport: 'desktop-app-tools' });
  assert.deepEqual(exported.counts.byCode, { DESKTOP_NO_OWNER: 1, DESKTOP_APP_ASSISTANT_BODY_UNSUPPORTED: 1, UNKNOWN_ERROR: 1 });
  assert.equal(exported.events[1].itemCount, 1);
  assert.equal(exported.events[1].items, undefined);
  assert.equal(exported.privacy.automaticUpload, false);
  assert.ok(exported.privacy.excluded.includes('Conversation bodies and previews'));
  if (process.platform !== 'win32') {
    for (const folder of [runtimeDir, path.join(runtimeDir, 'diagnostics'), path.dirname(result.path)]) {
      assert.equal((await fs.stat(folder)).mode & 0o777, 0o700);
    }
    for (const file of [journal, result.path]) assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  }
});

test('bounded journal survives restart and revalidates every persisted event', async t => {
  const { runtimeDir, store, journal } = await fixture(t);
  for (let i = 0; i < 530; i++) store.record({ kind: 'snapshot', revision: i, status: 'idle' });
  await store.flush(); await store.close();
  const persisted = JSON.parse(await fs.readFile(journal, 'utf8'));
  assert.equal(persisted.events.length, 500);
  persisted.events[0].text = 'NEVER_EXPORT_TAMPERED_FIELD';
  persisted.events[0].threadId = 'NEVER_EXPORT_TAMPERED_FIELD';
  await fs.writeFile(journal, JSON.stringify({ ...persisted, credentials: 'NEVER_EXPORT_TAMPERED_FIELD' }));
  const restored = await openDiagnostics({ runtimeDir });
  t.after(() => restored.close());
  const result = await restored.collect();
  const raw = await fs.readFile(result.path, 'utf8'), report = JSON.parse(raw);
  assert.equal(result.eventCount, 500);
  assert.equal(report.events[0].revision, 30);
  assert.equal(report.events.at(-1).revision, 529);
  assert.doesNotMatch(raw, /NEVER_EXPORT_TAMPERED_FIELD/);
  assert.ok((await fs.stat(journal)).size < 1024 * 1024);
});

test('errors survive a flood of ordinary observations and retain their priority after restart', async t => {
  const { runtimeDir, store } = await fixture(t);
  store.record({ event: 'operation-failure', operation: 'share', code: 'DESKTOP_READ_FAILED' });
  for (let i = 0; i < 1000; i++) {
    store.record(i % 2 === 0 ? { event: 'snapshot', revision: i, status: 'idle' }
      : { event: 'relay-send', revision: i, sent: true, admittedGuests: 1 });
  }
  await store.close();
  const restored = await openDiagnostics({ runtimeDir });
  t.after(() => restored.close());
  restored.record({ event: 'snapshot', revision: 1000, status: 'idle' });
  const report = JSON.parse(await fs.readFile((await restored.collect()).path, 'utf8'));
  assert.equal(report.events.length, 500);
  assert.equal(report.events[0].code, 'DESKTOP_READ_FAILED');
  assert.equal(report.events[1].revision, 502);
  assert.equal(report.events.at(-1).revision, 1000);
});

test('ordinary observations cannot displace 500 important events', async t => {
  const { store } = await fixture(t);
  const important = [
    { event: 'operation-failure', code: 'DESKTOP_READ_FAILED' },
    { event: 'connection-state', state: 'connected' },
    { event: 'service-lifecycle', phase: 'ready' },
    { event: 'desktop-read-recovery', recovery: 'native-summary' },
    { event: 'relay-send', sent: false, admittedGuests: 1 },
    { event: 'snapshot', status: 'failed' },
    { event: 'share-lifecycle', operation: 'share', phase: 'starting' },
    { event: 'room-connection', state: 'offline' },
    { event: 'public-tunnel', phase: 'closed', exitCode: 1 },
  ];
  for (let i = 0; i < 500; i++) store.record({ ...important[i % important.length], revision: i });
  for (let i = 500; i < 1500; i++) {
    store.record(i % 2 === 0 ? { event: 'snapshot', revision: i, status: 'idle' }
      : { event: 'relay-send', revision: i, sent: false, admittedGuests: 0 });
    store.record({ event: 'desktop-message-format', code: 'DESKTOP_APP_MESSAGE_SUMMARY', itemType: 'agentMessage', fallback: 'placeholder' });
  }
  const report = JSON.parse(await fs.readFile((await store.collect()).path, 'utf8'));
  assert.equal(report.events.length, 500);
  assert.deepEqual(report.events.map(event => event.revision), Array.from({ length: 500 }, (_, i) => i));
});

test('important events stay bounded by removing the oldest important event', async t => {
  const { store } = await fixture(t);
  for (let i = 0; i < 501; i++) store.record({ event: 'operation-failure', code: 'DESKTOP_READ_FAILED', revision: i });
  const report = JSON.parse(await fs.readFile((await store.collect()).path, 'utf8'));
  assert.equal(report.events.length, 500);
  assert.equal(report.events[0].revision, 1);
  assert.equal(report.events.at(-1).revision, 500);
});

test('diagnostics never imports existing runtime files or follows a journal symlink', { skip: process.platform === 'win32' }, async t => {
  const { root, runtimeDir, store, journal } = await fixture(t);
  store.record({ event: 'service-lifecycle', phase: 'ready' }); await store.close();
  const target = path.join(root, 'synthetic-private.json');
  const privateText = '{"secret":"NEVER_READ_EXISTING_RUNTIME_OR_SYMLINK"}';
  await fs.writeFile(target, privateText, { mode: 0o600 });
  await fs.writeFile(path.join(runtimeDir, 'unrelated-state.json'), privateText, { mode: 0o600 });
  await fs.unlink(journal); await fs.symlink(target, journal);
  const restored = await openDiagnostics({ runtimeDir });
  t.after(() => restored.close());
  restored.record({ event: 'operation-failure', operation: 'share', code: 'DESKTOP_APP_SCOPE' });
  await restored.flush();
  const report = JSON.parse(await fs.readFile((await restored.collect()).path, 'utf8'));
  assert.equal(report.storage.persistence, 'failed');
  assert.equal(report.events[0].code, 'DIAGNOSTICS_STORAGE_FAILED');
  assert.doesNotMatch(JSON.stringify(report), /NEVER_READ_EXISTING_RUNTIME_OR_SYMLINK/);
  assert.equal(await fs.readFile(target, 'utf8'), privateText);
  assert.equal((await fs.lstat(journal)).isSymbolicLink(), true);
});

test('unsafe diagnostic and export directories fail locally without interrupting observed operations', { skip: process.platform === 'win32' }, async t => {
  const { root, runtimeDir, store } = await fixture(t);
  await store.close();
  const outside = path.join(root, 'outside'); await fs.mkdir(outside, { mode: 0o700 });
  const diagnostics = path.join(runtimeDir, 'diagnostics');
  await fs.rm(diagnostics, { recursive: true }); await fs.symlink(outside, diagnostics);
  const unavailable = await openDiagnostics({ runtimeDir });
  t.after(() => unavailable.close());
  assert.doesNotThrow(() => unavailable.record({ event: 'operation-failure', operation: 'share', code: 'ENOENT' }));
  await unavailable.flush();
  await assert.rejects(unavailable.collect(), { code: 'DIAGNOSTICS_EXPORT_FAILED' });
  assert.deepEqual(await fs.readdir(outside), []);
  await unavailable.close(); await fs.unlink(diagnostics);
  const repaired = await openDiagnostics({ runtimeDir });
  t.after(() => repaired.close());
  await fs.symlink(outside, path.join(diagnostics, 'exports'));
  await assert.rejects(repaired.collect(), { code: 'DIAGNOSTICS_EXPORT_FAILED' });
  assert.deepEqual(await fs.readdir(outside), []);
});

test('invalid paths, arbitrary metadata and hostile input do not break recording or leak into reports', async t => {
  const invalid = await openDiagnostics({ runtimeDir: 'not-an-absolute-runtime' });
  t.after(() => invalid.close());
  const hostile = new Proxy({}, { get() { throw new Error('NEVER_EXPORT_GETTER_ERROR'); } });
  assert.doesNotThrow(() => invalid.record(hostile));
  invalid.record({ event: 'service-lifecycle', phase: 'failed', code: 'ENOENT' });
  await invalid.flush();
  await assert.rejects(invalid.collect(), { code: 'DIAGNOSTICS_EXPORT_FAILED',
    message: '诊断日志收集失败，请检查本地目录权限后重试。' });
  const { runtimeDir } = await fixture(t);
  const store = await openDiagnostics({ runtimeDir, appInfo: { version: 'NEVER_EXPORT_METADATA', build: 'NEVER_EXPORT_METADATA',
    channel: 'NEVER_EXPORT_METADATA', path: 'NEVER_EXPORT_METADATA',
    codexDesktopVersion: '1.2.3/NEVER_EXPORT_METADATA', codexCliVersion: '0.1.0-NEVER_EXPORT_METADATA' } });
  t.after(() => store.close());
  store.record({ event: 'connection-state', state: 'unavailable', failures: 2 });
  const context = { connection: 'NEVER_EXPORT_METADATA', transport: 'NEVER_EXPORT_METADATA',
    desktopConnected: true, desktopForkSupport: 'NEVER_EXPORT_METADATA', intranetOnly: false, rooms: Infinity, pending: -1 };
  context.self = context;
  const raw = await fs.readFile((await store.collect(context)).path, 'utf8'), report = JSON.parse(raw);
  assert.doesNotMatch(raw, /NEVER_EXPORT_METADATA/);
  assert.deepEqual(report.app, { name: 'Codex Co²', version: null, build: null, channel: 'source' });
  assert.equal(report.environment.codexDesktopVersion, undefined);
  assert.equal(report.environment.codexCliVersion, undefined);
  assert.deepEqual(report.status, { desktopConnected: true, intranetOnly: false });
  assert.equal(report.events[0].failures, 2);
});

test('plugin diagnostics reject raw output, unknown categories and invalid counts in memory and on restart', async t => {
  const { runtimeDir, store, journal } = await fixture(t);
  const secret = 'PRIVATE_PLUGIN_DATA';
  const unsafe = { plugin: secret, operation: 'share', reason: secret, marketplaceScope: secret,
    issueCount: -1, missingManifests: 999999, exitCode: 999, phase: 'export', stderr: secret, stdout: secret, url: secret };
  store.record({ event: 'plugin-failure', code: 'DESKTOP_MARKETPLACE_LIST_FAILED', ...unsafe });
  store.record({ event: 'snapshot', plugin: 'co2-agent', reason: 'timeout', marketplaceScope: 'other-co2', exitCode: 1 });
  await store.close();
  const persisted = JSON.parse(await fs.readFile(journal, 'utf8'));
  assert.doesNotMatch(JSON.stringify(persisted), /PRIVATE_PLUGIN_DATA|marketplaceScope|exitCode|issueCount|missingManifests/);
  Object.assign(persisted.events[0], unsafe);
  await fs.writeFile(journal, JSON.stringify(persisted));
  const restored = await openDiagnostics({ runtimeDir, appInfo: { codexDesktopVersion: '26.1204.51411', codexCliVersion: '0.176.0-alpha.10' } });
  t.after(() => restored.close());
  const report = JSON.parse(await fs.readFile((await restored.collect()).path, 'utf8'));
  assert.equal(report.environment.codexDesktopVersion, '26.1204.51411');
  assert.equal(report.environment.codexCliVersion, '0.176.0-alpha.10');
  assert.deepEqual(Object.keys(report.events[0]).sort(), ['at', 'code', 'event', 'scenario']);
  assert.deepEqual(Object.keys(report.events[1]).sort(), ['at', 'event', 'scenario']);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE_PLUGIN_DATA/);
});

test('bridge upgrade failures keep their defined code and stage without raw installer output', async t => {
  const { store } = await fixture(t);
  store.record({ event: 'plugin-failure', code: 'DESKTOP_BRIDGE_UPDATE_FAILED', phase: 'upgrade',
    message: 'NEVER_EXPORT_UPGRADE_OUTPUT', stderr: 'NEVER_EXPORT_UPGRADE_OUTPUT' });
  const report = JSON.parse(await fs.readFile((await store.collect()).path, 'utf8'));
  assert.equal(report.events[0].code, 'DESKTOP_BRIDGE_UPDATE_FAILED');
  assert.equal(report.events[0].phase, 'upgrade');
  assert.equal(report.events[0].scenario, 'desktop-connection');
  assert.doesNotMatch(JSON.stringify(report), /NEVER_EXPORT_UPGRADE_OUTPUT/);
});

test('legacy plugin failures survive a restart without guessing a plugin, command or cause', async t => {
  const { runtimeDir, store, journal } = await fixture(t);
  await store.close();
  const legacy = { at: '2026-12-01T00:00:00.000Z', event: 'plugin-failure', code: 'DESKTOP_BRIDGE_OPERATION_FAILED',
    phase: 'installation', scenario: 'desktop-connection' };
  await fs.writeFile(journal, JSON.stringify({ formatVersion: 1, events: [legacy] }), { mode: 0o600 });
  const restored = await openDiagnostics({ runtimeDir });
  t.after(() => restored.close());
  restored.record({ event: 'plugin-check', plugin: 'co2-agent', status: 'ready' });
  const report = JSON.parse(await fs.readFile((await restored.collect()).path, 'utf8'));
  assert.deepEqual(report.events[0], legacy);
  assert.equal(report.events[1].status, 'ready');
});

test('read diagnostics retain only bounded page parameters and fixed recovery categories', async t => {
  const { store } = await fixture(t);
  const secret = 'NEVER_EXPORT_READ_ERROR_OR_CURSOR';
  store.record({ event: 'desktop-read-attempt', code: 'DESKTOP_APP_READ_CURSOR_INVALID', phase: 'item-page',
    itemLimit: 32, turnLimit: 999, includeOutputs: true, cursor: secret, threadId: secret, message: secret });
  store.record({ event: 'desktop-read-recovery', code: 'DESKTOP_APP_READ_CURSOR_INVALID', recovery: 'recent-history', text: secret });
  const raw = await fs.readFile((await store.collect()).path, 'utf8'), report = JSON.parse(raw);
  assert.equal(report.events[0].itemLimit, 32); assert.equal(report.events[0].turnLimit, undefined);
  assert.equal(report.events[0].includeOutputs, true); assert.equal(report.events[0].phase, 'item-page');
  assert.equal(report.events[1].recovery, 'recent-history');
  assert.equal(report.events[0].scenario, 'desktop-read');
  assert.doesNotMatch(raw, new RegExp(secret));
});

test('native summary diagnostics allow only defined item types, fallbacks and recoveries', async t => {
  const { store } = await fixture(t);
  const itemTypes = ['functionCallOutput', 'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'plan'];
  const secret = 'NEVER_EXPORT_ARBITRARY_SUMMARY_VALUES';
  for (const itemType of itemTypes) {
    store.record({ event: 'desktop-message-format', code: 'DESKTOP_APP_MESSAGE_SUMMARY', itemType, fallback: 'omitted', text: secret });
  }
  store.record({ event: 'desktop-message-format', code: 'DESKTOP_APP_MESSAGE_SUMMARY',
    itemType: 'userMessage', fallback: 'text' });
  store.record({ event: 'desktop-message-format', code: 'DESKTOP_APP_MESSAGE_SUMMARY',
    itemType: 'agentMessage', fallback: 'placeholder' });
  store.record({ event: 'desktop-read-recovery', recovery: 'native-summary' });
  store.record({ event: 'desktop-message-format', code: 'DESKTOP_APP_MESSAGE_SUMMARY',
    itemType: secret, fallback: secret, recovery: secret });
  const raw = await fs.readFile((await store.collect()).path, 'utf8'), report = JSON.parse(raw);
  assert.deepEqual(report.events.slice(0, itemTypes.length).map(event => [event.itemType, event.fallback]),
    itemTypes.map(itemType => [itemType, 'omitted']));
  assert.equal(report.events[6].itemType, 'userMessage');
  assert.equal(report.events[6].fallback, 'text');
  assert.equal(report.events[7].itemType, 'agentMessage');
  assert.equal(report.events[7].fallback, 'placeholder');
  assert.equal(report.events[8].recovery, 'native-summary');
  assert.equal(report.events[9].itemType, undefined);
  assert.equal(report.events[9].fallback, undefined);
  assert.equal(report.events[9].recovery, undefined);
  assert.doesNotMatch(raw, new RegExp(secret));
});

test('format floods aggregate safely and preserve the connection failure sequence across restart', async t => {
  const { runtimeDir, store, journal } = await fixture(t);
  const secret = 'NEVER_EXPORT_FORMAT_FLOOD_CONTENT_OR_ID';
  const start = Date.parse('2026-12-05T08:56:10.000Z');
  const at = seconds => new Date(start + seconds * 1000).toISOString();
  for (const [i, state] of ['online', 'offline', 'online'].entries()) {
    store.record({ event: 'room-connection', state, phase: 'connect', at: at(i) });
  }
  store.record({ event: 'operation-failure', operation: 'share', code: 'DESKTOP_READ_FAILED', at: at(3) });
  const itemTypes = ['agentMessage', 'userMessage', 'functionCallOutput', 'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'plan'];
  for (let second = 4; second < 64; second++) {
    for (let i = 0; i < 40; i++) {
      store.record({ event: 'desktop-message-format', code: 'DESKTOP_APP_MESSAGE_SUMMARY',
        itemType: itemTypes[i % itemTypes.length], fallback: 'omitted', at: at(second), text: secret, threadId: secret });
    }
    store.record({ event: 'snapshot', status: 'idle', at: at(second) });
    store.record({ event: 'relay-send', sent: true, admittedGuests: 1, at: at(second) });
  }
  const before = JSON.parse(await fs.readFile((await store.collect()).path, 'utf8'));
  const assertSequence = report => {
    assert.deepEqual(report.events.filter(event => event.event === 'room-connection').map(event => event.state), ['online', 'offline', 'online']);
    assert.equal(report.events.find(event => event.event === 'operation-failure').code, 'DESKTOP_READ_FAILED');
    assert.ok(report.events.length <= 500);
    assert.doesNotMatch(JSON.stringify(report), new RegExp(secret));
  };
  assertSequence(before);
  const formats = before.events.filter(event => event.event === 'desktop-message-format');
  assert.equal(formats.length, 8);
  for (const event of formats) {
    assert.equal(event.occurrences, 300);
    assert.equal(event.at, at(4));
    assert.equal(event.lastAt, at(63));
  }
  await store.close();
  const restored = await openDiagnostics({ runtimeDir });
  t.after(() => restored.close());
  restored.record({ event: 'desktop-message-format', code: 'DESKTOP_APP_MESSAGE_SUMMARY',
    itemType: 'agentMessage', fallback: 'omitted', at: at(64) });
  const after = JSON.parse(await fs.readFile((await restored.collect()).path, 'utf8'));
  assertSequence(after);
  assert.equal(after.events.length, before.events.length);
  const resumed = after.events.find(event => event.itemType === 'agentMessage');
  assert.equal(resumed.occurrences, 301);
  assert.equal(resumed.at, at(4));
  assert.equal(resumed.lastAt, at(64));
  assert.ok((await fs.stat(journal)).size < 1024 * 1024);
  if (process.platform !== 'win32') assert.equal((await fs.stat(journal)).mode & 0o777, 0o600);
});

test('retention removes routine observations before formats and cleans evicted aggregate indexes', async t => {
  const { store } = await fixture(t);
  for (let i = 0; i < 498; i++) store.record({ event: 'connection-state', state: 'online', revision: i });
  store.record({ event: 'snapshot', status: 'idle' });
  const format = itemType => ({ event: 'desktop-message-format', code: 'DESKTOP_APP_MESSAGE_SUMMARY', itemType, fallback: 'omitted' });
  store.record(format('agentMessage'));
  store.record(format('userMessage'));
  let report = JSON.parse(await fs.readFile((await store.collect()).path, 'utf8'));
  assert.equal(report.events.length, 500);
  assert.equal(report.events.some(event => event.event === 'snapshot'), false);
  assert.deepEqual(report.events.filter(event => event.event === 'desktop-message-format').map(event => event.itemType), ['agentMessage', 'userMessage']);
  store.record({ event: 'operation-failure', code: 'DESKTOP_READ_FAILED' });
  store.record(format('agentMessage'));
  store.record(format('agentMessage'));
  report = JSON.parse(await fs.readFile((await store.collect()).path, 'utf8'));
  assert.equal(report.events.length, 500);
  assert.equal(report.events.filter(event => event.event === 'connection-state').length, 498);
  const formats = report.events.filter(event => event.event === 'desktop-message-format');
  assert.equal(formats.length, 1);
  assert.equal(formats[0].itemType, 'agentMessage');
  assert.equal(formats[0].occurrences, 2);
});

test('format aggregate metadata is bounded, revalidated and reconstructed from legacy journal entries', async t => {
  const { runtimeDir, store, journal } = await fixture(t);
  await store.close();
  const firstAt = '2026-12-05T08:56:00.000Z', lastAt = '2026-12-05T08:56:05.000Z';
  const format = (itemType, extra = {}) => ({ event: 'desktop-message-format', code: 'DESKTOP_APP_MESSAGE_SUMMARY',
    itemType, fallback: 'omitted', at: firstAt, ...extra });
  const secret = 'NEVER_EXPORT_INVALID_AGGREGATE_METADATA';
  const invalid = [-1, 0, 1.5, 1_000_000_001, secret, null];
  const itemTypes = ['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'plan', 'userMessage'];
  const events = [format('agentMessage'), format('agentMessage', { occurrences: 4, lastAt, text: secret }),
    format('functionCallOutput', { occurrences: 1_000_000_000 }), format('functionCallOutput'),
    ...invalid.map((occurrences, i) => format(itemTypes[i], { occurrences, lastAt: i % 2 === 0 ? secret : '2026-12-04T08:56:00.000Z' })),
    { event: 'connection-state', state: 'online', at: firstAt, occurrences: 99, lastAt }];
  await fs.writeFile(journal, JSON.stringify({ formatVersion: 1, events }), { mode: 0o600 });
  const restored = await openDiagnostics({ runtimeDir });
  t.after(() => restored.close());
  restored.record(format('agentMessage', { at: lastAt }));
  const raw = await fs.readFile((await restored.collect()).path, 'utf8'), report = JSON.parse(raw);
  const agent = report.events.find(event => event.itemType === 'agentMessage');
  assert.equal(agent.occurrences, 6);
  assert.equal(agent.at, firstAt);
  assert.equal(agent.lastAt, lastAt);
  assert.equal(report.events.find(event => event.itemType === 'functionCallOutput').occurrences, 1_000_000_000);
  for (const itemType of itemTypes) {
    const event = report.events.find(entry => entry.itemType === itemType);
    assert.equal(event.occurrences, 1);
    assert.equal(event.lastAt, firstAt);
  }
  const connection = report.events.find(event => event.event === 'connection-state');
  assert.equal(connection.occurrences, undefined);
  assert.equal(connection.lastAt, undefined);
  assert.doesNotMatch(raw, new RegExp(secret));
  assert.doesNotMatch(await fs.readFile(journal, 'utf8'), new RegExp(secret));
});

test('share, room and tunnel diagnostics accept only defined structural values', async t => {
  const { store } = await fixture(t);
  const secret = 'NEVER_EXPORT_RELAY_REASON_STDERR_URL_OR_ID';
  const privateFields = { reason: secret, stderr: secret, rawstderr: secret, url: secret, roomId: secret };
  store.record({ event: 'share-lifecycle', operation: 'share', phase: 'starting', ...privateFields });
  store.record({ event: 'share-lifecycle', operation: 'reshare', phase: 'ready' });
  store.record({ event: 'share-lifecycle', operation: 'share', phase: 'failed' });
  for (const state of ['connecting', 'online', 'offline']) {
    store.record({ event: 'room-connection', state, phase: 'connect', closeCode: 1000, code: 'ECONNRESET', systemCode: 'ECONNRESET', ...privateFields });
  }
  store.record({ event: 'room-connection', state: 'offline', phase: 'deadline', closeCode: 4999 });
  for (const phase of ['starting', 'ready', 'stopped', 'closed', 'failed']) {
    store.record({ event: 'public-tunnel', phase, exitCode: 0, ...privateFields });
  }
  const signals = ['SIGINT', 'SIGTERM', 'SIGKILL', 'SIGHUP', 'SIGABRT', 'SIGSEGV', 'SIGPIPE'];
  for (const signal of signals) store.record({ event: 'public-tunnel', phase: 'closed', exitCode: 255, signal });
  store.record({ event: 'share-lifecycle', operation: 'login', phase: 'closed', closeCode: 1000, exitCode: 0, signal: 'SIGINT' });
  for (const closeCode of [999, 5000, 1000.5, '1000', null, secret]) {
    store.record({ event: 'room-connection', state: 'connected', phase: 'read', closeCode });
  }
  for (const exitCode of [-1, 256, 0.5, '0', null, secret]) {
    store.record({ event: 'public-tunnel', phase: 'connect', exitCode, signal: secret });
  }
  const raw = await fs.readFile((await store.collect()).path, 'utf8'), report = JSON.parse(raw);
  assert.ok(report.events.every(event => event.scenario === 'relay'));
  assert.deepEqual(report.events.slice(0, 3).map(event => [event.operation, event.phase]), [['share', 'starting'], ['reshare', 'ready'], ['share', 'failed']]);
  assert.deepEqual(report.events.slice(3, 6).map(event => event.state), ['connecting', 'online', 'offline']);
  assert.equal(report.events[3].closeCode, 1000);
  assert.equal(report.events[3].code, 'ECONNRESET');
  assert.equal(report.events[3].systemCode, 'ECONNRESET');
  assert.equal(report.events[6].closeCode, 4999);
  assert.equal(report.events[6].phase, 'deadline');
  assert.deepEqual(report.events.slice(7, 12).map(event => event.phase), ['starting', 'ready', 'stopped', 'closed', 'failed']);
  assert.deepEqual(report.events.slice(12, 19).map(event => [event.exitCode, event.signal]), signals.map(signal => [255, signal]));
  for (const event of report.events.slice(19)) {
    for (const key of ['operation', 'phase', 'state', 'closeCode', 'exitCode', 'signal']) assert.equal(event[key], undefined);
  }
  assert.doesNotMatch(raw, new RegExp(secret));
});

test('diagnostic status distinguishes total, online and offline room counts with the same bounds', async t => {
  const { store } = await fixture(t);
  const report = JSON.parse(await fs.readFile((await store.collect({ rooms: 3, roomsOnline: 1, roomsOffline: 2 })).path, 'utf8'));
  assert.deepEqual(report.status, { rooms: 3, roomsOnline: 1, roomsOffline: 2 });
  const edges = JSON.parse(await fs.readFile((await store.collect({ rooms: 2, roomsOnline: 0, roomsOffline: 1_000_000_000 })).path, 'utf8'));
  assert.deepEqual(edges.status, { rooms: 2, roomsOnline: 0, roomsOffline: 1_000_000_000 });
  for (const invalid of [-1, 1.5, 1_000_000_001, Infinity, 'NEVER_EXPORT_ROOM_COUNT_METADATA']) {
    const raw = await fs.readFile((await store.collect({ rooms: 3, roomsOnline: invalid, roomsOffline: invalid })).path, 'utf8');
    assert.deepEqual(JSON.parse(raw).status, { rooms: 3 });
    assert.doesNotMatch(raw, /NEVER_EXPORT_ROOM_COUNT_METADATA/);
  }
});

test('public readiness diagnostics keep only known failure categories and bounded HTTP status codes', async t => {
  const { store } = await fixture(t);
  const secret = 'NEVER_EXPORT_PRIVATE_REASON';
  for (const httpStatus of [502, 99, 600, 200.5, '404', secret]) {
    store.record({ event: 'public-tunnel', phase: 'checking', reason: 'http', httpStatus, body: secret });
  }
  store.record({ event: 'public-tunnel', phase: 'failed', reason: secret, httpStatus: 403 });
  store.record({ event: 'operation-failure', operation: 'share', code: 'PUBLIC_HEALTH_TIMEOUT' });
  const raw = await fs.readFile((await store.collect()).path, 'utf8'), { events } = JSON.parse(raw);
  assert.doesNotMatch(raw, new RegExp(secret));
  assert.equal(events[0].httpStatus, 502);
  assert.ok(events.slice(1).every(event => event.httpStatus === undefined));
  assert.ok(events.every(event => event.scenario === 'relay'));
});

test('public tunnel exit failures retain their fixed relay code without raw process output', async t => {
  const { store } = await fixture(t);
  const secret = 'NEVER_EXPORT_TUNNEL_EXIT_MESSAGE_OR_STDERR';
  store.record({ event: 'operation-failure', operation: 'share', code: 'PUBLIC_TUNNEL_EXITED', message: secret, stderr: secret });
  const raw = await fs.readFile((await store.collect()).path, 'utf8'), report = JSON.parse(raw);
  assert.equal(report.events[0].code, 'PUBLIC_TUNNEL_EXITED');
  assert.equal(report.events[0].scenario, 'relay');
  assert.doesNotMatch(raw, new RegExp(secret));
});
