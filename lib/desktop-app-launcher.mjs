import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { bundledPluginFiles, isLocalBuild, publishPluginFiles } from './bundled-plugin-files.mjs';
import { describePluginError } from './plugin-diagnostics.mjs';
import { assertPrivateFile, ensurePrivateDirectory, platformBridgePath, writePrivateFile } from './platform.mjs';

const run = promisify(execFile);
const hash = value => createHash('sha256').update(value).digest('hex');
const fail = (message, code = 'DESKTOP_BRIDGE_OPERATION_FAILED') => Object.assign(new Error(message), { safeMessage: message, code });
const THREAD_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const prepares = new Map(), registrations = new Map(), agentInstalls = new Map();

// The manager and the host bridge may start concurrently for one runtime.
// Share in-flight work, then check the actual CLI state again on a later retry.
function whilePending(tasks, key, start) {
  if (!tasks.has(key)) tasks.set(key, Promise.resolve().then(start).finally(() => tasks.delete(key)));
  return tasks.get(key);
}

async function replacePrivateFile(file, content) {
  const before = await fs.lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  if (before) await assertPrivateFile(file, before);
  if (before && (await fs.readFile(file)).equals(Buffer.from(content))) return;
  const temporary = path.join(path.dirname(file), `.bridge-${randomUUID()}.tmp`);
  await writePrivateFile(temporary, content);
  try {
    const current = await fs.lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    if (Boolean(current) !== Boolean(before) || current && (current.ino !== before.ino || current.dev !== before.dev
      || current.mtimeMs !== before.mtimeMs || current.size !== before.size)) throw fail('Co² 桥接文件在安装时发生变化，请重新连接。');
    await fs.rename(temporary, file);
  } finally { await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

export async function installedDesktopExecutables(appPath = '/Applications/ChatGPT.app') {
  if (process.platform !== 'darwin' || !path.isAbsolute(appPath)) throw fail('此版本的自动桥接仅支持 macOS。');
  const root = await fs.realpath(appPath);
  const locate = async relative => {
    const file = await fs.realpath(path.join(root, relative));
    if (!file.startsWith(root + path.sep) || !(await fs.stat(file)).isFile()) throw fail('官方 Desktop 运行组件不可用。');
    return file;
  };
  return {
    cliPath: await locate('Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'),
    nodePath: await locate('Contents/Resources/cua_node/bin/node'),
  };
}

export async function installedWindowsDesktopCli({ requireRunning = false, signal } = {}) {
  const executable = platformBridgePath();
  const args = ['--co2-platform', 'desktop-package', requireRunning ? 'running' : 'installed'];
  const options = { windowsHide: true, timeout: 30000, maxBuffer: 16384, signal };
  let result;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { stdout } = await run(executable, args, options);
      result = JSON.parse(stdout);
      break;
    } catch (error) {
      signal?.throwIfAborted();
      if (!error.killed) break;
      if (attempt === 1) throw fail('Windows 查询官方 Codex 安装信息超时，请重试。');
    }
  }
  if (requireRunning && result?.ok === true && result.status === 'not-running') {
    throw fail('请在当前 Windows 用户下打开官方 Codex，然后在 Co² 中重新连接。');
  }
  const installed = result?.ok === true && result.status === 'found' && typeof result.root === 'string' ? result.root : '';
  if (path.isAbsolute(installed ?? '')) {
    const root = await fs.realpath(installed);
    for (const relative of ['app/resources/codex.exe', 'resources/codex.exe']) {
      const file = await fs.realpath(path.join(root, relative)).catch(() => null);
      if (file && await isPackageFile(root, file)) return file;
    }
  }
  throw fail('找不到兼容的官方 Codex Desktop。请确认 Microsoft Store 版已安装并打开过一次。');
}

async function isPackageFile(root, file) {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
    && (await fs.stat(file)).isFile();
}

async function installedWindowsDesktopExecutables(signal, requireRunning = true) {
  const cliPath = await installedWindowsDesktopCli({ requireRunning, signal });
  const resources = path.dirname(cliPath);
  const nodePath = await fs.realpath(path.join(resources, 'cua_node', 'bin', 'node.exe')).catch(() => null);
  if (!nodePath || !await isPackageFile(resources, nodePath)) throw fail('官方 Codex Desktop 的插件运行组件不可用。');
  return { cliPath, nodePath };
}

function sameInstalledPath(actual, expected) {
  if (process.platform !== 'win32') return actual === expected;
  return typeof actual === 'string' && path.isAbsolute(actual)
    && path.relative(path.toNamespacedPath(expected), path.toNamespacedPath(actual)) === '';
}

// The manager checks the guest plugin independently of the host connection.
// Only resolve the installed package. Neither platform needs to open Desktop.
export function ensureCodexAgentPlugin(options) {
  return whilePending(agentInstalls, options.runtimeDir, async () => {
    const { signal } = options;
    signal?.throwIfAborted();
    let executables = options.executables;
    try {
      executables ??= process.platform === 'win32'
        ? await installedWindowsDesktopExecutables(signal, false) : await installedDesktopExecutables(options.appPath);
    } catch {
      signal?.throwIfAborted();
      return { status: 'unavailable' };
    }
    const launcher = await createDesktopAppLauncher({ ...options, executables });
    return launcher.installAgent();
  });
}

// Register the bundled plugins in the official CLI's local marketplace. Desktop
// owns installation and updates, so the running plugin manager sees them.
export async function createDesktopAppLauncher({ runtimeDir, resourceRoot, appPath, execute = run, signal, installWaitMs = 30000,
  executables, openUrl, localBuild, codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex') }) {
  const windows = process.platform === 'win32';
  const { cliPath, nodePath } = executables ?? (windows
    ? await installedWindowsDesktopExecutables(signal)
    : await installedDesktopExecutables(appPath));
  openUrl ??= (url, { background = false } = {}) => {
    if (windows) throw fail('无法使用 Windows 管理窗口打开官方 Codex。');
    return execute('/usr/bin/open', background ? ['-g', url] : [url], { timeout: 10000, maxBuffer: 16384 });
  };
  if (![runtimeDir, resourceRoot, cliPath, nodePath].every(path.isAbsolute)) throw new Error('Absolute bridge paths required');
  const source = await fs.readFile(path.join(resourceRoot, 'plugins/co2-desktop-bridge/server.mjs'));
  const runtimeId = hash(runtimeDir).slice(0, 12);
  const marketplaceName = `codex-co2-local-${runtimeId}`;
  const stepFailure = (operation, cause, message, code) =>
    describePluginError(fail(message, code), operation, cause, marketplaceName);
  // Desktop merges MCP servers by name across installed marketplaces. Different
  // Co² runtimes must not hide one another's App entrypoint in that catalog.
  const serverName = `co2_desktop_bridge_${runtimeId}`;
  const mcpManifest = { mcpServers: { [serverName]: {
    command: nodePath, args: ['./server.mjs'], cwd: '.',
    env_vars: ['CODEX_APP_TOOLS_PIPE_PATH', 'CODEX_APP_TOOLS_CALLER_HOST_ID'],
    env: { CO2_BRIDGE_RUNTIME_DIR: runtimeDir, ...(windows ? { CO2_BRIDGE_PLATFORM: platformBridgePath() } : {}) },
    // Windows can take longer to launch the bundled Node runtime during Desktop startup.
    startup_timeout_sec: windows ? 45 : 10, tool_timeout_sec: 30,
  } } };
  // Manifest changes must get a fresh plugin cache version, even when the
  // JavaScript bytes are unchanged (for example an official runtime relocation).
  const version = `0.1.0-${hash(Buffer.concat([source, Buffer.from(JSON.stringify(mcpManifest))])).slice(0, 12)}`;
  const pluginName = 'co2-desktop-bridge';
  const pluginId = `${pluginName}@${marketplaceName}`;
  const marketplace = path.join(runtimeDir, 'desktop-app-plugin');
  const plugin = path.join(marketplace, 'plugins', pluginName);
  const link = `codex://plugins/${encodeURIComponent(pluginId)}/app/start_bridge`;
  let installing;
  const json = value => JSON.stringify(value, null, 2) + '\n';
  const marketEntry = (name, relativePath) => ({ name, source: { source: 'local', path: relativePath },
    policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Developer Tools' });
  async function prepareAgent() {
    const files = await bundledPluginFiles(resourceRoot, 'plugins/codex-agent/');
    const mcp = JSON.parse(files.get('.mcp.json'));
    mcp.mcpServers.co2.command = nodePath;
    files.set('.mcp.json', Buffer.from(json(mcp)));
    // Publish each revision atomically. A previous registration can remain in
    // use until all files from the current application have been written.
    const digest = createHash('sha256');
    for (const [name, bytes] of files) digest.update(name + '\0' + bytes.length + '\0').update(bytes);
    const revision = digest.digest('hex').slice(0, 16);
    const manifest = JSON.parse(files.get('.codex-plugin/plugin.json'));
    if (manifest.name !== 'co2-agent' || !/^\d+\.\d+\.\d+$/.test(manifest.version)) throw new Error('Invalid bundled Codex Agent manifest');
    const version = manifest.version + '-co2.' + revision;
    files.set('.codex-plugin/plugin.json', Buffer.from(json({ ...manifest, version })));
    const relative = './plugins/co2-agent-' + revision;
    await publishPluginFiles(marketplace, path.join(marketplace, relative), files);
    return { entry: marketEntry(manifest.name, relative), version };
  }
  async function publishMarketplace() {
    for (const directory of [runtimeDir, marketplace, path.join(marketplace, '.agents'), path.join(marketplace, '.agents/plugins'),
      path.join(marketplace, 'plugins'), plugin, path.join(plugin, '.codex-plugin')]) {
      await ensurePrivateDirectory(directory);
    }
    await replacePrivateFile(path.join(plugin, 'server.mjs'), source);
    await replacePrivateFile(path.join(plugin, '.codex-plugin/plugin.json'), json({ name: pluginName, version,
      description: 'Connect the local Codex Co² manager to explicitly selected Desktop conversations.', mcpServers: './.mcp.json' }));
    await replacePrivateFile(path.join(plugin, '.mcp.json'), json(mcpManifest));
    const entries = [marketEntry(pluginName, './plugins/' + pluginName)];
    let agent, agentError;
    try { agent = await prepareAgent(); entries.push(agent.entry); }
    catch (error) { agentError = error; } // The host bridge can operate independently.
    await replacePrivateFile(path.join(marketplace, '.agents/plugins/marketplace.json'), json({ name: marketplaceName,
      interface: { displayName: 'Codex Co²' }, plugins: entries }));
    return { agent, agentError };
  }
  async function prepare({ bridgeRequired = false } = {}) {
    try {
      const { agent, agentError } = await whilePending(prepares, marketplace, publishMarketplace);
      if (agentError && !bridgeRequired) throw agentError;
      return agent;
    } catch (error) {
      throw stepFailure('marketplace-prepare', error, '无法准备 Co² 本地插件市场，请检查运行目录。');
    }
  }
  const options = { timeout: windows ? 30000 : 10000, maxBuffer: 65536, windowsHide: true, signal };
  async function installedVersion() {
    let matches;
    try {
      const listing = await execute(cliPath, ['plugin', 'list', '--marketplace', marketplaceName, '--json'], options);
      matches = JSON.parse(listing.stdout).installed.filter(entry => entry.pluginId === pluginId && entry.installed === true);
    } catch (error) { throw stepFailure('plugin-list', error, '无法查询 Co² 本地桥接插件，请检查 Codex 的插件管理。'); }
    if (matches.length > 1) throw fail('无法核实 Co² 桥接插件的本地来源。', 'DESKTOP_BRIDGE_SOURCE_CONFLICT');
    const current = matches[0];
    if (current?.enabled === false) throw Object.assign(fail('Co² 桥接插件已停用。请在 Codex 的插件管理中启用。若 Co² 仍未连接，点「重试」。'), { code: 'DESKTOP_BRIDGE_DISABLED' });
    if (!current) return null;
    if (current.enabled !== true || current.source?.source !== 'local' || !sameInstalledPath(current.source.path, plugin)
      || current.marketplaceSource?.sourceType !== 'local' || !sameInstalledPath(current.marketplaceSource.source, marketplace)
      || current.name !== undefined && current.name !== pluginName
      || current.marketplaceName !== undefined && current.marketplaceName !== marketplaceName
      || typeof current.version !== 'string' || !current.version)
      throw fail('无法核实 Co² 桥接插件的本地来源。', 'DESKTOP_BRIDGE_SOURCE_CONFLICT');
    return current.version;
  }
  async function verifyOrRegisterMarketplace() {
    let operation = 'marketplace-list';
    try {
      const listing = await execute(cliPath, ['plugin', 'marketplace', 'list', '--json'], options);
      const matches = JSON.parse(listing.stdout).marketplaces.filter(entry => entry.name === marketplaceName);
      if (matches.length) {
        const [registered] = matches;
        let origin = registered.marketplaceSource;
        if (matches.length === 1 && sameInstalledPath(registered.root, marketplace) && !Object.hasOwn(registered, 'marketplaceSource')) {
          // Windows Store CLI can omit the origin in the marketplace summary.
          // Its scoped plugin rows still identify both the marketplace and payload.
          operation = 'plugin-list';
          const scoped = await execute(cliPath, ['plugin', 'list', '--marketplace', marketplaceName, '--available', '--json'], options);
          const { installed, available } = JSON.parse(scoped.stdout);
          const bridges = [...installed, ...available].filter(row => row.pluginId === pluginId);
          const bridge = bridges[0];
          if (bridges.length === 1 && bridge.name === pluginName && bridge.marketplaceName === marketplaceName
            && bridge.source?.source === 'local' && sameInstalledPath(bridge.source.path, plugin)) origin = bridge.marketplaceSource;
        }
        if (matches.length !== 1 || !sameInstalledPath(registered.root, marketplace) || origin?.sourceType !== 'local'
          || !sameInstalledPath(origin.source, marketplace)) {
          throw Object.assign(fail('无法核实 Co² 插件市场的本地来源。'), { code: 'MARKETPLACE_CONFLICT' });
        }
        return;
      }
      operation = 'marketplace-add';
      const { stdout } = await execute(cliPath, ['plugin', 'marketplace', 'add', marketplace, '--json'], options);
      const result = JSON.parse(stdout);
      if (result.marketplaceName !== marketplaceName || !sameInstalledPath(result.installedRoot, marketplace)) throw new TypeError('Unexpected marketplace');
    } catch (error) {
      signal?.throwIfAborted();
      if (error.safeMessage) throw error;
      throw stepFailure(operation, error, '无法注册 Co² 本地插件市场，请确认官方 Desktop 支持本地插件后重试。');
    }
  }
  const ensureMarketplace = () => whilePending(registrations, marketplace, verifyOrRegisterMarketplace);
  async function registerPlugins() {
    const agent = await prepare();
    await ensureMarketplace();
    return agent;
  }
  async function installAgent() {
    signal?.throwIfAborted();
    let operation = 'plugin-list';
    try {
      const agent = await registerPlugins();
      const name = agent.entry.name, id = name + '@' + marketplaceName;
      const source = path.join(marketplace, agent.entry.source.path);
      const verified = row => row?.pluginId === id && row.name === name && row.marketplaceName === marketplaceName
        && row.source?.source === 'local' && sameInstalledPath(row.source.path, source)
        && row.marketplaceSource?.sourceType === 'local' && sameInstalledPath(row.marketplaceSource.source, marketplace);
      const list = async (...args) => {
        operation = 'plugin-list';
        const { stdout } = await execute(cliPath, ['plugin', 'list', ...args, '--json'], { ...options, maxBuffer: 4 * 1024 * 1024 });
        return JSON.parse(stdout);
      };
      const matches = row => row.pluginId === id || row.name === name;
      // The unscoped CLI fetches remote catalogs even for its installed list.
      // An explicit local marketplace is queried entirely on this computer.
      const scoped = () => list('--marketplace', marketplaceName, '--available');
      const listing = await scoped();
      const installed = listing.installed.filter(matches);
      operation = 'plugin-cache';
      const cache = path.join(codexHome, 'plugins', 'cache');
      const cached = await fs.readdir(cache, { withFileTypes: true }).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return [];
      });
      // The official CLI caches installed plugins under <market>/<name>.
      // Confirm a same-name candidate (including a remote one) through its
      // marketplace so a stale cache alone never suppresses installation.
      for (const market of cached) {
        if (!market.isDirectory() || market.name === marketplaceName) continue;
        operation = 'plugin-cache';
        const candidate = await fs.lstat(path.join(cache, market.name, name)).catch(error => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        });
        if (candidate?.isDirectory()) {
          const other = await list('--marketplace', market.name);
          installed.push(...other.installed.filter(row => row.marketplaceName === market.name && matches(row)));
        }
      }
      // A local build uninstalls Co² Agent copies from other marketplaces (for
      // example a checkout) and installs its own. A disabled copy stays put.
      const foreign = installed.filter(row => row.marketplaceName !== marketplaceName);
      if (foreign.length && foreign.every(row => row.installed === true && row.enabled === true && row.name === name
        && typeof row.pluginId === 'string' && typeof row.marketplaceName === 'string' && row.pluginId === name + '@' + row.marketplaceName)
        && (localBuild ?? await isLocalBuild(resourceRoot))) {
        for (const row of foreign) {
          signal?.throwIfAborted();
          operation = 'plugin-remove';
          await execute(cliPath, ['plugin', 'remove', row.pluginId, '--json'], options);
          if ((await list('--marketplace', row.marketplaceName)).installed.some(matches)) throw fail('无法卸载其他来源的 Co² Agent 插件，请在 Codex 的插件管理中卸载后重试。');
        }
        installed.splice(0, installed.length, ...installed.filter(row => !foreign.includes(row)));
      }
      operation = 'plugin-list';
      if (installed.length > 1) return { status: 'conflict' };
      const current = installed[0];
      if (current) {
        if (current.installed !== true || typeof current.enabled !== 'boolean') return { status: 'conflict' };
        if (!current.enabled) return { status: 'disabled' };
        if (current.pluginId !== id) return { status: 'external' };
        if (!verified(current)) return { status: 'conflict' };
      }
      const candidates = [...listing.installed, ...listing.available].filter(matches);
      const row = candidates[0];
      if (candidates.length !== 1 || !verified(row) || row.installed !== Boolean(current)) return { status: 'conflict' };
      if (current) {
        if (row.enabled === false) return { status: 'disabled' };
        if (row.enabled !== true || row.version !== current.version) return { status: 'conflict' };
        if (row.version === agent.version) return { status: 'ready' };
      } else if (row.version !== agent.version) return { status: 'conflict' };

      signal?.throwIfAborted();
      operation = 'plugin-add';
      const { stdout } = await execute(cliPath, ['plugin', 'add', id, '--json'], options);
      const receipt = JSON.parse(stdout);
      if (receipt.pluginId !== id || receipt.name !== name || receipt.marketplaceName !== marketplaceName
        || receipt.version !== agent.version) throw fail('Codex 未确认安装随包的 Co² Agent 插件，请重试。');
      const active = (await scoped()).installed.filter(matches);
      if (active.length !== 1 || !verified(active[0]) || active[0].installed !== true || active[0].version !== agent.version)
        throw fail('无法核实 Codex 中已安装的 Co² Agent 插件，请重试。');
      if (active[0].enabled === false) return { status: 'disabled' };
      if (active[0].enabled !== true) throw fail('无法核实 Codex 中 Co² Agent 插件的启用状态，请重试。');
      return { status: 'ready' };
    } catch (error) {
      signal?.throwIfAborted();
      if (error.code === 'MARKETPLACE_CONFLICT') return { status: 'conflict' };
      if (error.safeMessage) throw describePluginError(error, operation, error, marketplaceName);
      throw stepFailure(operation, error, '无法通过官方 Codex CLI 安装或检查 Co² Agent 插件，请重试。');
    }
  }
  async function install() {
    signal?.throwIfAborted();
    await prepare({ bridgeRequired: true });
    signal?.throwIfAborted();
    const previous = await installedVersion();
    signal?.throwIfAborted();
    if (previous === version) return;
    await ensureMarketplace();
    signal?.throwIfAborted();
    if (previous !== null) {
      // An installed local plugin's detail page only opens a view; it does not
      // update the installed cache. Re-add this verified, enabled copy through
      // the official CLI, then require both its receipt and installed state.
      try {
        const current = await installedVersion();
        signal?.throwIfAborted();
        if (current === version) return;
        if (current === null) throw fail('Co² 桥接插件已被卸载，请重试安装。', 'DESKTOP_BRIDGE_UPDATE_FAILED');
        signal?.throwIfAborted();
        const { stdout } = await execute(cliPath, ['plugin', 'add', pluginId, '--json'], options);
        signal?.throwIfAborted();
        const receipt = JSON.parse(stdout);
        if (receipt.pluginId !== pluginId || receipt.name !== pluginName || receipt.marketplaceName !== marketplaceName
          || receipt.version !== version) throw fail('Codex 未确认更新 Co² 桥接插件，请重试。', 'DESKTOP_BRIDGE_UPDATE_FAILED');
        const active = await installedVersion();
        signal?.throwIfAborted();
        if (active !== version) throw fail('Codex 未确认更新 Co² 桥接插件，请重试。', 'DESKTOP_BRIDGE_UPDATE_FAILED');
        return;
      } catch (error) {
        signal?.throwIfAborted();
        if (['DESKTOP_BRIDGE_DISABLED', 'DESKTOP_BRIDGE_SOURCE_CONFLICT', 'DESKTOP_BRIDGE_UPDATE_FAILED'].includes(error.code)) throw error;
        throw stepFailure('plugin-add', error, '无法通过官方 Codex CLI 更新 Co² 桥接插件，请重试。', 'DESKTOP_BRIDGE_UPDATE_FAILED');
      }
    }
    // First installation still belongs to Desktop's confirmation page.
    const detail = new URL(`codex://plugins/${pluginName}`);
    detail.searchParams.set('marketplacePath', path.join(marketplace, '.agents/plugins/marketplace.json'));
    try { await openUrl(detail.href); }
    catch (error) { throw stepFailure('open-plugin-detail', error, '无法打开 Co² 桥接插件安装页。'); }
    const deadline = Date.now() + installWaitMs;
    while (true) {
      signal?.throwIfAborted();
      if (await installedVersion() === version) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw fail('请在 Codex 的桥接插件详情页确认安装或更新。若 Co² 仍未连接，点「重试」。', 'DESKTOP_BRIDGE_INSTALL_PENDING');
      await delay(Math.min(2000, remaining), undefined, { signal });
    }
  }
  const ensureInstalled = () => installing ??= install().finally(() => { installing = null; });
  async function checkInstallation() {
    try {
      const current = await installedVersion();
      return current === version ? 'ready' : current == null ? 'install-required' : 'update-required';
    } catch (error) {
      if (error.code === 'DESKTOP_BRIDGE_DISABLED') return 'disabled';
      throw error;
    }
  }
  async function openBridge() {
    // Desktop reuses an already-open App. A fresh target updates its host
    // context, allowing that same page to request a new bridge connection.
    const target = `/?nonce=${randomUUID()}`;
    try { await openUrl(`${link}?path=${encodeURIComponent(target)}`); }
    catch (error) { throw stepFailure('open-bridge', error, '无法打开 Co² 桥接入口，请在 Codex 中打开本地桥接插件。'); }
  }
  return {
    cliPath, pluginId, link, version, prepare, registerPlugins, installAgent, checkInstallation, ensureInstalled, openBridge,
    isInstalled: async () => await installedVersion() === version,
    async launch() {
      await ensureInstalled();
      await openBridge();
    },
    async openThread(threadId) {
      if (typeof threadId !== 'string' || !THREAD_ID.test(threadId)) throw new Error('Invalid thread ID');
      try { await openUrl(`codex://threads/${threadId}`); }
      catch { throw fail('无法打开 Codex 会话，请确认 Codex 已安装并正在运行后重试。'); }
    },
    async wakeThread(threadId) {
      if (!THREAD_ID.test(threadId ?? '')) throw new Error('Invalid thread ID');
      await openUrl(`codex://threads/wake/${threadId}`, { background: true });
    },
  };
}
