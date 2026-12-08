import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ensureClaudeCodePlugin } from '../lib/claude-plugin-install.mjs';
import { isLocalBuild } from '../lib/bundled-plugin-files.mjs';

const resourceRoot = fileURLToPath(new URL('../', import.meta.url));
const ID = 'co2@codex-co2';
// The version this checkout bundles; an install at this version is current.
const BUNDLED_VERSION = JSON.parse(await fs.readFile(new URL('../plugins/claude-code/.claude-plugin/plugin.json', import.meta.url), 'utf8')).version;

async function harness(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'co2-claude-install-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const runtimeDir = path.join(home, '.coop');
  const marketplace = path.join(await fs.realpath(home), '.coop', 'claude-code-marketplace');
  // Release-build behavior unless a test opts into a local build.
  const config = { resourceRoot, runtimeDir, home, cliPath: path.join(home, 'claude'), env: { HOME: home, CLAUDE_CONFIG_DIR: path.join(home, 'config') }, localBuild: false };
  const state = { market: null, plugin: null, calls: [], reject: false, relistOldVersion: false, keepPluginOnRemove: false };
  async function readPayload() {
    const catalog = JSON.parse(await fs.readFile(path.join(marketplace, '.claude-plugin/marketplace.json')));
    return path.join(marketplace, catalog.plugins[0].source);
  }
  config.execute = async (file, args, options) => {
    assert.ok(path.isAbsolute(file));
    assert.equal(options.cwd, await fs.realpath(runtimeDir));
    assert.deepEqual(options.env.CLAUDE_CONFIG_DIR, config.env.CLAUDE_CONFIG_DIR);
    assert.equal(options.windowsHide, true);
    assert.ok(options.timeout > 0);
    state.calls.push(args);
    const command = args.slice(1).join(' ');
    if (command === 'marketplace list --json') return { stdout: JSON.stringify(state.market ? [state.market] : []) };
    if (command === 'list --json') return { stdout: JSON.stringify(state.plugin ? [state.plugin] : []) };
    if (command === 'marketplace remove codex-co2') {
      // The real CLI uninstalls plugins from a removed marketplace.
      state.market = null;
      if (!state.keepPluginOnRemove) state.plugin = null;
    } else if (command === 'marketplace add ' + marketplace) {
      state.market = { name: 'codex-co2', source: 'directory', path: marketplace, installLocation: marketplace };
    } else if (['install', 'update'].some(action => command === action + ' ' + ID + ' --scope user')) {
      if (state.reject) throw new Error('private filename and command');
      const pluginRoot = state.market.installLocation === marketplace ? await readPayload() : path.join(state.market.installLocation, 'plugins/claude-code');
      const manifest = JSON.parse(await fs.readFile(path.join(pluginRoot, '.claude-plugin/plugin.json')));
      state.plugin = { id: ID, scope: 'user', enabled: true, version: state.relistOldVersion ? 'stale' : manifest.version };
    } else {
      assert.fail('Unexpected command ' + command);
    }
    return { stdout: '' };
  };
  return { config, state, marketplace, readPayload, install: () => ensureClaudeCodePlugin(config) };
}

test('Claude installs a complete private local marketplace, reuses it and updates a relocated runtime', async t => {
  const { config, state, readPayload, install } = await harness(t);
  config.nodePath = path.join(config.home, 'Path with spaces & signs', 'node');
  assert.deepEqual(await install(), { status: 'installed' });
  const first = await readPayload();
  const mcp = JSON.parse(await fs.readFile(path.join(first, '.mcp.json'))).mcpServers.co2;
  assert.equal(mcp.command, config.nodePath);
  assert.equal(mcp.env.CO2_RUNTIME_DIR, config.runtimeDir);
  const { hooks } = JSON.parse(await fs.readFile(path.join(first, 'hooks/hooks.json')));
  for (const [event, action] of [['PermissionRequest', 'permission-request'], ['PreToolUse', 'pre-tool-use']]) {
    assert.equal(hooks[event][0].hooks[0].command, config.nodePath);
    assert.deepEqual(hooks[event][0].hooks[0].args, ['${CLAUDE_PLUGIN_ROOT}/server/co2-hook.mjs', action]);
  }
  const sourceList = JSON.parse(await fs.readFile(path.join(resourceRoot, 'scripts/public-files.json')));
  for (const name of sourceList.filter(name => name.startsWith('plugins/claude-code/'))) {
    assert.ok((await fs.stat(path.join(first, path.relative('plugins/claude-code', name)))).isFile());
  }
  // A failed copy, extra hook and modified module are all repaired even
  // though Claude already lists the expected version as installed.
  await fs.rm(path.join(first, 'hooks/hooks.json'));
  await fs.writeFile(path.join(first, 'server/co2-hook.mjs'), 'modified');
  await fs.writeFile(path.join(first, 'extra-file'), 'extra');
  state.calls.length = 0;
  assert.deepEqual(await install(), { status: 'ready' });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(first, 'hooks/hooks.json'))).hooks, hooks);
  assert.deepEqual(await fs.readFile(path.join(first, 'server/co2-hook.mjs')), await fs.readFile(path.join(resourceRoot, 'plugins/claude-code/server/co2-hook.mjs')));
  await assert.rejects(fs.stat(path.join(first, 'extra-file')), { code: 'ENOENT' });
  assert.ok(state.calls.every(args => args.includes('list')));
  config.nodePath = path.join(config.home, 'Moved package', 'node');
  assert.deepEqual(await install(), { status: 'updated' });
  assert.notEqual(await readPayload(), first);
  assert.ok((await fs.stat(first)).isDirectory());
});

test('Claude respects disabled installations, existing official marketplace installs, and foreign registrations', async t => {
  const { state, install } = await harness(t);
  state.plugin = { id: ID, scope: 'user', version: BUNDLED_VERSION, enabled: false };
  state.market = { name: 'codex-co2', source: 'github', repo: 'SpaceCoder-Kafka/codex-co2' };
  assert.deepEqual(await install(), { status: 'disabled' });
  state.plugin.enabled = true;
  assert.deepEqual(await install(), { status: 'ready' });
  state.market.repo = 'another-owner/codex-co2';
  assert.deepEqual(await install(), { status: 'conflict' });
  state.plugin = null;
  state.market.source = 'directory';
  assert.deepEqual(await install(), { status: 'conflict' });
  state.market = { name: 'codex-co2', source: 'github', repo: 'SpaceCoder-Kafka/codex-co2' };
  assert.deepEqual(await install(), { status: 'manual' });
  state.plugin = { id: ID, scope: 'user', version: '0.1.0', enabled: true };
  assert.deepEqual(await install(), { status: 'manual' });
  assert.ok(state.calls.every(args => args.includes('list')));
});

test('existing official GitHub marketplace installs and updates only from a matching cached release', async t => {
  const { state, config, install } = await harness(t);
  const cache = path.join(config.env.CLAUDE_CONFIG_DIR, 'plugins/marketplaces/codex-co2');
  await fs.mkdir(path.join(cache, '.claude-plugin'), { recursive: true });
  await fs.copyFile(path.join(resourceRoot, '.claude-plugin/marketplace.json'), path.join(cache, '.claude-plugin/marketplace.json'));
  await fs.cp(path.join(resourceRoot, 'plugins/claude-code'), path.join(cache, 'plugins/claude-code'), { recursive: true });
  state.market = { name: 'codex-co2', source: 'github', repo: 'SpaceCoder-Kafka/codex-co2', installLocation: cache };
  assert.deepEqual(await install(), { status: 'installed' });
  state.plugin.version = '0.1.0';
  assert.deepEqual(await install(), { status: 'updated' });
  assert.deepEqual(await install(), { status: 'ready' });
  state.plugin = null;
  await fs.writeFile(path.join(cache, 'plugins/claude-code/server/co2-hook.mjs'), 'unverified');
  assert.deepEqual(await install(), { status: 'manual' });
  assert.ok(!state.calls.some(args => args.includes('add')));
});

test('CLI errors and failed verification are reported safely and can be retried', async t => {
  const { install, state, config } = await harness(t);
  state.reject = true;
  await assert.rejects(install, error => !!error.safeMessage && !error.message.includes('private filename'));
  assert.ok(state.market);
  state.reject = false;
  state.relistOldVersion = true;
  await assert.rejects(install, error => !!error.safeMessage);
  state.relistOldVersion = false;
  assert.deepEqual(await install(), { status: 'updated' });
  config.execute = async () => ({ stdout: 'unexpected-listing' });
  await assert.rejects(install, error => !!error.safeMessage);
});

test('Claude installs from a previously registered checkout only with the reviewed catalog and plugin', async t => {
  const { config, state, install } = await harness(t);
  const root = path.join(config.home, 'local source');
  const catalog = path.join(root, '.claude-plugin/marketplace.json');
  const plugin = path.join(root, 'plugins/claude-code');
  await fs.mkdir(path.dirname(catalog), { recursive: true });
  await fs.copyFile(path.join(resourceRoot, '.claude-plugin/marketplace.json'), catalog);
  await fs.cp(path.join(resourceRoot, 'plugins/claude-code'), plugin, { recursive: true });
  state.market = { name: 'codex-co2', source: 'directory', path: root, installLocation: root };
  assert.deepEqual(await install(), { status: 'installed' });
  assert.deepEqual(await install(), { status: 'ready' });
  state.plugin.version = '0.1.0';
  assert.deepEqual(await install(), { status: 'updated' });
  state.plugin.enabled = false;
  assert.deepEqual(await install(), { status: 'disabled' });
  state.plugin = null;
  state.calls.length = 0;
  await fs.writeFile(path.join(plugin, 'unreviewed-hook.mjs'), 'extra');
  assert.deepEqual(await install(), { status: 'conflict' });
  await fs.unlink(path.join(plugin, 'unreviewed-hook.mjs'));
  const unreviewed = JSON.parse(await fs.readFile(catalog));
  unreviewed.plugins[0].hooks = './unexpected-hooks';
  await fs.writeFile(catalog, JSON.stringify(unreviewed));
  assert.deepEqual(await install(), { status: 'conflict' });
  assert.ok(state.calls.every(args => args.includes('list')));
});

test('a local build replaces stale dist, checkout and GitHub registrations with its own marketplace', async t => {
  const { config, state, marketplace, readPayload, install } = await harness(t);
  config.localBuild = true;
  const stale = path.join(config.home, 'dist/0.6.3-build46-desktop-plugins/windows/CodexCo2/resources/service');
  state.market = { name: 'codex-co2', source: 'directory', path: stale, installLocation: stale };
  state.plugin = { id: ID, scope: 'user', version: '0.3.10', enabled: true };
  assert.deepEqual(await install(), { status: 'updated' });
  assert.deepEqual(state.calls.filter(args => !args.includes('list')).map(args => args.slice(1).join(' ')),
    ['marketplace remove codex-co2', 'marketplace add ' + marketplace, 'install ' + ID + ' --scope user']);
  assert.equal(state.market.path, marketplace);
  const version = state.plugin.version;
  assert.match(version, /^\d+\.\d+\.\d+-co2\.[0-9a-f]{16}$/);
  assert.ok((await fs.stat(await readPayload())).isDirectory());
  assert.deepEqual(await install(), { status: 'ready' });

  // A GitHub registration, and an install whose plugin survives the removal.
  state.market = { name: 'codex-co2', source: 'github', repo: 'SpaceCoder-Kafka/codex-co2' };
  state.plugin = { id: ID, scope: 'user', version: '9.9.9', enabled: true };
  state.keepPluginOnRemove = true;
  state.calls.length = 0;
  assert.deepEqual(await install(), { status: 'updated' });
  assert.deepEqual(state.calls.filter(args => !args.includes('list')).map(args => args.slice(1).join(' ')),
    ['marketplace remove codex-co2', 'marketplace add ' + marketplace, 'update ' + ID + ' --scope user']);
  assert.equal(state.plugin.version, version);

  // An install without any marketplace is adopted as well.
  state.market = null;
  state.plugin = { id: ID, scope: 'user', version: '0.3.10', enabled: true };
  assert.deepEqual(await install(), { status: 'updated' });
  assert.equal(state.market.path, marketplace);
});

test('a local build leaves disabled and managed installs alone', async t => {
  const { config, state, install } = await harness(t);
  config.localBuild = true;
  const stale = path.join(config.home, 'old dist');
  state.market = { name: 'codex-co2', source: 'directory', path: stale, installLocation: stale };
  state.plugin = { id: ID, scope: 'user', version: '0.3.10', enabled: false };
  assert.deepEqual(await install(), { status: 'disabled' });
  state.plugin = { id: ID, scope: 'managed', version: '0.3.10', enabled: true };
  assert.deepEqual(await install(), { status: 'conflict' });
  assert.ok(state.calls.every(args => args.includes('list')));
});

test('only a bundle manifest marked as a local build enables replacement', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'co2-build-origin-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const service = path.join(root, 'service');
  await fs.mkdir(service);
  assert.equal(await isLocalBuild(service), false);
  for (const [buildOrigin, expected] of [[{ local: true, commit: 'abc1234', dirty: false }, true], [{ local: false }, false], [undefined, false], [{ local: 'yes' }, false]]) {
    await fs.writeFile(path.join(root, 'manifest.json'), JSON.stringify({ formatVersion: 2, buildOrigin }));
    assert.equal(await isLocalBuild(service), expected);
  }
});

test('Claude install honors cancellation', async t => {
  const { install, state, config } = await harness(t);
  config.signal = AbortSignal.abort();
  await assert.rejects(install, { name: 'AbortError' });
  assert.deepEqual(state.calls, []);
});

test('macOS helper discovers nvm-installed Claude with a restricted PATH', { skip: process.platform !== 'darwin' }, async t => {
  const { config } = await harness(t);
  const releaseRoot = path.join(config.home, '.nvm', 'versions', 'node');
  for (const release of ['v20.9.9', 'v20.10.0', 'unrelated']) {
    const bin = path.join(releaseRoot, release, 'bin');
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(path.join(bin, 'claude'), '', { mode: 0o700 });
  }
  // A user's standard Homebrew or system-wide Claude may also exist; capture
  // discovery only without ever executing an installed CLI.
  delete config.cliPath;
  const seen = [];
  config.execute = async file => {
    seen.push(file);
    return { stdout: '[]' };
  };
  assert.deepEqual(await ensureClaudeCodePlugin(config), { status: 'conflict' });
  const system = ['/opt/homebrew/bin/claude', '/usr/local/bin/claude', '/usr/bin/claude'];
  assert.ok(seen.every(file => file === path.join(releaseRoot, 'v20.10.0', 'bin', 'claude') || system.includes(file)));
  await fs.rm(releaseRoot, { recursive: true });
  const desktop = path.join(config.home, 'Library/Application Support/Claude/claude-code/2.1.330');
  await fs.mkdir(desktop, { recursive: true });
  await fs.writeFile(path.join(desktop, 'claude'), '', { mode: 0o700 });
  seen.length = 0;
  assert.deepEqual(await ensureClaudeCodePlugin(config), { status: 'conflict' });
  assert.ok(seen.every(file => file === path.join(desktop, 'claude') || system.includes(file)));

  const desktop3p = path.join(config.home, 'Library/Application Support/Claude-3p/claude-code/2.1.334');
  const embedded = path.join(desktop3p, '0a42002829ef/claude.app/Contents/MacOS/claude');
  await fs.mkdir(path.dirname(embedded), { recursive: true });
  await fs.writeFile(embedded, '', { mode: 0o700 });
  seen.length = 0;
  assert.deepEqual(await ensureClaudeCodePlugin(config), { status: 'conflict' });
  assert.ok(seen.length > 0 && seen.every(file => file === embedded));
});
