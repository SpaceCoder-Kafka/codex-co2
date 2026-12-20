import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDeepseekHarnessPlugin, findHarnessCli } from '../lib/deepseek-plugin-install.mjs';

const resourceRoot = fileURLToPath(new URL('..', import.meta.url));
const NAME = 'dsh-plugin-codex-co2';
async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'co2-harness-install-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const profile = path.join(home, '.dsh/profiles/desktop');
  await fs.mkdir(profile, { recursive: true });
  const manifest = { name: 'dsh-profile-desktop', dependencies: {}, dsh: { profile: { bundles: [] } } };
  const save = () => fs.writeFile(path.join(profile, 'package.json'), JSON.stringify(manifest));
  await save();
  const state = { calls: [], installed: null, version: '0.2.2-rc.5', addFails: false, stale: false };
  const config = { resourceRoot, runtimeDir: path.join(home, '.coop'), home, env: { HOME: home },
    cli: { file: path.join(home, 'Harness with spaces'), args: ['cli.js'], electron: true },
    async execute(file, args, options) {
      assert.equal(file, config.cli.file); assert.equal(args[0], 'cli.js');
      assert.equal(options.env.ELECTRON_RUN_AS_NODE, '1'); assert.equal(options.env.npm_config_ignore_scripts, 'true');
      assert.equal(options.env.npm_config_ignore_pnpmfile, 'true'); assert.equal(options.env.npm_config_offline, 'true');
      assert.equal(options.shell, undefined); assert.equal(options.signal, config.signal);
      const command = args.slice(1); state.calls.push(command);
      if (command[0] === '--version') return { stdout: state.version + '\n' };
      assert.deepEqual(command.slice(0, 3), ['plugin', '--profile', 'desktop']);
      if (command[3] === 'list') return { stdout: JSON.stringify([{ path: profile, dependencies: state.installed ? { [NAME]: state.installed } : {} }]) };
      assert.deepEqual(command.slice(3, 7), ['add', '--offline', '--ignore-scripts', '--ignore-pnpmfile']);
      if (state.addFails) throw new Error('PRIVATE output');
      const payload = command[7];
      assert.equal(JSON.parse(await fs.readFile(path.join(payload, 'package.json'))).name, NAME);
      if (!state.stale) state.installed = { path: payload, version: 'link:' + payload };
      manifest.dependencies[NAME] = 'link:' + payload;
      if (!manifest.dsh.profile.bundles.includes(NAME)) manifest.dsh.profile.bundles.push(NAME);
      await save(); return { stdout: '' };
    } };
  return { config, state, manifest, profile, save, install: () => ensureDeepseekHarnessPlugin(config) };
}

test('Harness installs only the reviewed payload, verifies, reuses and updates immutable revisions', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.install(), { status: 'installed' });
  const first = f.state.installed.path;
  const patch = JSON.parse(await fs.readFile(path.join(first, 'cordis.patch.yml')));
  assert.equal(patch[0].insert[0].config.runtimeDir, await fs.realpath(f.config.runtimeDir));
  assert.deepEqual(await f.install(), { status: 'ready' });
  assert.equal(f.state.calls.filter(c => c[3] === 'add').length, 1);
  // A new reviewed package revision causes a new directory, preserving old sessions.
  const source = path.join(f.config.home, 'source'); await fs.mkdir(path.join(source, 'scripts'), { recursive: true });
  await fs.cp(path.join(resourceRoot, 'plugins/deepseek-harness'), path.join(source, 'plugins/deepseek-harness'), { recursive: true });
  await fs.copyFile(path.join(resourceRoot, 'scripts/public-files.json'), path.join(source, 'scripts/public-files.json'));
  await fs.appendFile(path.join(source, 'plugins/deepseek-harness/README.md'), '\nNew reviewed revision\n');
  f.config.resourceRoot = source;
  assert.deepEqual(await f.install(), { status: 'updated' });
  assert.notEqual(f.state.installed.path, first); assert.ok((await fs.stat(first)).isDirectory());
});

test('Harness respects bundle disable and preserves entry overrides without reading or rewriting them', async t => {
  const f = await fixture(t); await f.install();
  const overrides = '- id: codex-co2\n  disabled: true\n';
  await fs.writeFile(path.join(f.profile, 'cordis.patch.yml'), overrides);
  f.manifest.dsh.profile.bundles = []; await f.save(); f.state.calls.length = 0;
  assert.deepEqual(await f.install(), { status: 'disabled' });
  assert.equal(f.state.calls.some(c => c[3] === 'add'), false);
  f.manifest.dsh.profile.bundles = [NAME]; await f.save();
  assert.deepEqual(await f.install(), { status: 'ready' });
  assert.equal(await fs.readFile(path.join(f.profile, 'cordis.patch.yml'), 'utf8'), overrides);
});

test('unknown sources are not overwritten; an exact reviewed checkout can migrate to a stable bundle', async t => {
  const f = await fixture(t);
  const foreign = path.join(f.config.home, 'foreign'); await fs.mkdir(foreign); await fs.writeFile(path.join(foreign, 'package.json'), '{}');
  f.state.installed = { path: foreign }; f.manifest.dsh.profile.bundles = [NAME]; await f.save();
  assert.deepEqual(await f.install(), { status: 'conflict' });
  assert.equal(f.state.calls.some(c => c[3] === 'add'), false);
  f.state.installed = { path: path.join(resourceRoot, 'plugins/deepseek-harness') };
  assert.deepEqual(await f.install(), { status: 'updated' });
});

test('incompatible or uninitialized Desktop is left alone; command failures never expose private output', async t => {
  const f = await fixture(t);
  f.state.version = '0.2.3'; assert.deepEqual(await f.install(), { status: 'incompatible' });
  assert.equal(f.state.calls.length, 1);
  f.state.version = '0.2.2-rc.5'; await fs.rm(path.join(f.profile, 'package.json'));
  assert.deepEqual(await f.install(), { status: 'initialize' });
  await f.save(); f.state.addFails = true;
  await assert.rejects(f.install(), error => error.safeMessage && !error.message.includes('PRIVATE'));
  f.state.addFails = false; f.state.stale = true;
  await assert.rejects(f.install(), /无法安装或验证/);
  f.config.signal = AbortSignal.abort(); await assert.rejects(f.install(), { name: 'AbortError' });
});

test('Windows discovers a bundled CLI without invoking cmd or blocking the platform', async t => {
  const f = await fixture(t), local = path.join(f.config.home, 'Local AppData');
  const app = path.join(local, 'Programs/DeepSeek Harness'); await fs.mkdir(path.join(app, 'resources'), { recursive: true });
  await fs.writeFile(path.join(app, 'DeepSeek Harness.exe'), 'synthetic executable');
  assert.equal(await findHarnessCli({ home: f.config.home, env: { LOCALAPPDATA: local }, platform: 'win32' }), null);
  await fs.writeFile(path.join(app, 'resources/app.asar'), 'synthetic archive');
  const cli = await findHarnessCli({ home: f.config.home, env: { LOCALAPPDATA: local }, platform: 'win32' });
  assert.equal(cli.file, path.join(app, 'DeepSeek Harness.exe'));
  assert.equal(cli.electron, true); assert.match(cli.args[1], /dsh-desktop-host[\\/]lib[\\/]cli.js$/);
  assert.equal(await findHarnessCli({ home: f.config.home, env: {}, platform: 'win32' }), null);
});
