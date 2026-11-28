import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { assertPrivateFile, ensurePrivateDirectory, platformBridgePath, writePrivateFile } from './platform.mjs';

const run = promisify(execFile);
const hash = value => createHash('sha256').update(value).digest('hex');
const fail = message => Object.assign(new Error(message), { safeMessage: message });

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
  const systemRoot = process.env.SystemRoot;
  if (!path.isAbsolute(systemRoot ?? '')) throw fail('无法定位 Windows 系统组件。');
  const powershell = path.join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  let command = "$p=Get-AppxPackage -Name OpenAI.Codex | Where-Object {$_.PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0'} | Select-Object -First 1; if(!$p){exit 1}; ";
  if (requireRunning) command += "$session=(Get-Process -Id $PID).SessionId; "
    + "$desktop=@('app\\Codex.exe','app\\ChatGPT.exe','Codex.exe','ChatGPT.exe') | ForEach-Object { Join-Path $p.InstallLocation $_ }; "
    + "if(!(Get-Process -Name Codex,ChatGPT -ErrorAction SilentlyContinue | Where-Object {$_.SessionId -eq $session -and $_.Path -in $desktop})){exit 2}; ";
  command += "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); [Console]::Write($p.InstallLocation)";
  const options = { windowsHide: true, timeout: 30000, maxBuffer: 16384, signal };
  const result = await run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], options)
    .catch(error => {
      signal?.throwIfAborted();
      if (requireRunning && error.code === 2) throw fail('请在当前 Windows 用户下打开官方 Codex，然后在 Co² 中重新连接。');
      if (error.killed) throw fail('Windows 查询官方 Codex 安装信息超时，请重试。');
      return null;
    });
  const installed = result?.stdout.trim();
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

async function installedWindowsDesktopExecutables(signal) {
  const cliPath = await installedWindowsDesktopCli({ requireRunning: true, signal });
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

// Installs only the reviewed bridge shipped with Co², using the official CLI's
// local marketplace commands. No registry, downloaded code or shell is involved.
export async function createDesktopAppLauncher({ runtimeDir, resourceRoot, appPath, execute = run, signal, installWaitMs = 30000,
  executables, openUrl }) {
  const windows = process.platform === 'win32';
  const { cliPath, nodePath } = executables ?? (windows
    ? await installedWindowsDesktopExecutables(signal)
    : await installedDesktopExecutables(appPath));
  if (windows && !openUrl) throw fail('无法使用 Windows 管理窗口打开官方 Codex。');
  openUrl ??= (url, { background = false } = {}) =>
    execute('/usr/bin/open', background ? ['-g', url] : [url], { timeout: 10000, maxBuffer: 16384 });
  if (![runtimeDir, resourceRoot, cliPath, nodePath].every(path.isAbsolute)) throw new Error('Absolute bridge paths required');
  const source = await fs.readFile(path.join(resourceRoot, 'plugins/co2-desktop-bridge/server.mjs'));
  const runtimeId = hash(runtimeDir).slice(0, 12);
  const marketplaceName = `codex-co2-local-${runtimeId}`;
  // Desktop merges MCP servers by name across installed marketplaces. Different
  // Co² runtimes must not hide one another's App entrypoint in that catalog.
  const serverName = `co2_desktop_bridge_${runtimeId}`;
  const mcpManifest = { mcpServers: { [serverName]: {
    command: nodePath, args: ['./server.mjs'], cwd: '.',
    env_vars: ['CODEX_APP_TOOLS_PIPE_PATH', 'CODEX_APP_TOOLS_CALLER_HOST_ID'],
    env: { CO2_BRIDGE_RUNTIME_DIR: runtimeDir, ...(windows ? { CO2_BRIDGE_PLATFORM: platformBridgePath() } : {}) },
    startup_timeout_sec: 10, tool_timeout_sec: 30,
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
  async function prepare() {
    for (const directory of [runtimeDir, marketplace, path.join(marketplace, '.agents/plugins'), plugin, path.join(plugin, '.codex-plugin')]) {
      await ensurePrivateDirectory(directory);
    }
    await replacePrivateFile(path.join(plugin, 'server.mjs'), source);
    await replacePrivateFile(path.join(plugin, '.codex-plugin/plugin.json'), json({ name: pluginName, version,
      description: 'Connect the local Codex Co² manager to explicitly selected Desktop conversations.', mcpServers: './.mcp.json' }));
    await replacePrivateFile(path.join(plugin, '.mcp.json'), json(mcpManifest));
    await replacePrivateFile(path.join(marketplace, '.agents/plugins/marketplace.json'), json({ name: marketplaceName,
      interface: { displayName: 'Codex Co² Local Bridge' }, plugins: [{ name: pluginName,
        source: { source: 'local', path: `./plugins/${pluginName}` },
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Developer Tools' }] }));
  }
  const options = { timeout: windows ? 30000 : 10000, maxBuffer: 65536, windowsHide: true, signal };
  async function installedVersion() {
    let current;
    try {
      const listing = await execute(cliPath, ['plugin', 'list', '--marketplace', marketplaceName, '--json'], options);
      current = JSON.parse(listing.stdout).installed.find(entry => entry.pluginId === pluginId && entry.installed === true);
    } catch { throw fail('无法查询 Co² 本地桥接插件，请检查 Codex 的插件管理。'); }
    if (current?.enabled === false) throw fail('Co² 桥接插件已停用。请在 Codex 的插件管理中启用后重新连接。');
    if (!current) return null;
    if (current.enabled !== true || current.source?.source !== 'local' || !sameInstalledPath(current.source.path, plugin)
      || current.marketplaceSource?.sourceType !== 'local' || !sameInstalledPath(current.marketplaceSource.source, marketplace))
      throw fail('无法核实 Co² 桥接插件的本地来源。');
    return current.version;
  }
  async function install() {
    await prepare();
    if (await installedVersion() === version) return;
    // Desktop owns the install so its running plugin manager sees the change.
    // An external CLI installation can leave Desktop showing a stale detail page.
    try {
      const { stdout } = await execute(cliPath, ['plugin', 'marketplace', 'add', marketplace, '--json'], options);
      const result = JSON.parse(stdout);
      if (result.marketplaceName !== marketplaceName || !sameInstalledPath(result.installedRoot, marketplace)) throw new Error('Unexpected marketplace');
    } catch { throw fail('无法注册 Co² 本地桥接插件，请确认官方 Desktop 支持本地插件后重试。'); }
    const detail = new URL(`codex://plugins/${pluginName}`);
    detail.searchParams.set('marketplacePath', path.join(marketplace, '.agents/plugins/marketplace.json'));
    await openUrl(detail.href);
    const deadline = Date.now() + installWaitMs;
    while (true) {
      signal?.throwIfAborted();
      if (await installedVersion() === version) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw fail('请在 Codex 的桥接插件详情页确认安装或更新，然后回 Co² 点「重新连接 Codex」。');
      await delay(Math.min(2000, remaining), undefined, { signal });
    }
  }
  const ensureInstalled = () => installing ??= install().finally(() => { installing = null; });
  async function openBridge() {
    // Desktop reuses an already-open App. A fresh target updates its host
    // context, allowing that same page to request a new bridge connection.
    const target = `/?nonce=${randomUUID()}`;
    try { await openUrl(`${link}?path=${encodeURIComponent(target)}`); }
    catch { throw fail('无法打开 Co² 桥接入口，请在 Codex 中打开本地桥接插件。'); }
  }
  return {
    cliPath, pluginId, link, version, prepare, ensureInstalled, openBridge,
    isInstalled: async () => await installedVersion() === version,
    async launch() {
      await ensureInstalled();
      await openBridge();
    },
    async wakeThread(threadId) {
      if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(threadId ?? '')) throw new Error('Invalid thread ID');
      await openUrl(`codex://threads/wake/${threadId}`, { background: true });
    },
  };
}
