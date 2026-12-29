import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { createImportPicker } from '../lib/receiver-picker.mjs';
import { localImportTarget } from '../lib/receiver-import.mjs';
import { createHostHub } from '../lib/host-hub.mjs';
import { createHostProvider, readHubDescriptor } from '../lib/host-provider-sdk.mjs';
import { RECEIVER_DESCRIPTOR, RECEIVER_PATH, connectedImportTargets } from '../lib/host-import-bridge.mjs';
import { validateHello, validateSessionImport, validateImportedSession, DESCRIPTOR_FILE, IMPORT_CAPABILITY, PROTOCOL, UUID } from '../lib/host-protocol.mjs';
import { DEEPSEEK_CAPABILITIES } from '../lib/deepseek-provider.mjs';
import { e2ee } from '../lib/e2ee.mjs';

const local = { skip: process.platform === 'win32' };
const ticket = '9'.repeat(64), key = e2ee.newKey();
const url = (origin = 'https://example.invalid') => 'codex-co2://import?' + new URLSearchParams({ origin, ticket, key });
const messages = [{ role: 'user', text: 'private synthetic question' }, { role: 'assistant', text: '测试回答' }];
const snapshot = { version: 2, title: 'Synthetic', truncated: true, messages: messages.map(m => ({ ...m, attachments: [] })) };
const input = () => ({ importId: randomUUID(), title: 'Synthetic', truncated: false, messages });
const target = { id: 'sample', name: 'Local Agent', level: 'full' };
const refresh = { action: 'refresh' }, submit = { action: 'import', target: target.id }, reveal = { action: 'reveal' };

async function temporary(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'co2-import-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.chmod(directory, 0o700);
  return directory;
}

test('the optional extension preserves strict required capabilities and rejects paths and extra actions', () => {
  const { [IMPORT_CAPABILITY]: _, ...legacy } = DEEPSEEK_CAPABILITIES;
  const hello = { type: 'hello', generation: 'g', protocol: PROTOCOL, instance: { id: 'i' }, provider: { id: 'sample', name: 'Sample', version: '1' }, capabilities: legacy };
  assert.equal(validateHello(hello, 'g').capabilities[IMPORT_CAPABILITY], 'none');
  assert.throws(() => validateHello({ ...hello, capabilities: { ...legacy, 'sessions.import': true } }, 'g'), { code: 'missing_capability' });
  for (const extra of [{ cwd: '/danger' }, { action: 'deliver' }, { model: 'test' }, { importId: '../bad' },
    { truncated: 'no' }, { messages: [] }, { messages: [{ role: 'system', text: 'danger' }] },
    { messages: [{ role: 'user', text: 'test', attachment: '/tmp/file' }] }]) {
    assert.throws(() => validateSessionImport({ ...input(), ...extra }), { code: 'invalid_import' });
  }
  for (const extra of [{ sessionId: 'file:///bad' }, { uri: 'file:///bad' }, { importId: 0 }]) {
    assert.throws(() => validateImportedSession({ importId: randomUUID(), sessionId: 'id', ...extra }), { code: 'invalid_import_result' });
  }
  assert.throws(() => createImportPicker({ link: url() + '&target=codex', runtimeDir: os.tmpdir() }));
});

test('failed hub startup removes its receiver descriptor and shutdown preserves a successor', local, async t => {
  const runtimeDir = await temporary(t);
  // Block the second publication after the private receiver file was created.
  await fs.mkdir(path.join(runtimeDir, DESCRIPTOR_FILE));
  const first = createHostHub({ runtimeDir });
  await assert.rejects(first.ready);
  assert.deepEqual(await fs.readdir(runtimeDir), [path.basename(first.descriptorPath)]);
  await fs.rmdir(first.descriptorPath);
  const older = createHostHub({ runtimeDir });
  t.after(() => older.close());
  await older.ready;
  const newer = createHostHub({ runtimeDir });
  t.after(() => newer.close());
  await newer.ready;
  await older.close();
  assert.equal((await readHubDescriptor(runtimeDir)).generation, newer.generation);
  assert.deepEqual(await connectedImportTargets(runtimeDir), []);
  await newer.close();
  assert.deepEqual(await fs.readdir(runtimeDir), []);
});

test('local chooser rechecks availability before any claim, saves only once and retries only reveal', local, async t => {
  const runtimeDir = await temporary(t);
  let ready = true, attempts = 0, imports = 0, opens = 0;
  const handlers = {
    importStatus: () => ready,
    importSession({ importId, title, messages: copy }) {
      imports++;
      assert.deepEqual(copy, messages);
      assert.match(title, /可见片段/);
      return { importId, sessionId: 'saved-1' };
    },
    revealImported(pair) {
      assert.deepEqual(Object.keys(pair).sort(), ['importId', 'sessionId']);
      assert.equal(pair.sessionId, 'saved-1');
      return ++opens > 1;
    },
  };
  const receiver = localImportTarget(target, handlers);
  const picker = createImportPicker({ runtimeDir, link: url(), targets: async () => [receiver,
    localImportTarget({ ...target, id: 'disabled', level: 'none' }, handlers)],
    claim: async raw => { attempts++; assert.equal(raw, url()); return { snapshot }; } });
  const choose = await picker(refresh);
  assert.deepEqual(choose, { phase: 'choose', origin: 'https://example.invalid', targets: [{ id: target.id, name: target.name }], changed: false });
  assert.deepEqual(await fs.readdir(runtimeDir), []);
  assert.equal((await picker({ ...submit, cwd: '/x' })).error, 'invalid');
  assert.equal((await picker({ ...submit, target: 'disabled' })).changed, true);
  ready = false;
  assert.deepEqual((await picker(submit)).targets, []);
  assert.equal(attempts, 0);
  ready = true;
  await picker(refresh);
  const saving = picker(submit);
  assert.equal((await picker(submit)).error, 'busy');
  const saved = await saving;
  assert.equal(saved.phase, 'saved');
  assert.ok(UUID.test(saved.importId));
  assert.equal(saved.workspace, path.join(runtimeDir, 'imported-projects', saved.importId));
  assert.equal((await picker({ ...reveal, sessionId: 'another' })).error, 'consumed');
  assert.equal((await picker(reveal)).opened, false);
  assert.equal((await picker(reveal)).opened, true);
  assert.equal((await picker(submit)).error, 'consumed');
  assert.deepEqual([attempts, imports, opens], [1, 1, 2]);
  assert.doesNotMatch(JSON.stringify(saved), /private synthetic question|测试回答/);
});

test('an installed Harness has a separate launch action until its owner window is ready, then still needs confirmation', local, async t => {
  const runtimeDir = await temporary(t);
  const wait = { action: 'waitForHarness' }, id = 'deepseek-harness';
  let refreshes = 0, probes = 0, claims = 0, saves = 0;
  const harness = localImportTarget({ ...target, id, name: 'DeepSeek Harness' }, {
    importStatus: () => refreshes >= 3,
    importSession({ importId }) { saves++; return { importId, sessionId: randomUUID() }; },
    revealImported: () => true,
  });
  const other = localImportTarget(target, { importStatus: () => { probes++; return true; },
    importSession() { assert.fail('another receiver was selected'); }, revealImported: () => false });
  const picker = createImportPicker({ runtimeDir, link: url(), findHarness: async () => ({ file: '/local/path' }),
    targets: async () => ++refreshes === 1 ? [other] : [other, harness],
    claim: async () => { claims++; return { snapshot }; } });
  assert.equal((await picker(wait)).error, 'invalid');
  const initial = await picker(refresh);
  assert.deepEqual(initial.targets, [{ id: target.id, name: target.name }]);
  assert.equal(initial.canOpenHarness, true);
  assert.ok(!JSON.stringify(initial).includes('/local/path'));
  assert.equal((await picker({ ...wait, url: 'dsh://open' })).error, 'invalid');
  const refreshing = picker(wait);
  assert.equal((await picker({ action: 'import', target: id })).error, 'busy');
  const connected = await refreshing;
  assert.equal(connected.canOpenHarness, undefined);
  assert.deepEqual(connected.targets, [...initial.targets, { id, name: 'DeepSeek Harness' }]);
  assert.deepEqual([claims, saves, probes], [0, 0, 2]);
  assert.deepEqual(await fs.readdir(runtimeDir), []);
  assert.equal((await picker(wait)).error, 'invalid');
  assert.equal((await picker({ action: 'import', target: id })).phase, 'saved');
  assert.equal((await picker(wait)).error, 'consumed');
  assert.deepEqual([claims, saves], [1, 1]);
});

test('legacy links, missing installations, timeouts and duplicate Harness plugins cannot grant or consume an import', local, async t => {
  const runtimeDir = await temporary(t), wait = { action: 'waitForHarness' };
  const legacy = 'codex-co2://import?' + new URLSearchParams({ origin: 'https://example.invalid', ticket });
  let scans = 0, claims = 0;
  const id = 'deepseek-harness';
  const peer = { id, name: id, request: async () => ({ available: true }) };
  const input = { runtimeDir, link: url(), targets: async () => [], harnessWaitMs: 0,
    findHarness: async () => { scans++; return true; }, claim: async () => { claims++; throw Error(); } };
  for (const opts of [{ link: legacy }, { findHarness: async () => null }, { findHarness: async () => { throw Error(); } }]) {
    const picker = createImportPicker({ ...input, ...opts });
    assert.equal((await picker(refresh)).canOpenHarness, undefined);
    assert.equal((await picker(wait)).error, 'invalid');
  }
  assert.equal(scans, 0);
  for (const providers of [[], [{ ...peer, request: async () => ({ available: false }) }], [peer, peer]]) {
    const picker = createImportPicker({ ...input, targets: async () => providers });
    const choice = await picker(refresh);
    assert.deepEqual(choice.targets, []);
    assert.equal(choice.canOpenHarness, true);
    assert.deepEqual(await picker(wait), choice);
    assert.equal((await picker({ action: 'import', target: id })).changed, true);
    assert.equal(claims, 0);
  }
});

test('known refusal cleans staging, uncertain submission preserves files and cannot be resubmitted', local, async t => {
  for (const outcome of ['notSubmitted', 'unknown']) {
    const runtimeDir = await temporary(t);
    const picker = createImportPicker({ runtimeDir, link: url(), claim: async () => ({ snapshot }),
      targets: async () => [localImportTarget(target, { importStatus: () => true, revealImported() { assert.fail(); },
        importSession() { throw Object.assign(new Error('sensitive ' + url()), { outcome }); } })] });
    await picker(refresh);
    assert.deepEqual(await picker(submit), { phase: 'error', error: outcome });
    assert.equal((await picker(submit)).error, 'consumed');
    assert.equal((await fs.readdir(path.join(runtimeDir, 'imported-projects'))).length, outcome === 'unknown' ? 1 : 0);
  }
});

async function setup(t, handlers) {
  const runtimeDir = await temporary(t);
  const hub = createHostHub({ runtimeDir });
  await hub.ready;
  const provider = createHostProvider({ provider: { id: 'sample', name: 'Sample plugin', version: '1' }, instance: { id: 'one' },
    capabilities: DEEPSEEK_CAPABILITIES, handlers, runtimeDirs: [runtimeDir], retryMs: 20 }).start();
  t.after(async () => { provider.stop(); await hub.close(); });
  for (let i = 0; i < 300 && !hub.providers().length; i++) await delay(10);
  assert.equal(hub.providers().length, 1);
  return { hub, runtimeDir, provider };
}

test('receiver credential, generation, sealed requests, Origin check and fresh-session binding are independent of host RPC', local, async t => {
  let calls = 0;
  const { hub, runtimeDir } = await setup(t, {
    importStatus: () => true,
    importSession({ importId }, local) { calls++; assert.equal(local.runtimeDir, runtimeDir); return { importId, sessionId: 'new-id' }; },
    revealImported() { return true; },
  });
  const file = path.join(runtimeDir, RECEIVER_DESCRIPTOR);
  const d = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.notEqual(d.token, hub.token);
  const host = await readHubDescriptor(runtimeDir);
  assert.deepEqual(host.extensions, ['sessions.import', 'sessions.project', 'sessions.fork', 'read.source', 'read.visual', 'read.notices']);
  assert.equal(d.extensions, undefined);
  assert.equal(host.key, undefined);
  const post = async headers => {
    const res = await fetch('http://127.0.0.1:' + hub.port + RECEIVER_PATH, { method: 'POST', body: '{"method":"targets"}',
      headers: { 'Content-Type': 'application/octet-stream', Authorization: 'Bearer ' + d.token, 'X-Co2-Generation': d.generation, ...headers } });
    await res.text();
    return res.status;
  };
  assert.equal(await post({ Origin: 'https://example.invalid' }), 403);
  assert.equal(await post({ Authorization: 'Bearer ' + hub.token }), 403);
  assert.equal(await post({ 'X-Co2-Generation': randomUUID() }), 403);
  assert.equal(await post({}), 400);
  const [plugin] = await connectedImportTargets(runtimeDir);
  assert.equal(plugin.id, 'sample');
  assert.equal((await plugin.request('sessions/importStatus')).available, true);
  const data = input();
  await assert.rejects(plugin.request('sessions/forkStatus', { sessionId: 'existing' }));
  await assert.rejects(plugin.request('sessions/fork', { sessionId: 'existing', operationId: randomUUID() }));
  await assert.rejects(plugin.request('sessions/forkResult', { sessionId: 'existing', operationId: randomUUID() }));
  await assert.rejects(plugin.request('session/deliver', data));
  await assert.rejects(plugin.request('sessions/import', { ...data, cwd: '/bad' }));
  await assert.rejects(plugin.request('sessions/revealImported', { importId: data.importId, sessionId: 'new-id' }));
  assert.equal(calls, 0);
  const pair = await plugin.request('sessions/import', data);
  assert.deepEqual(pair, { importId: data.importId, sessionId: 'new-id' });
  await assert.rejects(plugin.request('sessions/import', data));
  await assert.rejects(plugin.request('sessions/revealImported', { ...pair, sessionId: 'old' }));
  assert.deepEqual(await plugin.request('sessions/revealImported', pair), { opened: true });
  assert.equal(calls, 1);
  await fs.chmod(file, 0o644);
  await assert.rejects(connectedImportTargets(runtimeDir));
  await assert.rejects(plugin.request('sessions/import', input()), { outcome: 'notSubmitted' });
  await fs.chmod(file, 0o600);
  await hub.close();
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
});

test('a reconnected plugin with the same name cannot reuse the selection or reveal an old receipt', local, async t => {
  let claims = 0, saves = 0, opens = 0;
  const handlers = {
    importStatus: () => true,
    importSession({ importId }) { saves++; return { importId, sessionId: randomUUID() }; },
    revealImported() { opens++; return true; },
  };
  const { runtimeDir, hub, provider } = await setup(t, handlers);
  const picker = createImportPicker({ link: url(), runtimeDir, targets: connectedImportTargets,
    claim: async () => { claims++; return { snapshot }; } });
  const expected = (await picker(refresh)).targets;
  const [first] = await connectedImportTargets(runtimeDir);
  const original = await first.request('sessions/import', input());
  const disconnected = once(hub, 'provider-disconnected', { signal: AbortSignal.timeout(3000) });
  provider.stop();
  await disconnected;
  const connected = once(hub, 'provider-connected', { signal: AbortSignal.timeout(3000) });
  const next = createHostProvider({ provider: { id: 'sample', name: 'Sample plugin', version: '1' },
    instance: { id: 'one' }, capabilities: DEEPSEEK_CAPABILITIES, handlers, runtimeDirs: [runtimeDir] }).start();
  t.after(() => next.stop());
  await connected;
  const [second] = await connectedImportTargets(runtimeDir);
  await assert.rejects(second.request('sessions/revealImported', original));
  const choices = await picker(submit);
  assert.equal(choices.changed, true);
  assert.deepEqual(choices.targets, expected);
  assert.deepEqual([claims, saves, opens], [0, 1, 0]);
  assert.equal((await picker(submit)).phase, 'saved');
  assert.equal((await picker(reveal)).opened, true);
  assert.deepEqual([claims, saves, opens], [1, 2, 1]);
});

test('picker process, encrypted one-time transfer and connected plugin round trip without leaking history or calling deliver', local, async t => {
  let received, opens = 0, claims = 0;
  const { runtimeDir } = await setup(t, {
    importStatus: () => true,
    importSession(data) { received = data; return { importId: data.importId, sessionId: randomUUID() }; },
    revealImported: () => ++opens > 1,
    deliver() { assert.fail('must not deliver a prompt'); },
  });
  const host = http.createServer((req, res) => {
    claims++;
    assert.equal(req.url, '/guest-import/claim');
    assert.equal(req.headers.authorization, 'Co2Import ' + ticket);
    assert.equal(req.headers['x-co2-import-version'], '3');
    assert.equal(JSON.stringify(req.headers).includes(key), false);
    assert.equal(JSON.stringify(req.headers).includes('sample'), false);
    const sealed = e2ee.importSeal(key, ['manifest'], e2ee.encodeJSON(snapshot));
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ version: 3, sealed: Buffer.from(sealed).toString('base64url') }));
  });
  await new Promise(resolve => host.listen(0, '127.0.0.1', resolve));
  t.after(() => { host.close(); });
  const home = await temporary(t);
  const child = spawn(process.execPath, [path.resolve('bin/receiver-import.mjs'), 'picker', runtimeDir], {
    env: { HOME: home, USERPROFILE: home, CO2_RECEIVER_DESKTOP_APP: path.join(home, 'absent') }, stdio: 'pipe' });
  t.after(() => { if (child.exitCode == null) child.kill(); });
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const send = async frame => {
    child.stdin.write(JSON.stringify(frame) + '\n');
    const { value, done } = await output.next();
    assert.equal(done, false);
    for (const secret of [ticket, key, messages[0].text, messages[1].text]) assert.equal(value.includes(secret), false);
    return JSON.parse(value);
  };
  const origin = 'http://127.0.0.1:' + host.address().port;
  const list = await send({ link: url(origin) });
  assert.deepEqual(list.targets, [{ id: 'sample', name: 'Sample plugin (sample)' }]);
  assert.deepEqual(await send(refresh), list);
  assert.equal(claims, 0);
  const saved = await send(submit);
  assert.equal(saved.phase, 'saved');
  assert.deepEqual(Object.keys(received).sort(), ['importId', 'messages', 'title', 'truncated']);
  assert.deepEqual(received.messages, messages);
  assert.equal((await send(reveal)).opened, false);
  assert.equal((await send(reveal)).opened, true);
  assert.equal((await send(submit)).error, 'consumed');
  const done = once(child, 'close');
  child.stdin.end();
  assert.equal((await done)[0], 0);
  assert.equal(stderr, '');
  assert.equal(claims, 1);
});

test('a new SDK omits import for an older hub and refuses even a direct import RPC on that connection', local, async t => {
  const runtimeDir = await temporary(t);
  let calls = 0;
  const { promise, resolve, reject } = Promise.withResolvers();
  const server = http.createServer((req, res) => {
    const lines = createInterface({ input: req });
    const frames = [];
    lines.on('line', line => {
      frames.push(JSON.parse(line));
      if (frames.length === 1) {
        res.write(JSON.stringify({ type: 'welcome', protocol: PROTOCOL, connectionId: randomUUID() }) + '\n');
        res.write(JSON.stringify({ jsonrpc: '2.0', id: 'legacy', method: 'sessions/import', params: input() }) + '\n');
      } else if (frames.at(-1).id === 'legacy') resolve(frames);
    });
    lines.on('error', reject);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  await fs.writeFile(path.join(runtimeDir, 'host-hub.json'), JSON.stringify({
    protocol: PROTOCOL, generation: randomUUID(), port: server.address().port, token: 'f'.repeat(64),
  }), { mode: 0o600 });
  const provider = createHostProvider({ provider: { id: 'sample', name: 'Sample', version: '1' }, instance: { id: 'one' },
    capabilities: DEEPSEEK_CAPABILITIES, handlers: { importStatus() { calls++; return true; }, importSession() { calls++; }, revealImported() {} },
    runtimeDirs: [runtimeDir] }).start();
  const timer = setTimeout(() => reject(new Error('legacy handshake timeout')), 3500);
  t.after(() => { clearTimeout(timer); provider.stop(); server.closeAllConnections(); server.close(); });
  const frames = await promise;
  assert.equal(frames[0].capabilities[IMPORT_CAPABILITY], undefined);
  assert.equal(frames[0].capabilities['sessions.list'], 'full');
  assert.equal(frames.at(-1).error.data.code, 'import_unavailable');
  assert.equal(calls, 0);
});
