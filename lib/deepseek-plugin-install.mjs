import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { bundledPluginFiles, matchesPayload, publishPluginFiles } from './bundled-plugin-files.mjs';
import { ensurePrivateDirectory } from './platform.mjs';

const runFile = promisify(execFile);
const NAME = 'dsh-plugin-codex-co2', SOURCE = 'plugins/deepseek-harness/';
const FAILURE = '无法安装或验证 DeepSeek Harness 的 Co² 插件，请在 Harness 插件管理中检查后重试。';
const fail = () => Object.assign(new Error(FAILURE), { safeMessage: FAILURE });
const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');

// Use installed Desktop launchers, never a project executable or shell PATH.
export async function findHarnessCli({ home = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const candidates = [];
  if (platform === 'darwin') {
    for (const root of ['/Applications', path.join(home, 'Applications')]) {
      candidates.push({ file: path.join(root, 'DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'), args: [] });
    }
  } else if (platform === 'win32') {
    const roots = [env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs'), env.ProgramFiles, env['ProgramFiles(x86)']];
    for (const root of roots.filter(root => root && path.isAbsolute(root))) {
      const app = path.join(root, 'DeepSeek Harness');
      candidates.push({ file: path.join(app, 'DeepSeek Harness.exe'), args: ['--expose-internals',
        path.join(app, 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js')], electron: true });
    }
  }
  for (const candidate of candidates) {
    if (!(await fs.stat(candidate.file).catch(() => null))?.isFile()) continue;
    if (candidate.electron && !(await fs.stat(path.join(path.dirname(candidate.file), 'resources/app.asar')).catch(() => null))?.isFile()) continue;
    try { await fs.access(candidate.file, platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK); return candidate; } catch {}
  }
  return null;
}

export async function ensureDeepseekHarnessPlugin({ resourceRoot, runtimeDir, signal, home = os.homedir(), env = process.env,
  platform = process.platform, cli, execute = runFile } = {}) {
  try {
    signal?.throwIfAborted();
    if (![resourceRoot, runtimeDir, home].every(value => typeof value === 'string' && path.isAbsolute(value))) throw fail();
    cli ??= await findHarnessCli({ home, env, platform });
    if (!cli) return { status: 'missing' };
    if (!path.isAbsolute(cli.file) || !Array.isArray(cli.args)) throw fail();
    const files = await bundledPluginFiles(resourceRoot, SOURCE);
    const manifest = JSON.parse(files.get('package.json'));
    if (manifest.name !== NAME || !/^\d+\.\d+\.\d+$/.test(manifest.version) || typeof manifest.engines?.dsh !== 'string'
      || manifest.scripts || manifest.dependencies || manifest.optionalDependencies || manifest.peerDependencies) throw fail();
    const options = { cwd: home, windowsHide: true, timeout: 30000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
      encoding: 'utf8', signal, env: { ...env, ...(cli.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        npm_config_ignore_scripts: 'true', npm_config_ignore_pnpmfile: 'true', npm_config_offline: 'true', npm_config_update_notifier: 'false' } };
    const call = (...args) => execute(cli.file, [...cli.args, ...args], options);
    const version = (await call('--version')).stdout.trim();
    // The bundle is pinned to the native interfaces we tested. Never grant a
    // version exemption, launch a second backend, or dump the user's config.
    if (version !== manifest.engines.dsh) return { status: 'incompatible' };
    const dshHome = env.DSH_HOME ?? path.join(home, '.dsh');
    if (!path.isAbsolute(dshHome)) throw fail();
    const profile = path.join(dshHome, 'profiles/desktop');
    const profileInfo = await fs.stat(path.join(profile, 'package.json')).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (!profileInfo) return { status: 'initialize' };
    if (!profileInfo.isFile()) throw fail();
    const listing = async () => {
      const rows = JSON.parse((await call('plugin', '--profile', 'desktop', 'list', '--json', '--depth', '0', NAME)).stdout);
      if (!Array.isArray(rows) || rows.length !== 1 || path.resolve(rows[0].path ?? '.') !== profile) throw fail();
      const installed = rows[0].dependencies?.[NAME];
      if (installed && (typeof installed.path !== 'string' || !path.isAbsolute(installed.path))) throw fail();
      return installed;
    };
    const installed = await listing();
    // Only the package manifest's bundle selection is inspected; no credentials,
    // user patch/config, conversation index or transcript is opened.
    if (installed) {
      const profileManifest = JSON.parse(await fs.readFile(path.join(profile, 'package.json'), 'utf8'));
      const bundles = profileManifest.dsh?.profile?.bundles;
      if (!Array.isArray(bundles)) throw fail();
      if (!bundles.includes(NAME)) return { status: 'disabled' };
    }
    await ensurePrivateDirectory(runtimeDir);
    const privateRoot = await fs.realpath(runtimeDir), store = path.join(privateRoot, 'deepseek-harness-plugins');
    const original = new Map(files);
    // Pin this instance to the manager that installed it, as the Claude plugin does.
    files.set('cordis.patch.yml', json([{ insert: [{ id: 'codex-co2', name: NAME, config: { runtimeDir: privateRoot } }] }]));
    const hash = createHash('sha256');
    for (const [name, bytes] of files) hash.update(name + '\0' + bytes.length + '\0').update(bytes);
    const revision = hash.digest('hex').slice(0, 16);
    files.set('package.json', json({ ...manifest, version: manifest.version + '-co2.' + revision }));
    const payload = path.join(store, revision);
    if (installed) {
      const actual = await fs.realpath(installed.path);
      const owned = path.dirname(actual) === store && /^[0-9a-f]{16}$/.test(path.basename(actual));
      // Preserve independently installed plugins unless they match the reviewed
      // payload exactly. Managed older revisions are retained for running sessions.
      if (!owned && !await matchesPayload(actual, original) && !await matchesPayload(actual, files)) return { status: 'conflict' };
      if (actual === payload && await matchesPayload(actual, files)) return { status: 'ready' };
    }
    await ensurePrivateDirectory(store);
    await publishPluginFiles(store, payload, files);
    signal?.throwIfAborted();
    await call('plugin', '--profile', 'desktop', 'add', '--offline', '--ignore-scripts', '--ignore-pnpmfile', payload);
    const verified = await listing();
    if (!verified || await fs.realpath(verified.path) !== payload || !await matchesPayload(payload, files)) throw fail();
    return { status: installed ? 'updated' : 'installed' };
  } catch {
    signal?.throwIfAborted();
    throw fail();
  }
}
