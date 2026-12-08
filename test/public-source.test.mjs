import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { copyServiceSources, scanPublicFile, publicSource, verifyBundledClaudePlugin, writeClaudePluginZip, writeLatestClaudeMarketplace } from '../scripts/public-source.mjs';
import { buildOrigin } from '../scripts/build-origin.mjs';
import { PLUGIN_COPIES } from '../scripts/sync-agent-plugin.mjs';
import { npmNotices } from '../scripts/third-party-notices.mjs';

test('public scan rejects private paths and credentials without exposing values', () => {
  for (const name of ['.coop/state.json', 'dist/app.txt', '.env.local', 'secret.pem', 'capture.har', 'installer.exe', 'app.msi', 'debug.pdb', 'dependency.nupkg']) {
    assert.throws(() => scanPublicFile(name, Buffer.from('synthetic')), /Private export path/);
  }
  const samples = [
    ['-----BEGIN', 'OPENSSH', 'PRIVATE KEY-----'].join(' '),
    'ghp_' + 'x'.repeat(40),
    ['https:', '', 'user:password@example.invalid'].join('/'),
    ['', 'Users', 'synthetic', 'private'].join('/'),
    ['C:', 'Users', 'synthetic', 'private'].join('\\'),
    ['codex-co2', 'doc'].join('-'),
  ];
  for (const value of samples) {
    assert.throws(() => scanPublicFile('README.md', Buffer.from(value)), error => !error.message.includes(value) && /Public scan:/.test(error.message));
  }
  scanPublicFile('LICENSE', Buffer.from('Synthetic project license'));
});

test('public inventory binds content and rejects path escapes and parent symlinks', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'co2-export-test-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'scripts'));
  const list = path.join(root, 'scripts/public-files.json');
  await fs.writeFile(list, JSON.stringify(['scripts/public-files.json', 'hello.txt']));
  await fs.writeFile(path.join(root, 'hello.txt'), 'first');
  const first = await publicSource(root);
  await fs.writeFile(path.join(root, 'hello.txt'), 'second');
  assert.notEqual((await publicSource(root)).sha256, first.sha256);
  await fs.writeFile(list, JSON.stringify(['scripts/public-files.json', '../outside']));
  await assert.rejects(publicSource(root), /Unsafe export path/);
  await fs.mkdir(path.join(root, 'real'));
  await fs.writeFile(path.join(root, 'real/file'), 'synthetic');
  await fs.symlink(path.join(root, 'real'), path.join(root, 'link'));
  await fs.writeFile(list, JSON.stringify(['scripts/public-files.json', 'link/file']));
  await assert.rejects(publicSource(root), /Non-regular public file/);
});

test('the Claude Customize ZIP has a root manifest and only the portable plugin files and license', async t => {
  const { unzipSync } = await import('fflate');
  const source = await publicSource();
  const dist = await fs.mkdtemp(path.join(os.tmpdir(), 'co2-claude-zip-'));
  t.after(() => fs.rm(dist, { recursive: true, force: true }));
  const resources = path.join(dist, 'resources');
  await fs.mkdir(resources);
  await writeClaudePluginZip(source, resources, dist);
  const name = 'co2-claude-plugin.zip';
  const download = await fs.readFile(path.join(dist, name));
  assert.deepEqual(await fs.readFile(path.join(resources, name)), download);
  const entries = unzipSync(download);
  const prefix = 'plugins/claude-code/';
  const names = Object.keys(source.files).filter(file => file.startsWith(prefix)).map(file => file.slice(prefix.length));
  assert.deepEqual(Object.keys(entries).sort(), ['LICENSE', ...names].sort());
  for (const file of names) assert.deepEqual(Buffer.from(entries[file]), source.contents.get(prefix + file));
  assert.deepEqual(Buffer.from(entries.LICENSE), source.contents.get('LICENSE'));
  assert.equal(JSON.parse(Buffer.from(entries['.claude-plugin/plugin.json'])).name, 'co2');
});

test('desktop bundles retain the local Claude marketplace and its complete reviewed plugin', async t => {
  const root = path.resolve(import.meta.dirname, '..');
  const service = await fs.mkdtemp(path.join(os.tmpdir(), 'co2-claude-bundle-'));
  t.after(() => fs.rm(service, { recursive: true, force: true }));
  const allowlist = JSON.parse(await fs.readFile(path.join(root, 'scripts/public-files.json'), 'utf8'));
  const pluginRoot = 'plugins/claude-code/';
  const installer = 'lib/claude-plugin-install.mjs';
  const contents = new Map();
  for (const name of allowlist.filter(name => name.startsWith(pluginRoot) || name === '.claude-plugin/marketplace.json' || name === installer)) {
    contents.set(name, await fs.readFile(path.join(root, name)));
  }
  await copyServiceSources(contents, service);
  assert.ok((await fs.stat(path.join(service, installer))).isFile());
  const market = JSON.parse(await fs.readFile(path.join(service, '.claude-plugin/marketplace.json'), 'utf8'));
  const plugin = market.plugins.find(entry => entry.name === 'co2');
  const bundled = path.join(service, plugin.source);
  const modules = PLUGIN_COPIES['plugins/claude-code/server'];
  for (const entry of ['.claude-plugin/plugin.json', '.mcp.json', 'skills/co2/SKILL.md', 'hooks/hooks.json',
    'server/co2-hook.mjs', 'server/co2-agent-mcp.mjs', ...modules.map(name => 'server/' + name)]) {
    assert.ok((await fs.stat(path.join(bundled, entry))).isFile(), entry);
  }
  const sources = {}, files = {};
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  for (const [name, bytes] of contents) {
    sources[name] = digest(bytes);
    files['service/' + name] = digest(await fs.readFile(path.join(service, name)));
  }
  verifyBundledClaudePlugin(sources, files, 'service/');
  for (const name of ['.claude-plugin/marketplace.json', pluginRoot + 'hooks/hooks.json']) {
    const changed = { ...files, ['service/' + name]: 'changed' };
    assert.throws(() => verifyBundledClaudePlugin(sources, changed, 'service/'), /Missing or modified Claude plugin/);
    delete changed['service/' + name];
    assert.throws(() => verifyBundledClaudePlugin(sources, changed, 'service/'), /Missing or modified Claude plugin/);
  }
});

test('license collection binds versions and preserves complete notices', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'co2-license-test-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'node_modules/example'); await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(root, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/example': { version: '1.0.0', license: 'MIT', resolved: 'https://example.invalid/synthetic', integrity: 'synthetic' } } }));
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'example', version: '1.0.0', license: 'MIT' }));
  await fs.writeFile(path.join(dir, 'LICENSE'), 'Full synthetic license text');
  await fs.writeFile(path.join(dir, 'NOTICE'), 'Full synthetic copyright notice');
  const notices = await npmNotices(root);
  assert.match(notices, /Full synthetic license text/); assert.match(notices, /Full synthetic copyright notice/);
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'example', version: '2.0.0', license: 'MIT' }));
  await assert.rejects(npmNotices(root), /Lockfile metadata mismatch/);
});

test('required integration entry rejects a version-matching launcher before starting suites', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'co2-launcher-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const launcher = path.join(root, 'codex');
  await fs.writeFile(launcher, '#!/bin/sh\necho codex-cli 0.163.0\n', { mode: 0o700 });
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/test-integration.mjs', import.meta.url))], {
    encoding: 'utf8', env: { ...process.env, CODEX_COOP_CLI: launcher },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /native Codex executable/);
  assert.doesNotMatch(result.stdout, /TAP version/);
});

test('each build refreshes one portable Claude marketplace whose version follows the plugin payload', async t => {
  const root = path.resolve(import.meta.dirname, '..');
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 'co2-latest-plugin-'));
  t.after(() => fs.rm(output, { recursive: true, force: true }));
  const source = await publicSource(root);
  const first = await writeLatestClaudeMarketplace(source, output);
  assert.equal(first.directory, path.join(output, 'dist/latest/claude-plugin'));
  const { version } = JSON.parse(source.contents.get('plugins/claude-code/.claude-plugin/plugin.json'));
  assert.match(first.version, new RegExp('^' + version.replaceAll('.', '\\.') + '-local\\.[0-9a-f]{12}$'));
  const market = JSON.parse(await fs.readFile(path.join(first.directory, '.claude-plugin/marketplace.json'), 'utf8'));
  assert.equal(market.name, 'codex-co2');
  const plugin = path.join(first.directory, market.plugins[0].source);
  assert.equal(JSON.parse(await fs.readFile(path.join(plugin, '.claude-plugin/plugin.json'), 'utf8')).version, first.version);
  // The portable copy keeps the plain node command, unlike the App's private marketplace.
  assert.deepEqual(await fs.readFile(path.join(plugin, '.mcp.json')), source.contents.get('plugins/claude-code/.mcp.json'));
  assert.deepEqual(await fs.readFile(path.join(plugin, 'server/co2-agent-mcp.mjs')), source.contents.get('plugins/claude-code/server/co2-agent-mcp.mjs'));
  await fs.writeFile(path.join(first.directory, 'stale.txt'), 'left by an older build');
  assert.deepEqual(await writeLatestClaudeMarketplace(source, output), first);
  await assert.rejects(fs.access(path.join(first.directory, 'stale.txt')));
  assert.deepEqual((await fs.readdir(path.join(output, 'dist/latest'))).sort(), ['claude-plugin']);
  const contents = new Map(source.contents);
  contents.set('plugins/claude-code/server/co2-hook.mjs', Buffer.from('changed'));
  assert.notEqual((await writeLatestClaudeMarketplace({ ...source, contents }, output)).version, first.version);
  // Files outside the plugin do not change its version.
  contents.set('plugins/claude-code/server/co2-hook.mjs', source.contents.get('plugins/claude-code/server/co2-hook.mjs'));
  contents.set('lib/runtime.mjs', Buffer.from('changed'));
  assert.equal((await writeLatestClaudeMarketplace({ ...source, contents }, output)).version, first.version);
});

test('only a clean checkout at the version tag, or an explicit override, builds a release', async t => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'co2-build-origin-'));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  const git = (...args) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo }).status, 0);
  git('init', '-q');
  await fs.writeFile(path.join(repo, 'file.txt'), 'one');
  git('add', 'file.txt'); git('commit', '-qm', 'one');
  assert.deepEqual({ ...buildOrigin(repo, '1.2.3', {}), commit: null }, { local: true, commit: null, dirty: false });
  git('tag', 'v1.2.2');
  assert.equal(buildOrigin(repo, '1.2.3', {}).local, true);
  git('tag', 'v1.2.3');
  assert.equal(buildOrigin(repo, '1.2.3', {}).local, false);
  await fs.writeFile(path.join(repo, 'untracked.txt'), 'ignored');
  assert.equal(buildOrigin(repo, '1.2.3', {}).local, false);
  await fs.writeFile(path.join(repo, 'file.txt'), 'two');
  assert.deepEqual(buildOrigin(repo, '1.2.3', {}).local, true);
  assert.equal(buildOrigin(repo, '1.2.3', {}).dirty, true);
  assert.equal(buildOrigin(repo, '1.2.3', { CO2_BUILD_RELEASE: '1' }).local, false);
  await fs.writeFile(path.join(repo, 'file.txt'), 'one');
  assert.equal(buildOrigin(repo, '1.2.3', { CO2_BUILD_RELEASE: '0' }).local, true);
  assert.throws(() => buildOrigin(repo, '1.2.3', { CO2_BUILD_RELEASE: 'yes' }), /must be 0 or 1/);
  assert.equal(buildOrigin(path.join(repo, 'missing'), '1.2.3', {}).local, true);
});
