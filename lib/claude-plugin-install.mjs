import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { bundledPluginFiles, isLocalBuild, matchesPayload, publishPluginFiles } from './bundled-plugin-files.mjs';
import { ensurePrivateDirectory } from './platform.mjs';

const runFile = promisify(execFile);
const NAME = 'codex-co2';
const ID = 'co2@codex-co2';
const SOURCE = 'plugins/claude-code/';
const FAILURE = '无法安装或验证 Claude Code 的 Co² 插件，请检查 Claude Code 的插件管理后重试。';
const fail = () => Object.assign(new Error(FAILURE), { safeMessage: FAILURE });
const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');

async function executable(file) {
  try {
    await fs.access(file, fs.constants.X_OK);
    return (await fs.stat(file)).isFile();
  } catch { return false; }
}

// The desktop helpers deliberately run with a minimal PATH. Resolve known CLI
// installations without invoking a shell, shell profile, or project executable.
async function versionedCli(root, pattern, ...relative) {
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  return entries.filter(entry => entry.isDirectory() && pattern.test(entry.name))
    .map(entry => entry.name).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
    .map(release => path.join(root, release, ...relative));
}

async function desktopExecutables(home, env) {
  const mac = process.platform === 'darwin';
  if (!mac && process.platform !== 'win32') return [];
  const dataDirs = mac ? [path.join(home, 'Library', 'Application Support')] : [env.APPDATA, env.LOCALAPPDATA];
  const result = [];
  const name = mac ? 'claude' : 'claude.exe';
  // Desktop keeps host engines under <version>/<12 hex checksum prefix>.
  // macOS can ship either the signed .app or an older standalone binary.
  for (const dataDir of new Set(dataDirs)) {
    if (!path.isAbsolute(dataDir ?? '')) continue;
    for (const profile of ['Claude-3p', 'Claude']) {
      const versions = await versionedCli(path.join(dataDir, profile, 'claude-code'), /^\d+\.\d+\.\d+$/);
      for (const version of versions) {
        for (const build of await versionedCli(version, /^[0-9a-f]{12}$/)) {
          if (mac) result.push(path.join(build, 'claude.app', 'Contents', 'MacOS', 'claude'));
          result.push(path.join(build, name));
        }
        result.push(path.join(version, name));
      }
    }
  }
  return result;
}

export async function findClaudeCli(home, env, { preferStandalone = false } = {}) {
  const windows = process.platform === 'win32';
  const name = windows ? 'claude.exe' : 'claude';
  const desktop = await desktopExecutables(home, env);
  const candidates = [path.join(home, '.local', 'bin', name)];
  if (windows) {
    if (path.isAbsolute(env.LOCALAPPDATA ?? '')) candidates.push(path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', name));
    if (path.isAbsolute(env.APPDATA ?? '')) candidates.push(path.join(env.APPDATA, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', name));
  } else {
    candidates.push('/opt/homebrew/bin/claude', '/usr/local/bin/claude', '/usr/bin/claude');
    candidates.push(...await versionedCli(path.join(home, '.nvm', 'versions', 'node'), /^v\d+\.\d+\.\d+$/, 'bin', name));
  }
  for (const file of preferStandalone ? candidates.concat(desktop) : desktop.concat(candidates)) {
    if (await executable(file)) return file;
  }
  return null;
}

async function readCatalog(resourceRoot) {
  const catalog = JSON.parse(await fs.readFile(path.join(resourceRoot, '.claude-plugin/marketplace.json'), 'utf8'));
  if (catalog.name !== NAME || catalog.plugins?.length !== 1 || catalog.plugins[0].name !== 'co2'
    || catalog.plugins[0].source !== './plugins/claude-code') throw fail();
  return catalog;
}

async function prepareMarketplace(resourceRoot, marketplace, runtimeDir, nodePath) {
  const catalog = await readCatalog(resourceRoot);
  const files = await bundledPluginFiles(resourceRoot, SOURCE);
  const mcp = JSON.parse(files.get('.mcp.json'));
  mcp.mcpServers.co2.command = nodePath;
  mcp.mcpServers.co2.env = { ...mcp.mcpServers.co2.env, CO2_RUNTIME_DIR: runtimeDir };
  files.set('.mcp.json', json(mcp));
  const hooks = JSON.parse(files.get('hooks/hooks.json'));
  for (const event of Object.values(hooks.hooks)) {
    for (const group of event) for (const hook of group.hooks) {
      const action = /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/server\/co2-hook\.mjs" (permission-request|pre-tool-use)$/.exec(hook.command)?.[1];
      if (!action) throw fail();
      hook.command = nodePath;
      hook.args = ['${CLAUDE_PLUGIN_ROOT}/server/co2-hook.mjs', action];
    }
  }
  files.set('hooks/hooks.json', json(hooks));
  const digest = createHash('sha256');
  for (const [name, bytes] of files) digest.update(name + '\0' + bytes.length + '\0').update(bytes);
  const revision = digest.digest('hex').slice(0, 16);
  const plugin = JSON.parse(files.get('.claude-plugin/plugin.json'));
  if (plugin.name !== 'co2' || !/^\d+\.\d+\.\d+$/.test(plugin.version)) throw fail();
  const version = plugin.version + '-co2.' + revision;
  files.set('.claude-plugin/plugin.json', json({ ...plugin, version }));

  // Publish a whole revision before switching the catalog. Previously running
  // sessions can continue using their revision across app upgrades.
  const payload = path.join(marketplace, revision);
  await ensurePrivateDirectory(marketplace);
  await publishPluginFiles(marketplace, payload, files);
  catalog.plugins[0].source = './' + revision;
  const catalogDir = path.join(marketplace, '.claude-plugin');
  await ensurePrivateDirectory(catalogDir);
  const target = path.join(catalogDir, 'marketplace.json');
  const bytes = json(catalog);
  let current;
  try {
    if (!(await fs.lstat(target)).isFile()) throw fail();
    current = await fs.readFile(target);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!current?.equals(bytes)) {
    const temp = path.join(catalogDir, randomUUID() + '.tmp');
    try {
      await fs.writeFile(temp, bytes, { mode: 0o600, flag: 'wx' });
      await fs.rename(temp, target);
    } finally { await fs.rm(temp, { force: true }); }
  }
  return version;
}

async function registeredDirectory(entry) {
  if (entry?.source !== 'directory' || ![entry.path, entry.installLocation].every(file => typeof file === 'string' && path.isAbsolute(file))) return null;
  const [source, installed] = await Promise.all([entry.path, entry.installLocation].map(file => fs.realpath(file).catch(() => null)));
  return source && installed && path.relative(source, installed) === '' ? source : null;
}

function officialGithub(entry) {
  if (entry?.source === 'github') return entry.repo?.toLowerCase() === 'spacecoder-kafka/codex-co2';
  return entry?.source === 'git' && /^(?:https:\/\/github\.com\/|git@github\.com:)spacecoder-kafka\/codex-co2(?:\.git)?$/i.test(entry.url);
}

async function githubCacheRoot(entry, cacheRoot) {
  // A CLI-provided location only authorizes reads of the expected plugin
  // catalog and payload inside Claude's marketplace cache.
  const expected = path.join(cacheRoot, 'marketplaces', NAME);
  if (typeof entry.installLocation !== 'string' || !path.isAbsolute(entry.installLocation)
    || path.relative(expected, entry.installLocation) !== '') return null;
  const root = await fs.realpath(expected).catch(() => null);
  return root && path.relative(await fs.realpath(cacheRoot), root) === path.join('marketplaces', NAME) ? root : null;
}

async function matchesReviewedMarketplace(root, resourceRoot) {
  if (!root) return false;
  const catalog = path.join(root, '.claude-plugin/marketplace.json');
  if (await fs.realpath(catalog).catch(() => null) !== catalog) return false;
  const expected = await fs.readFile(path.join(resourceRoot, '.claude-plugin/marketplace.json'));
  const info = await fs.lstat(catalog);
  if (!info.isFile() || info.size !== expected.length || !(await fs.readFile(catalog)).equals(expected)) return false;
  const pluginRoot = path.join(root, SOURCE);
  if (path.relative(root, await fs.realpath(pluginRoot).catch(() => root)) !== path.join('plugins', 'claude-code')) return false;
  return matchesPayload(pluginRoot, await bundledPluginFiles(resourceRoot, SOURCE));
}

export async function ensureClaudeCodePlugin({ resourceRoot, runtimeDir, signal, home = os.homedir(), env = process.env,
  cliPath, execute = runFile, nodePath = process.execPath, localBuild } = {}) {
  try {
    signal?.throwIfAborted();
    if (![resourceRoot, runtimeDir, home, nodePath].every(file => typeof file === 'string' && path.isAbsolute(file))) throw fail();
    cliPath ??= await findClaudeCli(home, env);
    if (!cliPath) return { status: 'missing' };
    if (!path.isAbsolute(cliPath)) throw fail();
    await ensurePrivateDirectory(runtimeDir);
    const privateRoot = await fs.realpath(runtimeDir);
    const marketplace = path.join(privateRoot, 'claude-code-marketplace');
    const options = { cwd: privateRoot, windowsHide: true, timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
      encoding: 'utf8', signal, env: { ...env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', GIT_ALLOW_PROTOCOL: 'file' } };
    const call = (...args) => execute(cliPath, ['plugin', ...args], options);
    async function listing(...args) {
      const entries = JSON.parse((await call(...args, '--json')).stdout);
      if (!Array.isArray(entries) || entries.some(row => !row || typeof row !== 'object')) throw fail();
      return entries;
    }
    const readMarket = async () => (await listing('marketplace', 'list')).find(entry => entry.name === NAME);
    const readPlugin = async () => (await listing('list')).find(entry => entry.id === ID && ['user', 'managed'].includes(entry.scope));
    let market = await readMarket();
    let directory = await registeredDirectory(market);
    let installed = await readPlugin();
    if (installed && typeof installed.enabled !== 'boolean') throw fail();
    if (installed?.enabled === false) return { status: 'disabled' };
    const foreign = market ? directory !== marketplace : Boolean(installed);
    const replace = foreign && installed?.scope !== 'managed' && (localBuild ?? await isLocalBuild(resourceRoot));
    if (replace) {
      // A local build replaces any other codex-co2 registration (an older dist
      // directory, a checkout or GitHub). Removing the marketplace uninstalls
      // its plugin; a remaining install is updated from this build below.
      if (market) await call('marketplace', 'remove', NAME);
      if (await readMarket()) throw fail();
      market = directory = undefined;
      installed = await readPlugin();
      if (installed && (installed.enabled !== true || installed.scope === 'managed')) throw fail();
    }
    if (market && directory !== marketplace) {
      const github = officialGithub(market);
      if (!github && !await matchesReviewedMarketplace(directory, resourceRoot)) return { status: 'conflict' };
      const manifest = JSON.parse(await fs.readFile(path.join(resourceRoot, SOURCE, '.claude-plugin/plugin.json'), 'utf8'));
      if (typeof installed?.version === 'string' && /^\d+\.\d+\.\d+$/.test(installed.version)
        && installed.version.localeCompare(manifest.version, 'en', { numeric: true }) >= 0) return { status: 'ready' };
      const cache = env.CLAUDE_CODE_PLUGIN_CACHE_DIR || path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'plugins');
      if (installed?.scope === 'managed' || github && (!path.isAbsolute(cache)
        || !await matchesReviewedMarketplace(await githubCacheRoot(market, cache), resourceRoot))) return { status: 'manual' };
      // Keep the owner's existing registration. The cached marketplace and
      // payload match this release byte for byte and git may access files only.
      await call(installed ? 'update' : 'install', ID, '--scope', 'user');
      const verified = await readPlugin();
      const after = await readMarket();
      if (!verified?.enabled || verified.version !== manifest.version || (github ? !officialGithub(after) : await registeredDirectory(after) !== directory)) throw fail();
      return { status: installed ? 'updated' : 'installed' };
    }
    if (!market && installed && !replace) return { status: 'conflict' };
    const version = await prepareMarketplace(resourceRoot, marketplace, runtimeDir, nodePath);
    if (!market) {
      await call('marketplace', 'add', marketplace);
      if (await registeredDirectory(await readMarket()) !== marketplace) return { status: 'conflict' };
    }
    if (installed?.version === version) return { status: 'ready' };
    if (installed?.scope === 'managed') return { status: 'conflict' };
    await call(installed ? 'update' : 'install', ID, '--scope', 'user');
    const verified = await readPlugin();
    if (verified?.version !== version || verified.enabled !== true || await registeredDirectory(await readMarket()) !== marketplace) throw fail();
    return { status: installed || replace ? 'updated' : 'installed' };
  } catch {
    signal?.throwIfAborted();
    throw fail();
  }
}
