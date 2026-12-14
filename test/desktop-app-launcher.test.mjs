import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDesktopAppLauncher, ensureCodexAgentPlugin } from '../lib/desktop-app-launcher.mjs';
import { pluginFailure } from '../lib/plugin-diagnostics.mjs';

const resourceRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

async function agentFixture(t) {
  const runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'co2-agent-install-'));
  t.after(() => fs.rm(runtimeDir, { recursive: true, force: true }));
  const marketplace = path.join(runtimeDir, 'desktop-app-plugin');
  const executables = { cliPath: '/synthetic/official/codex', nodePath: '/synthetic/official/node' };
  const state = { adds: [], removes: [], registered: false, enabled: true, others: [] };
  const execute = async (file, args, { signal, timeout }) => {
    assert.equal(file, executables.cliPath);
    assert.equal(args[0], 'plugin');
    assert.ok(timeout > 0);
    signal?.throwIfAborted();
    const catalog = JSON.parse(await fs.readFile(path.join(marketplace, '.agents/plugins/marketplace.json')));
    const { name, source } = catalog.plugins.find(entry => entry.name === 'co2-agent');
    const pluginId = name + '@' + catalog.name;
    const root = path.join(marketplace, source.path);
    const { version } = JSON.parse(await fs.readFile(path.join(root, '.codex-plugin/plugin.json')));
    const marketplaceSource = { sourceType: 'local', source: marketplace };
    const result = body => ({ stdout: JSON.stringify(body) });
    if (args[1] === 'marketplace' && args[2] === 'list') {
      const entry = { name: catalog.name, root: marketplace, marketplaceSource, ...state.market };
      if (state.rootOnly) delete entry.marketplaceSource;
      return result({ marketplaces: state.registered ? [entry] : [] });
    }
    if (args[1] === 'marketplace' && args[2] === 'add') {
      assert.equal(args[3], marketplace);
      state.registered = true;
      return result({ marketplaceName: catalog.name, installedRoot: marketplace });
    }
    if (args[1] === 'list') {
      assert.equal(args[2], '--marketplace', 'unscoped lists fetch unrelated remote marketplaces');
      if (args[3] !== catalog.name) {
        assert.deepEqual(args.slice(2), ['--marketplace', args[3], '--json']);
        return result({ installed: state.others.filter(row => row.marketplaceName === args[3]) });
      }
      assert.deepEqual(args.slice(2), ['--marketplace', catalog.name, '--available', '--json']);
      const row = { name, pluginId, marketplaceName: catalog.name, source: { source: 'local', path: root },
        marketplaceSource, version: state.version ?? version, installed: Boolean(state.version), enabled: Boolean(state.version) && state.enabled,
        ...state.row };
      const installed = state.version ? [row] : [];
      const available = state.version ? [] : [row];
      available.push({ name: 'co2-desktop-bridge', pluginId: 'co2-desktop-bridge@' + catalog.name,
        marketplaceName: catalog.name, source: { source: 'local', path: path.join(marketplace, catalog.plugins[0].source.path) },
        marketplaceSource, ...state.bridge });
      return result({ installed, available });
    }
    if (args[1] === 'remove') {
      assert.deepEqual(args, ['plugin', 'remove', args[2], '--json']);
      state.removes.push(args[2]);
      if (!state.keepOnRemove) state.others = state.others.filter(row => row.pluginId !== args[2]);
      return result({ pluginId: args[2] });
    }
    assert.deepEqual(args, ['plugin', 'add', pluginId, '--json']);
    state.adds.push(pluginId);
    if (state.error) throw state.error;
    if (!state.skipInstall) state.version = version;
    return result({ pluginId, name, marketplaceName: catalog.name, version, ...state.receipt });
  };
  // Release-build behavior unless a test opts into a local build.
  return { state, options: { runtimeDir, resourceRoot, executables, execute, codexHome: path.join(runtimeDir, 'home'), localBuild: false,
    openUrl: () => assert.fail('Agent setup must not open any URLs') } };
}

test('manager installs the qualified guest plugin once, verifies it and updates only its outdated revision', async t => {
  const { state, options } = await agentFixture(t);
  const first = ensureCodexAgentPlugin(options), second = ensureCodexAgentPlugin(options);
  assert.equal(first, second);
  assert.deepEqual(await first, { status: 'ready' });
  assert.match(state.adds[0], /^co2-agent@codex-co2-local-[a-f0-9]{12}$/);
  const expected = state.version;
  assert.deepEqual(await ensureCodexAgentPlugin(options), { status: 'ready' });
  assert.equal(state.adds.length, 1);
  state.version = 'older';
  assert.deepEqual(await ensureCodexAgentPlugin(options), { status: 'ready' });
  assert.equal(state.adds.length, 2);
  assert.equal(state.version, expected);
});

test('manager respects disabled, external and ambiguous installations and verifies the offered marketplace and source', async t => {
  const { state, options } = await agentFixture(t);
  const status = async () => (await ensureCodexAgentPlugin(options)).status;
  state.version = 'older'; state.enabled = false;
  assert.equal(await status(), 'disabled');
  state.version = null; state.enabled = true;
  await fs.mkdir(path.join(options.codexHome, 'plugins', 'cache', 'another-market', 'co2-agent'), { recursive: true });
  state.others = [{ name: 'co2-agent', marketplaceName: 'another-market', pluginId: 'co2-agent@another-market', installed: true, enabled: true }];
  assert.equal(await status(), 'external');
  state.version = 'older';
  assert.equal(await status(), 'conflict');
  state.others = [];
  state.row = { marketplaceSource: { sourceType: 'remote', source: 'other' } };
  assert.equal(await status(), 'conflict');
  state.version = null; state.row = { source: { source: 'local', path: '/another/plugin' } };
  assert.equal(await status(), 'conflict');
  state.row = {}; state.market = { root: '/another/marketplace' };
  assert.equal(await status(), 'conflict');
  const bridge = await createDesktopAppLauncher({ ...options, execute: async (file, args, opts) =>
    args[1] === 'list' ? { stdout: '{"installed":[]}' } : options.execute(file, args, opts) });
  await assert.rejects(bridge.ensureInstalled(), /市场的本地来源/);
  assert.deepEqual(state.adds, []);
});

test('offline catalog checks preserve an existing same-name remote plugin and ignore an uninstalled cache', async t => {
  const { state, options } = await agentFixture(t);
  const cache = path.join(options.codexHome, 'plugins', 'cache');
  await fs.mkdir(path.join(cache, 'unrelated', 'another-plugin'), { recursive: true });
  await fs.mkdir(path.join(cache, 'remote-fixture', 'co2-agent'), { recursive: true });
  const row = { name: 'co2-agent', marketplaceName: 'remote-fixture', pluginId: 'co2-agent@remote-fixture', installed: true, enabled: true };
  state.others = [row];
  assert.deepEqual(await ensureCodexAgentPlugin(options), { status: 'external' });
  row.enabled = false;
  assert.deepEqual(await ensureCodexAgentPlugin(options), { status: 'disabled' });
  assert.equal(state.adds.length, 0);
  state.others = [];
  assert.deepEqual(await ensureCodexAgentPlugin(options), { status: 'ready' });
  assert.equal(state.adds.length, 1);
});

test('a local build uninstalls an enabled Co² Agent from another marketplace and installs its own', async t => {
  const { state, options } = await agentFixture(t);
  options.localBuild = true;
  await fs.mkdir(path.join(options.codexHome, 'plugins', 'cache', 'codex-co2-checkout', 'co2-agent'), { recursive: true });
  const row = { name: 'co2-agent', marketplaceName: 'codex-co2-checkout', pluginId: 'co2-agent@codex-co2-checkout', installed: true, enabled: false };
  state.others = [row];
  assert.deepEqual(await ensureCodexAgentPlugin(options), { status: 'disabled' });
  assert.deepEqual(state.removes, []);
  row.enabled = true;
  state.keepOnRemove = true;
  await assert.rejects(ensureCodexAgentPlugin(options), error => /卸载其他来源/.test(error.safeMessage));
  assert.deepEqual(state.adds, []);
  state.keepOnRemove = false;
  state.removes.length = 0;
  assert.deepEqual(await ensureCodexAgentPlugin(options), { status: 'ready' });
  assert.deepEqual(state.removes, ['co2-agent@codex-co2-checkout']);
  assert.equal(state.adds.length, 1);
  assert.match(state.version, /^\d+\.\d+\.\d+-co2\.[0-9a-f]{16}$/);
});

test('a root-only Windows marketplace summary needs a scoped bridge record with both verified local sources', async t => {
  const { state, options } = await agentFixture(t);
  state.registered = true; state.rootOnly = true;
  assert.deepEqual(await ensureCodexAgentPlugin(options), { status: 'ready' });
  assert.deepEqual(await ensureCodexAgentPlugin(options), { status: 'ready' });
  state.bridge = { marketplaceSource: { sourceType: 'git', source: 'another-origin' } };
  assert.deepEqual(await ensureCodexAgentPlugin(options), { status: 'conflict' });
  state.bridge = { source: { source: 'local', path: '/other/bridge' } };
  assert.deepEqual(await ensureCodexAgentPlugin(options), { status: 'conflict' });
  assert.equal(state.adds.length, 1);
});

test('manager requires the scoped receipt and installed record and can retry a failed or cancelled check', async t => {
  const { state, options } = await agentFixture(t);
  await assert.rejects(ensureCodexAgentPlugin({ ...options, signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.deepEqual(state.adds, []);
  state.error = new Error('CLI timed out');
  await assert.rejects(ensureCodexAgentPlugin(options), /官方 Codex CLI/);
  state.error = null; state.skipInstall = true; state.receipt = { marketplaceName: 'other-market' };
  await assert.rejects(ensureCodexAgentPlugin(options), /未确认/);
  state.receipt = undefined;
  await assert.rejects(ensureCodexAgentPlugin(options), /无法核实/);
  state.skipInstall = false;
  assert.deepEqual(await ensureCodexAgentPlugin(options), { status: 'ready' });
});
test('plugin diagnostics distinguish the current, other and mixed marketplace errors without exporting names', async t => {
  const { options } = await agentFixture(t);
  let stderr;
  const launcher = await createDesktopAppLauncher({ ...options, execute: async () => {
    throw Object.assign(new Error('PRIVATE'), { code: 1, stderr });
  } });
  const current = launcher.pluginId.split('@')[1];
  const missing = name => '- `' + name + '` at /PRIVATE/file: marketplace root does not contain a supported manifest';
  for (const [rows, scope, missingCount] of [
    [[missing(current)], 'current-co2', 1],
    [[missing('PRIVATE')], 'other', 1],
    [[missing(current), '- `PRIVATE` at /PRIVATE: invalid JSON'], 'mixed', 1],
    [['- `PRIVATE` at /PRIVATE: invalid JSON'], 'other', 0],
  ]) {
    stderr = 'Error: failed to load configured marketplace snapshot(s):\r\n' + rows.join('\r\n');
    await assert.rejects(launcher.checkInstallation(), error => {
      const event = pluginFailure(error, 'co2-desktop-bridge', error.code, 'checking');
      assert.equal(event.operation, 'plugin-list');
      assert.equal(event.reason, missingCount ? 'manifest-missing' : 'marketplace-load-failed');
      assert.equal(event.issueCount, rows.length);
      assert.equal(event.missingManifests, missingCount);
      assert.equal(event.marketplaceScope, scope);
      assert.doesNotMatch(JSON.stringify([event, error]), /PRIVATE|codex-co2-local-/);
      return true;
    });
  }
});

test('bridge diagnostics separate list, registration and native navigation failures', async t => {
  const { options } = await agentFixture(t);
  for (const [operation, cause, reason] of [
    ['marketplace-list', { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true }, 'output-limit'],
    ['marketplace-list', { killed: true }, 'timeout'],
    ['marketplace-list', { code: 2, stderr: 'unexpected argument PRIVATE' }, 'unsupported-command'],
    ['marketplace-add', { code: 1, stderr: 'permission denied PRIVATE' }, 'permission-denied'],
    ['marketplace-add', null, 'invalid-response'],
    ['open-plugin-detail', { code: 'ENOENT' }, 'system-error'],
  ]) {
    const reject = () => { throw Object.assign(new Error('PRIVATE'), cause); };
    const launcher = await createDesktopAppLauncher({ ...options, openUrl: reject, execute: async (_, args) => {
      if (args[1] === 'list') return { stdout: '{"installed":[]}' };
      if (operation === 'marketplace-' + args[2]) return cause ? reject() : { stdout: 'PRIVATE' };
      if (args[2] === 'list') return { stdout: '{"marketplaces":[]}' };
      return { stdout: JSON.stringify({ marketplaceName: launcher.pluginId.split('@')[1], installedRoot: args[3] }) };
    } });
    await assert.rejects(launcher.ensureInstalled(), error => {
      const event = pluginFailure(error, 'co2-desktop-bridge', error.code, 'installation');
      assert.equal(event.operation, operation);
      assert.equal(event.reason, reason);
      assert.doesNotMatch(JSON.stringify([event, error]), /PRIVATE|codex-co2-local-/);
      return true;
    });
  }
});

test('queue wake requests background delivery while opening the bridge and explicit thread stay interactive', async () => {
  const calls = [];
  const launcher = await createDesktopAppLauncher({ runtimeDir: '/synthetic/runtime', resourceRoot,
    executables: { cliPath: '/synthetic/official/codex', nodePath: '/synthetic/official/node' },
    execute: async (file, args) => { calls.push({ file, args }); } });
  const threadId = '00000000-0000-4000-8000-000000000001';
  await launcher.wakeThread(threadId);
  await launcher.openBridge();
  await launcher.openThread(threadId);
  await assert.rejects(launcher.openThread(`${threadId}?redirect=other`), /Invalid thread ID/);
  await assert.rejects(launcher.openThread([threadId]), /Invalid thread ID/);
  assert.deepEqual(calls[0], { file: '/usr/bin/open', args: ['-g', `codex://threads/wake/${threadId}`] });
  assert.equal(calls[1].file, '/usr/bin/open');
  assert.equal(calls[1].args.length, 1);
  assert.ok(calls[1].args[0].startsWith(launcher.link + '?path='));
  assert.deepEqual(calls[2], { file: '/usr/bin/open', args: [`codex://threads/${threadId}`] });
  assert.equal(calls.length, 3);
});

test('bridge installation checks only query the scoped CLI and never publish, register, install or navigate', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'co2-bridge-inspect-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const runtimeDir = path.join(root, 'not-created'), marketplace = path.join(runtimeDir, 'desktop-app-plugin');
  let row;
  const launcher = await createDesktopAppLauncher({ runtimeDir, resourceRoot,
    executables: { cliPath: '/synthetic/codex', nodePath: '/synthetic/node' },
    openUrl: () => assert.fail('a check cannot navigate'), execute: async (_file, args) => {
      assert.deepEqual(args, ['plugin', 'list', '--marketplace', launcher.pluginId.split('@')[1], '--json']);
      return { stdout: JSON.stringify({ installed: row ? [row] : [] }) };
    } });
  assert.equal(await launcher.checkInstallation(), 'install-required');
  row = { pluginId: launcher.pluginId, installed: true, enabled: true, version: 'older',
    source: { source: 'local', path: path.join(marketplace, 'plugins/co2-desktop-bridge') },
    marketplaceSource: { sourceType: 'local', source: marketplace } };
  assert.equal(await launcher.checkInstallation(), 'update-required');
  row.version = launcher.version;
  assert.equal(await launcher.checkInstallation(), 'ready');
  row.enabled = false;
  assert.equal(await launcher.checkInstallation(), 'disabled');
  row.enabled = true; row.source.path = '/synthetic/wrong-source';
  await assert.rejects(launcher.checkInstallation(), /本地来源/);
  await assert.rejects(fs.stat(runtimeDir), { code: 'ENOENT' });
});

test('bootstrap installs only bundled local source and uses official URLs without starting a model', async t => {
  const runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'co2-launcher-'));
  t.after(() => fs.rm(runtimeDir, { recursive: true, force: true }));
  const calls = [], urls = [];
  let installed, registered = false;
  const execute = async (file, args) => {
    calls.push({ file, args });
    if (args[1] === 'list') return { stdout: JSON.stringify({ installed: installed ? [installed] : [] }) };
    if (args[1] === 'add') {
      assert.deepEqual(args, ['plugin', 'add', launcher.pluginId, '--json']);
      installed.version = launcher.version;
      return { stdout: JSON.stringify({ pluginId: launcher.pluginId, name: 'co2-desktop-bridge',
        marketplaceName: launcher.pluginId.split('@')[1], version: launcher.version }) };
    }
    assert.equal(args[1], 'marketplace');
    if (args[2] === 'list') return { stdout: JSON.stringify({ marketplaces: registered ? [{
      name: launcher.pluginId.split('@')[1], root: marketplace, marketplaceSource: { sourceType: 'local', source: marketplace },
    }] : [] }) };
    registered = true;
    return { stdout: JSON.stringify({ marketplaceName: launcher.pluginId.split('@')[1], installedRoot: args[3] }) };
  };
  const marketplace = path.join(runtimeDir, 'desktop-app-plugin');
  const plugin = path.join(marketplace, 'plugins/co2-desktop-bridge');
  const openUrl = async url => {
    urls.push(url);
    if (new URL(url).searchParams.get('marketplacePath') !== path.join(marketplace, '.agents/plugins/marketplace.json')) return;
    if (installed) return; // An already-installed plugin detail page cannot upgrade its cache.
    installed = { pluginId: launcher.pluginId, version: launcher.version, installed: true, enabled: true,
      source: { source: 'local', path: plugin }, marketplaceSource: { sourceType: 'local', source: marketplace } };
  };
  const launcher = await createDesktopAppLauncher({ runtimeDir, resourceRoot,
    executables: { cliPath: '/synthetic/official/codex', nodePath: '/synthetic/official/node' }, execute, openUrl });
  await Promise.all([launcher.launch(), launcher.launch()]);
  assert.deepEqual(calls.map(c => c.args[1]), ['list', 'marketplace', 'marketplace', 'list']);
  assert.ok(calls.every(c => c.file === '/synthetic/official/codex' && c.args[0] === 'plugin'));
  assert.equal(calls.some(c => c.args.includes('exec') || c.args.includes('thread/start')), false);
  assert.equal(new URL(urls[0]).pathname, '/co2-desktop-bridge');
  assert.ok(urls.slice(1).every(value => {
    const url = new URL(value);
    return url.protocol === 'codex:' && url.hostname === 'plugins'
      && url.pathname === `/${encodeURIComponent(launcher.pluginId)}/app/start_bridge`
      && /^\/\?nonce=[a-f0-9-]{36}$/.test(url.searchParams.get('path'));
  }));
  assert.equal(new Set(urls).size, 3);
  assert.equal(new URL(launcher.link).search, '');
  const manifestPath = path.join(runtimeDir, 'desktop-app-plugin/plugins/co2-desktop-bridge/.mcp.json');
  const servers = JSON.parse(await fs.readFile(manifestPath, 'utf8')).mcpServers;
  assert.equal(Object.keys(servers).length, 1);
  assert.match(Object.keys(servers)[0], /^co2_desktop_bridge_[a-f0-9]{12}$/);
  const mcp = Object.values(servers)[0];
  assert.equal(mcp.command, '/synthetic/official/node');
  assert.deepEqual(mcp.env, { CO2_BRIDGE_RUNTIME_DIR: runtimeDir });
  assert.equal((await fs.stat(manifestPath)).mode & 0o777, 0o600);
  assert.deepEqual(await fs.readFile(path.join(runtimeDir, 'desktop-app-plugin/plugins/co2-desktop-bridge/server.mjs')),
    await fs.readFile(path.join(resourceRoot, 'plugins/co2-desktop-bridge/server.mjs')));
  const catalogFile = path.join(marketplace, '.agents/plugins/marketplace.json');
  const catalog = JSON.parse(await fs.readFile(catalogFile));
  assert.deepEqual(catalog.plugins.map(entry => entry.name), ['co2-desktop-bridge', 'co2-agent']);
  const agent = path.join(marketplace, catalog.plugins[1].source.path);
  const agentMcp = JSON.parse(await fs.readFile(path.join(agent, '.mcp.json'))).mcpServers.co2;
  assert.equal(agentMcp.command, '/synthetic/official/node');
  assert.equal(agentMcp.env.CO2_AGENT_NAME, 'Codex');
  assert.deepEqual(await fs.readFile(path.join(agent, agentMcp.args[0])),
    await fs.readFile(path.join(resourceRoot, 'plugins/codex-agent/server/co2-agent-mcp.mjs')));
  // A previous release registered only the bridge. Refreshing the same
  // marketplace must expose the new item even when the bridge is up to date.
  catalog.plugins.pop(); await fs.writeFile(catalogFile, JSON.stringify(catalog));
  await launcher.launch(); // A one-click reconnect can reuse generated files.
  assert.equal(JSON.parse(await fs.readFile(catalogFile)).plugins[1].name, 'co2-agent');
  const restarted = await createDesktopAppLauncher({ runtimeDir, resourceRoot,
    executables: { cliPath: '/synthetic/official/codex', nodePath: '/synthetic/official/node' }, execute,
    openUrl });
  await restarted.launch(); // A new Co² process can reuse the same runtime.
  assert.deepEqual(calls.map(c => c.args[1]), ['list', 'marketplace', 'marketplace', 'list', 'list', 'list']);
  assert.equal(new Set(urls).size, 5); // Each retry reaches an already-open App.
  await launcher.wakeThread('00000000-0000-4000-8000-000000000001');
  assert.equal(urls.at(-1), 'codex://threads/wake/00000000-0000-4000-8000-000000000001');
  await assert.rejects(launcher.wakeThread('../other-command'));
  installed.enabled = false;
  const urlCount = urls.length;
  await assert.rejects(restarted.launch(), /已停用/);
  assert.equal(calls.at(-1).args[1], 'list');
  assert.equal(urls.length, urlCount);
  installed.enabled = true;
  installed.version = 'old';
  await restarted.launch();
  assert.deepEqual(calls.slice(-5).map(c => c.args[1]), ['list', 'marketplace', 'list', 'add', 'list']);
  installed = undefined; // User uninstalled the plugin between manager launches.
  assert.equal(await restarted.isInstalled(), false);
  await restarted.launch();
  assert.equal(new URL(urls.at(-2)).searchParams.get('marketplacePath'), path.join(marketplace, '.agents/plugins/marketplace.json'));
  assert.equal(await restarted.isInstalled(), true);
});

test('different Co² runtimes cannot shadow each other in the native MCP catalog and manifest upgrades change cache versions', async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'co2-launcher-identities-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const executables = { cliPath: '/synthetic/official/codex', nodePath: '/synthetic/official/node' };
  const first = await createDesktopAppLauncher({ runtimeDir: path.join(base, 'first'), resourceRoot, executables });
  const second = await createDesktopAppLauncher({ runtimeDir: path.join(base, 'second'), resourceRoot, executables });
  await first.prepare(); await second.prepare();
  const manifest = async name => JSON.parse(await fs.readFile(path.join(base, name,
    'desktop-app-plugin/plugins/co2-desktop-bridge/.mcp.json'), 'utf8')).mcpServers;
  const firstServers = await manifest('first');
  const secondServers = await manifest('second');
  const merged = { ...firstServers, ...secondServers };
  assert.equal(Object.keys(merged).length, 2);
  assert.deepEqual(new Set(Object.values(merged).map(server => server.env.CO2_BRIDGE_RUNTIME_DIR)),
    new Set([path.join(base, 'first'), path.join(base, 'second')]));
  const movedRuntime = await createDesktopAppLauncher({ runtimeDir: path.join(base, 'first'), resourceRoot,
    executables: { ...executables, nodePath: '/synthetic/updated-official/node' } });
  assert.equal(movedRuntime.pluginId, first.pluginId);
  assert.notEqual(movedRuntime.version, first.version);
  await movedRuntime.prepare();
  assert.deepEqual(Object.keys(await manifest('first')), Object.keys(firstServers));
  const repeat = await createDesktopAppLauncher({ runtimeDir: path.join(base, 'first'), resourceRoot,
    executables: { ...executables, nodePath: '/synthetic/updated-official/node' } });
  assert.equal(repeat.version, movedRuntime.version);
});

test('an uncertain plugin install never opens the bridge or reports launch success', async t => {
  const runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'co2-launcher-'));
  t.after(() => fs.rm(runtimeDir, { recursive: true, force: true }));
  let opened = false;
  const launcher = await createDesktopAppLauncher({ runtimeDir, resourceRoot,
    executables: { cliPath: '/synthetic/codex', nodePath: '/synthetic/node' },
    execute: async (_file, args) => ({ stdout: args[1] === 'list' ? '{"installed":[]}' :
      args[2] === 'list' ? '{"marketplaces":[]}' : '{"pluginId":"wrong","version":"wrong"}' }),
    openUrl: async () => { opened = true; } });
  await assert.rejects(launcher.launch(), /无法注册/);
  assert.equal(opened, false);
});

test('an unconfirmed native install leaves the running Desktop alone and keeps the bridge closed', async t => {
  const runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'co2-native-install-'));
  t.after(() => fs.rm(runtimeDir, { recursive: true, force: true }));
  const urls = [], commands = [];
  const launcher = await createDesktopAppLauncher({ runtimeDir, resourceRoot, installWaitMs: 0,
    executables: { cliPath: '/synthetic/codex', nodePath: '/synthetic/node' },
    execute: async (_file, args) => {
      commands.push(args.slice(0, 2));
      return { stdout: JSON.stringify(args[1] === 'list' ? { installed: [] }
        : args[2] === 'list' ? { marketplaces: [] } : { marketplaceName: launcher.pluginId.split('@')[1], installedRoot: args[3] }) };
    }, openUrl: async url => urls.push(new URL(url)) });
  await assert.rejects(launcher.launch(), { code: 'DESKTOP_BRIDGE_INSTALL_PENDING' });
  assert.deepEqual(commands, [['plugin', 'list'], ['plugin', 'marketplace'], ['plugin', 'marketplace'], ['plugin', 'list']]);
  assert.equal(urls.length, 1);
  assert.equal(urls[0].pathname, '/co2-desktop-bridge');
  assert.equal(urls[0].searchParams.get('marketplacePath'), path.join(runtimeDir, 'desktop-app-plugin/.agents/plugins/marketplace.json'));
});

async function bridgeUpgradeFixture(t) {
  const runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'co2-bridge-upgrade-'));
  t.after(() => fs.rm(runtimeDir, { recursive: true, force: true }));
  const marketplace = path.join(runtimeDir, 'desktop-app-plugin');
  const plugin = path.join(marketplace, 'plugins/co2-desktop-bridge');
  const commands = [], urls = [], state = { version: 'older', enabled: true, row: {}, receipt: {} };
  let launcher;
  const execute = async (_file, args, options) => {
    options.signal?.throwIfAborted(); commands.push(args);
    const market = launcher.pluginId.split('@')[1];
    const result = value => ({ stdout: JSON.stringify(value) });
    if (args[1] === 'list') {
      assert.deepEqual(args, ['plugin', 'list', '--marketplace', market, '--json']);
      const row = { name: 'co2-desktop-bridge', pluginId: launcher.pluginId, marketplaceName: market,
        installed: true, enabled: state.enabled, version: state.version,
        source: { source: 'local', path: plugin }, marketplaceSource: { sourceType: 'local', source: marketplace }, ...state.row };
      return result({ installed: state.version === null ? [] : state.duplicate ? [row, row] : [row] });
    }
    if (args[1] === 'marketplace') {
      assert.deepEqual(args, ['plugin', 'marketplace', 'list', '--json']);
      state.onMarketplace?.();
      return result({ marketplaces: [{ name: market, root: marketplace,
        marketplaceSource: { sourceType: 'local', source: marketplace }, ...state.market }] });
    }
    assert.deepEqual(args, ['plugin', 'add', launcher.pluginId, '--json']);
    if (state.error) throw state.error;
    if (!state.keepOld) state.version = launcher.version;
    state.onAdd?.();
    return result({ name: 'co2-desktop-bridge', pluginId: launcher.pluginId, marketplaceName: market,
      version: launcher.version, ...state.receipt });
  };
  const options = { runtimeDir, resourceRoot, installWaitMs: 0,
    executables: { cliPath: '/synthetic/official/codex', nodePath: '/synthetic/official/node' },
    execute, openUrl: async url => urls.push(url) };
  launcher = await createDesktopAppLauncher(options);
  return { launcher, state, commands, urls, options, setLauncher: value => { launcher = value; } };
}

test('an enabled older local bridge is updated once through the qualified official CLI and verified before launch', async t => {
  const { launcher, state, commands, urls } = await bridgeUpgradeFixture(t);
  const first = launcher.ensureInstalled();
  assert.equal(launcher.ensureInstalled(), first);
  await first;
  assert.equal(state.version, launcher.version);
  assert.equal(commands.filter(args => args[1] === 'add').length, 1);
  assert.deepEqual(urls, [], 'upgrading must not rely on a detail page changing an installed version');
  await launcher.launch();
  assert.equal(commands.filter(args => args[1] === 'add').length, 1);
  assert.equal(urls.length, 1);
  assert.ok(urls[0].startsWith(launcher.link + '?path='));
});

test('bridge updates reject false receipts and an unchanged installed cache without opening the bridge', async t => {
  for (const receipt of [{ pluginId: 'other' }, { name: 'other' }, { marketplaceName: 'other' }, { version: 'other' }]) {
    const { launcher, state, urls } = await bridgeUpgradeFixture(t);
    state.receipt = receipt;
    await assert.rejects(launcher.launch(), { code: 'DESKTOP_BRIDGE_UPDATE_FAILED' });
    assert.deepEqual(urls, []);
  }
  const { launcher, state, urls } = await bridgeUpgradeFixture(t);
  state.keepOld = true;
  await assert.rejects(launcher.launch(), { code: 'DESKTOP_BRIDGE_UPDATE_FAILED' });
  assert.deepEqual(urls, []);
  state.keepOld = false;
  state.error = new Error('NEVER_EXPOSE_NATIVE_STDERR_OR_PRIVATE_PATH');
  await assert.rejects(launcher.launch(), error => error.code === 'DESKTOP_BRIDGE_UPDATE_FAILED'
    && !error.message.includes('NEVER_EXPOSE'));
  assert.deepEqual(urls, []);
});

test('disabled, ambiguous or foreign bridge installations are never updated', async t => {
  for (const mutate of [
    state => { state.enabled = false; },
    state => { state.duplicate = true; },
    state => { state.row = { source: { source: 'local', path: '/synthetic/other-plugin' } }; },
    state => { state.row = { marketplaceSource: { sourceType: 'git', source: 'other' } }; },
    state => { state.row = { version: undefined }; },
    state => { state.market = { root: '/synthetic/other-market' }; },
    state => { state.onMarketplace = () => { state.enabled = false; }; },
  ]) {
    const { launcher, state, commands, urls } = await bridgeUpgradeFixture(t);
    mutate(state);
    await assert.rejects(launcher.launch());
    assert.equal(commands.some(args => args[1] === 'add' || args[1] === 'remove'), false);
    assert.deepEqual(urls, []);
  }
  const { launcher, state, urls } = await bridgeUpgradeFixture(t);
  state.onAdd = () => { state.row = { source: { source: 'local', path: '/synthetic/unexpected' } }; };
  await assert.rejects(launcher.launch(), { code: 'DESKTOP_BRIDGE_SOURCE_CONFLICT' });
  assert.deepEqual(urls, []);
});

test('bridge upgrade cancellation does not mutate plugins and fresh installs still await Desktop confirmation', async t => {
  const f = await bridgeUpgradeFixture(t), controller = new AbortController();
  const launcher = await createDesktopAppLauncher({ ...f.options, signal: controller.signal });
  f.setLauncher(launcher);
  f.state.onMarketplace = () => controller.abort();
  await assert.rejects(launcher.launch(), { name: 'AbortError' });
  assert.equal(f.commands.some(args => args[1] === 'add'), false);
  assert.deepEqual(f.urls, []);
  const fresh = await bridgeUpgradeFixture(t);
  fresh.state.version = null;
  await assert.rejects(fresh.launcher.launch(), { code: 'DESKTOP_BRIDGE_INSTALL_PENDING' });
  assert.equal(fresh.commands.some(args => args[1] === 'add'), false);
  assert.equal(fresh.urls.length, 1);
  assert.ok(new URL(fresh.urls[0]).searchParams.has('marketplacePath'));
});
