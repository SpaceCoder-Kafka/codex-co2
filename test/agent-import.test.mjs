import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { CLAUDE_IMPORT, claudeImportHandlers } from '../lib/claude-code-import.mjs';
import { parseClaudeTranscript } from '../lib/claude-code-transcript.mjs';
import { createImportedSession, localImportTarget } from '../lib/receiver-import.mjs';
import { harnessSeed, harnessImportHandlers, harnessNavigation } from '../lib/deepseek-import.mjs';
import { deepseekView } from '../lib/deepseek-provider.mjs';
import { UUID } from '../lib/host-protocol.mjs';

const local = { skip: process.platform === 'win32' };
const attachment = { kind: 'file', id: '1'.repeat(64), name: '合成资料.txt' };
const snapshot = { version: 2, title: 'Synthetic history', truncated: false, messages: [
  { role: 'user', text: 'question\nwith Markdown', attachments: [attachment] },
  { role: 'assistant', text: 'answer', attachments: [] },
  { role: 'assistant', text: 'https://example.invalid', attachments: [{ kind: 'image', id: '2'.repeat(64), name: 'photo', remoteUrl: 'https://example.invalid/photo' }] },
  { role: 'user', text: 'next question', attachments: [{ ...attachment, id: '3'.repeat(64), unavailable: true }] },
] };
const fetchAsset = async ref => { assert.deepEqual(ref, attachment); return Buffer.from('synthetic file'); };
const makePair = ({ importId, sessionId }) => ({ importId, sessionId });
const until = async condition => {
  for (let i = 0; i < 200; i++) { if (condition()) return; await delay(5); }
  assert.fail('condition not met');
};

async function fixture(t) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'co2-synthetic-')));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const runtimeDir = path.join(home, '.coop'), desktop = path.join(home, 'desktop'), config = path.join(home, '.claude');
  const projects = path.join(config, 'projects');
  for (const dir of [runtimeDir, desktop, config, projects]) await fs.mkdir(dir, { mode: 0o700 });
  const options = { home, cli: path.join(home, 'synthetic-cli'), env: { HOME: home, CLAUDE_CONFIG_DIR: config,
    ANTHROPIC_API_KEY: 'fake-do-not-inherit', NODE_OPTIONS: 'do-not-inherit' }, desktopDirs: [desktop],
    platform: 'darwin', waitMs: 0, desktopInstalled: true, run: async () => ({ stdout: '2.1.341 (Claude Code)\n' }) };
  return { home, config, projects, desktop, runtimeDir, options };
}

function checkHistory(history) {
  assert.deepEqual(history.map(m => m.role), snapshot.messages.map(m => m.role));
  assert.match(history[0].text, /^question\nwith Markdown\n\n\[合成资料\.txt\]\(.*imported-projects/);
  assert.equal(history[1].text, 'answer');
  assert.match(history[2].text, /^https:\/\/example\.invalid\n\n.*https:\/\/example\.invalid\/photo/);
  assert.match(history[3].text, /^next question\n\n.*未保存/);
}

test('a missing Codex re-share receipt does not hide a verified session or its local files', local, async t => {
  const { runtimeDir } = await fixture(t);
  const blocker = path.join(runtimeDir, 'import-attachment-receipts');
  await fs.writeFile(blocker, 'untouched');
  const sessionId = randomUUID();
  const target = localImportTarget({ id: 'codex', name: 'Codex', level: 'full' }, {
    importStatus: () => true,
    importSession({ importId, messages }) { checkHistory(messages); return { importId, sessionId }; },
    revealImported(pair) { return pair.sessionId === sessionId; },
  });
  const result = await createImportedSession({ snapshot, runtimeDir, fetchAsset }, target);
  assert.equal(result.sessionId, sessionId);
  assert.equal(result.attachments.saved, 1);
  assert.equal(result.attachments.reshareUnavailable, true);
  assert.equal(await fs.readFile(blocker, 'utf8'), 'untouched');
  const attachments = path.join(runtimeDir, 'imported-projects', result.importId, 'attachments');
  const [file] = await fs.readdir(attachments);
  assert.equal(await fs.readFile(path.join(attachments, file), 'utf8'), 'synthetic file');
  assert.deepEqual(await target.request('sessions/revealImported', makePair(result)), { opened: true });
});

test('Claude creates a private standalone transcript and requires matching fresh Desktop Code metadata after launch', local, async t => {
  const { home, runtimeDir, projects, desktop, options } = await fixture(t);
  const calls = [];
  options.run = async (file, args, opt) => {
    assert.equal(opt.env.ANTHROPIC_API_KEY, undefined);
    assert.equal(opt.env.NODE_OPTIONS, undefined);
    assert.equal(opt.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
    if (args[0] === '--version') {
      assert.equal(file, options.cli);
      return { stdout: '2.1.341 (Claude Code)' };
    }
    calls.push({ file, args, cwd: opt.cwd });
    return { stdout: 'Opening session' };
  };
  const target = localImportTarget(CLAUDE_IMPORT, claudeImportHandlers(runtimeDir, options));
  assert.deepEqual(await target.request('sessions/importStatus'), { available: true });
  assert.deepEqual(await fs.readdir(projects), []);
  const result = await createImportedSession({ snapshot, runtimeDir, fetchAsset }, target);
  assert.deepEqual(calls, []);
  const { importId, sessionId } = result;
  assert.ok(UUID.test(sessionId));
  assert.notEqual(sessionId, importId);
  const cwd = path.join(runtimeDir, 'imported-projects', importId);
  const project = path.join(projects, cwd.replace(/[^A-Za-z0-9]/g, '-'));
  const file = path.join(project, sessionId + '.jsonl');
  assert.deepEqual(await fs.readdir(project), [sessionId + '.jsonl']);
  assert.equal((await fs.stat(project)).mode & 0o777, 0o700);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  const body = await fs.readFile(file, 'utf8');
  const entries = body.trimEnd().split('\n').map(JSON.parse);
  assert.equal(entries.pop().customTitle, snapshot.title);
  assert.equal(parseClaudeTranscript(body).title, snapshot.title);
  for (const [i, entry] of entries.entries()) {
    assert.equal(entry.parentUuid, entries[i - 1]?.uuid ?? null);
    assert.ok(UUID.test(entry.uuid));
    assert.equal(entry.isSidechain, false);
    assert.equal(entry.sessionId, sessionId);
    assert.equal(entry.cwd, cwd);
    assert.deepEqual(entry.message.content.map(b => b.type), ['text']);
  }
  checkHistory(entries.map(e => ({ role: e.type, text: e.message.content[0].text })));
  const pair = makePair(result);
  const reveal = candidate => target.request('sessions/revealImported', candidate);
  assert.deepEqual(await reveal({ ...pair, sessionId: randomUUID() }), { opened: false });
  assert.equal(calls.length, 0);
  const metadata = async (extra, localId = sessionId) => {
    const id = 'local_' + localId;
    const dir = path.join(desktop, randomUUID(), randomUUID());
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, id + '.json');
    await fs.writeFile(file, JSON.stringify({ sessionId: id, cliSessionId: sessionId, cwd, title: 'Synthetic', ...extra }));
    const time = (Date.now() + 200) / 1000;
    await fs.utimes(file, time, time);
    return file;
  };
  await metadata({ cliSessionId: randomUUID() });
  await metadata({ cwd: home });
  await metadata({ isArchived: true });
  await metadata({}, randomUUID());
  const stale = await metadata({});
  await fs.utimes(stale, 1000, 1000);
  assert.deepEqual(await reveal(pair), { opened: false });
  assert.deepEqual(calls, [{ file: '/usr/bin/open', args: ['-b', 'com.anthropic.claudefordesktop', 'claude://resume?session=' + sessionId], cwd }]);
  await metadata({ title: undefined });
  assert.deepEqual(await reveal(pair), { opened: true });
  assert.equal(calls.length, 1, 'a late Desktop acknowledgement prevents duplicate handoff');
  assert.deepEqual(await fs.readdir(projects), [path.basename(project)]);
  assert.equal(await fs.readFile(file, 'utf8'), body);
});

test('macOS lets Claude-3p adopt only the generated ID even with a signed-out CLI and a launch retry', local, async t => {
  const { options, runtimeDir, home, projects } = await fixture(t);
  const catalog = path.join(home, 'Library/Application Support/Claude-3p/claude-code-sessions');
  const account = path.join(catalog, 'synthetic-account', 'synthetic-org');
  await fs.mkdir(account, { recursive: true, mode: 0o700 });
  delete options.desktopDirs;
  const requests = [];
  options.run = async (file, args, { cwd }) => {
    if (file === options.cli && args.length === 1 && args[0] === '--version') return { stdout: '2.1.345 (Claude Code)' };
    requests.push({ file, args });
    if (requests.length === 1) throw new Error('Desktop unavailable');
    const sid = new URL(args[2]).searchParams.get('session');
    const sessionId = 'local_' + sid;
    await fs.writeFile(path.join(account, sessionId + '.json'), JSON.stringify({ sessionId, cliSessionId: sid, cwd }));
    return { stdout: '' };
  };
  const target = localImportTarget(CLAUDE_IMPORT, claudeImportHandlers(runtimeDir, options));
  const imported = await createImportedSession({ snapshot: { ...snapshot, title: 'claude://code/new?q=untrusted' }, runtimeDir, fetchAsset }, target);
  const pair = makePair(imported);
  assert.deepEqual(await target.request('sessions/revealImported', pair), { opened: false });
  assert.deepEqual(await target.request('sessions/revealImported', pair), { opened: true });
  assert.deepEqual(requests, Array(2).fill({ file: '/usr/bin/open',
    args: ['-b', 'com.anthropic.claudefordesktop', 'claude://resume?session=' + pair.sessionId] }));
  const dirs = await fs.readdir(projects);
  assert.equal(dirs.length, 1);
  assert.deepEqual(await fs.readdir(path.join(projects, dirs[0])), [pair.sessionId + '.jsonl']);
});

test('Claude fails closed on CLI-only installs, incompatible versions, unsafe roots and pre-existing project paths', local, async t => {
  const { options, home, runtimeDir, projects } = await fixture(t);
  const target = extra => localImportTarget(CLAUDE_IMPORT, claudeImportHandlers(runtimeDir, { ...options, ...extra }));
  for (const settings of [{ desktopInstalled: false }, { desktopDirs: [] }, { desktopDirs: [path.join(home, 'uninitialized')] },
    { run: async () => ({ stdout: '2.1.284 (Claude Code)' }) },
    { run: async () => ({ stdout: '3.0.0 (Claude Code)' }) }, { run: async () => ({ stdout: '2.1.341 (other program)' }) }]) {
    assert.deepEqual(await target(settings).request('sessions/importStatus'), { available: false });
  }
  const importId = randomUUID(), cwd = path.join(runtimeDir, 'imported-projects', importId);
  await fs.mkdir(cwd, { recursive: true, mode: 0o700 });
  const dir = path.join(projects, cwd.replace(/[^A-Za-z0-9]/g, '-'));
  await fs.mkdir(dir, { mode: 0o700 });
  await fs.writeFile(path.join(dir, 'marker'), 'untouched');
  const data = { importId, title: 'test', truncated: false, messages: [{ role: 'user', text: 'synthetic' }] };
  await assert.rejects(target().request('sessions/import', data), { outcome: 'notSubmitted' });
  assert.deepEqual(await fs.readdir(dir), ['marker']);
  assert.equal(await fs.readFile(path.join(dir, 'marker'), 'utf8'), 'untouched');
  await fs.rename(projects, path.join(home, 'elsewhere'));
  await fs.symlink(path.join(home, 'elsewhere'), projects);
  assert.equal((await target().request('sessions/importStatus')).available, false);
});

test('Harness seeds are chronological closed turns with a replaceable system head, without tool events or follow-ups', () => {
  const messages = ['user', 'user', 'assistant', 'assistant', 'user'].map((role, i) => ({ role, text: String(i) }));
  const seed = harnessSeed({ title: '合成会话'.repeat(50) + '（可见片段）', truncated: true, messages }, 10);
  assert.equal(seed[2].type, 'system/message');
  assert.deepEqual(seed[2].data.message.content, []);
  assert.equal(seed.filter(e => e.type === 'turn/end').length, 3);
  assert.equal(seed.at(-1).data.reason.kind, 'interrupted');
  assert.equal(seed.filter(e => e.type === 'step/start').length, seed.filter(e => e.type === 'step/end').length);
  assert.ok(seed.every((e, i) => e.seq === i && e.time === 10));
  const title = seed.find(e => e.type === 'session/title').data.title;
  assert.ok(Buffer.byteLength(title) <= 80);
  assert.ok(title.endsWith('（可见片段）'));
  assert.equal(seed.some(e => e.type.startsWith('tool/')), false);
  assert.deepEqual(deepseekView(seed, { title: 'test' }).turns.flatMap(x => x.items.map(({ role, text }) => ({ role, text }))), messages);
});

function fakeHarness(t) {
  const disposers = [], calls = [];
  let route, stored, corrupt = false, failAttach = false;
  const services = {
    connection: { fetch: { register(definition) {
      route = definition;
      return () => { route = null; };
    } } },
    workspaceRegistry: { async create(cwd, title) {
      calls.push(['workspace', cwd, title]);
      return { async attachSession(id) {
        calls.push(['attach', id]);
        if (failAttach) throw new Error('attachment failed');
        assert.equal(id, stored.header.id);
      } };
    } },
    sessionPersistence: {
      async create(header) {
        assert.equal(stored, undefined);
        calls.push(['create', header.id]);
        stored = { header };
        return { append(events) { stored.events = structuredClone(events); calls.push(['append']); },
          flush() { calls.push(['flush']); }, close() { calls.push(['close-writer']); } };
      },
      async open(id, mode) {
        assert.equal(id, stored.header.id);
        assert.equal(mode, 'read');
        return { header: stored.header, read() {
          calls.push(['read']);
          if (corrupt) stored.events.find(e => e.type === 'user/message').data.content[0].text = 'changed';
          return stored;
        }, close() { calls.push(['close-reader']); } };
      },
    },
    sessionProjectionCache: { coldSnapshot(header, offset, events) {
      assert.equal(header, stored.header); assert.equal(offset, 0); assert.deepEqual(events, stored.events);
      calls.push(['projection']);
    } },
  };
  const ctx = { effect(fn) { disposers.push(fn()); }, get(name) { return services[name]; },
    sessions: { prepare(id, { seed, meta }) {
      calls.push(['prepare', id]);
      assert.ok(UUID.test(id)); assert.ok(seed.length); assert.equal(meta.isSeeded, false);
      return { header: { version: 4, id, ...meta } };
    } } };
  const dispose = () => { for (const fn of disposers.splice(0).reverse()) fn(); };
  t.after(dispose);
  return { ctx, calls, get route() { return route; }, get stored() { return stored; }, dispose,
    corrupt() { corrupt = true; }, setFailAttach(value) { failAttach = value; } };
}

function harnessTarget(ctx, navigation, runtimeDir) {
  const handlers = harnessImportHandlers(ctx, navigation);
  return localImportTarget({ id: 'deepseek-harness', name: 'DeepSeek Harness', level: 'full' },
    { ...handlers, importSession: data => handlers.importSession(data, { runtimeDir }) });
}

test('Harness verifies persistence before attaching and rebinding, and a failed reveal only retries the saved ID', local, async t => {
  const { runtimeDir } = await fixture(t);
  const h = fakeHarness(t), opened = [];
  const target = harnessTarget(h.ctx, { ready: () => true, open: sessionId => { opened.push(sessionId); return true; } }, runtimeDir);
  h.setFailAttach(true);
  const result = await createImportedSession({ runtimeDir, snapshot, fetchAsset }, target);
  const { sessionId, importId } = result;
  assert.deepEqual(h.calls.map(c => c[0]), ['prepare', 'workspace', 'create', 'append', 'flush', 'close-writer', 'read', 'close-reader', 'projection', 'attach']);
  assert.equal(h.stored.header.cwd, path.join(runtimeDir, 'imported-projects', importId));
  assert.equal(h.calls[1][2], 'Co² · ' + importId.slice(0, 8));
  checkHistory(h.stored.events.filter(e => ['user/message', 'assistant/message'].includes(e.type))
    .map(e => e.data.message ?? e.data).map(m => ({ role: m.role, text: m.content[0].text })));
  assert.deepEqual(await target.request('sessions/revealImported', { importId, sessionId: randomUUID() }), { opened: false });
  await assert.rejects(target.request('sessions/revealImported', makePair(result)));
  assert.deepEqual(opened, []);
  h.setFailAttach(false);
  assert.deepEqual(await target.request('sessions/revealImported', makePair(result)), { opened: true });
  assert.deepEqual(opened, [sessionId]);
  assert.equal(h.calls.filter(c => c[0] === 'create').length, 1);
  await assert.rejects(target.request('sessions/import', { importId, title: 'replay', truncated: false, messages: [{ role: 'user', text: 'test' }] }),
    { outcome: 'notSubmitted' });
});

test('Harness never reveals mismatched persisted history or treats it as safe to submit again', local, async t => {
  const { runtimeDir } = await fixture(t), h = fakeHarness(t);
  h.corrupt();
  const target = harnessTarget(h.ctx, { ready: () => true, open: () => assert.fail() }, runtimeDir);
  await assert.rejects(createImportedSession({ runtimeDir, snapshot, fetchAsset }, target), { outcome: 'unknown' });
  assert.equal(h.calls.at(-1)[0], 'close-reader');
  assert.equal((await fs.readdir(path.join(runtimeDir, 'imported-projects'))).length, 1);
});

test('the owner-only Harness client refreshes and opens just the pending native session, never a browser-selected ID', async t => {
  const h = fakeHarness(t);
  const navigation = harnessNavigation(h.ctx);
  const route = h.route;
  assert.deepEqual(route.methods, ['POST']);
  assert.equal(navigation.ready(), false);
  const events = [], wire = [], clientCleanups = [];
  let selected, temporary, openState = 'open';
  const client = { effect(fn) { clientCleanups.push(fn()); },
    sessions: {
      list: { getSnapshot: () => ({ byId: { [selected ?? temporary]: { retainedBy: { mainView: 1 } } } }) },
      async refresh() { events.push('refresh'); },
      retain(sessionId, options) {
        assert.equal(options.source, 'mainView');
        events.push('retain');
        temporary = sessionId;
        const ready = Promise.resolve().then(() => {
          events.push('ready');
          return { session: { getSnapshot: () => ({ sessionId, openState }) } };
        });
        return { sessionId, ready, release() { temporary = undefined; events.push('release'); } };
      },
    },
    uiWorkspace: { openSession(id) { selected = id; events.push(id); } },
  };
  const post = async (url, options) => {
    assert.equal(new URL(url).pathname, route.path);
    wire.push(JSON.parse(options.body));
    return await route.fetch(new Request(url, options));
  };
  const manifest = JSON.parse(await fs.readFile(new URL('../plugins/deepseek-harness/package.json', import.meta.url), 'utf8'));
  const code = await fs.readFile(new URL('../plugins/deepseek-harness/client.js', import.meta.url), 'utf8');
  let plugin;
  const window = { __ModuleLoader__: { load({ id, factory }) { assert.equal(id, manifest.name); plugin = factory(); } } };
  const location = new URL('https://example.invalid/');
  vm.runInNewContext(code, { window, document: { baseURI: 'dsh-app://app/' }, location, URL, fetch: post, AbortController, AbortSignal, setTimeout });
  plugin.apply(client);
  assert.equal(clientCleanups.length, 0);
  window.dshDesktop = {};
  location.href = 'dsh-app://app/';
  plugin.apply(client);
  t.after(() => clientCleanups.forEach(fn => fn()));
  await until(() => navigation.ready());
  const invalid = await post('dsh-app://app' + route.path, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'ack', sessionId: randomUUID(), nonce: randomUUID(), opened: true }) });
  assert.equal(invalid.status, 400);
  assert.deepEqual(events, []);
  const sessionId = randomUUID();
  assert.equal(await navigation.open(sessionId), true);
  assert.deepEqual(events, ['refresh', 'retain', 'ready', sessionId, 'release']);
  const ack = wire.find(item => item.sessionId === sessionId);
  assert.deepEqual(Object.keys(ack).sort(), ['action', 'nonce', 'opened', 'sessionId']);
  assert.equal(ack.opened, true);
  await until(() => navigation.ready());
  selected = undefined;
  openState = 'error';
  assert.equal(await navigation.open(sessionId), false, 'resolved readiness can carry a failed history load');
  assert.equal(selected, undefined);
  await until(() => navigation.ready());
  openState = 'open';
  client.uiWorkspace.openSession = () => {};
  assert.equal(await navigation.open(sessionId), false, 'a temporary retain must never acknowledge a no-op navigation');
  await until(() => navigation.ready());
  client.uiWorkspace.openSession = () => { throw new Error('selection failed'); };
  assert.equal(await navigation.open(sessionId), false);
  clientCleanups.forEach(fn => fn());
  h.dispose();
  assert.equal(navigation.ready(), false);
  assert.equal(h.route, null);
});
