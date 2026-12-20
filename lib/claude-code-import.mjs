import os from 'node:os';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { findClaudeCli } from './claude-plugin-install.mjs';
import { claudeDesktopSessionDirs, desktopReceivedImport } from './claude-code-sessions.mjs';
import { assertPrivateFile, assertProtectedPath, createPrivateDirectory, platformBridgePath, writePrivateFile } from './platform.mjs';
import { protocolError } from './host-protocol.mjs';

export const CLAUDE_IMPORT = Object.freeze({ id: 'claude-code', name: 'Claude Code', level: 'partial',
  note: '本机接收插件仅新建独立项目，需兼容的本地记录格式和 Claude Desktop 的 Code 模式' });

const execute = promisify(execFile);
const unavailable = () => Object.assign(protocolError('import_unavailable'), { outcome: 'notSubmitted' });
const projectName = cwd => cwd.replace(/[^A-Za-z0-9]/g, '-');

async function runClaude(file, args, options) {
  if (args[0] === '--version') return execute(file, args, options);
  // --desktop refuses redirected output. Use a terminal with no user input
  // and no transcript log. Never send prompt text or invoke a shell string.
  if (process.platform === 'win32') {
    return execute(platformBridgePath(), ['--co2-platform', 'claude-resume', file, args[2]], options);
  }
  if (process.platform !== 'darwin') throw unavailable();
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/script', ['-q', '/dev/null', file, ...args],
      { ...options, stdio: 'ignore', killSignal: 'SIGKILL' });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve({ stdout: '' }) : reject(unavailable()));
  });
}

function cliEnvironment(home, env) {
  const result = { HOME: home, USERPROFILE: home, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    PATH: process.platform === 'win32' ? path.join(env.SystemRoot ?? env.SYSTEMROOT, 'System32') : '/usr/bin:/bin:/usr/sbin:/sbin' };
  for (const name of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'TMPDIR', 'CLAUDE_CONFIG_DIR']) {
    if (env[name]) result[name] = env[name];
  }
  return result;
}

// Claude's on-disk format is version-dependent. Only write the subset for
// local text messages, with new ids and a single, unbranched parent chain.
// Never synthesize a tool call, a queued prompt, a peer or an automation.
function transcript({ messages, title }, { sessionId, cwd }, version) {
  const first = Date.now() - messages.length;
  let parentUuid = null;
  const entries = messages.map(({ role, text }, i) => {
    const content = [{ type: 'text', text }];
    const message = role === 'user' ? { role, content } : {
      id: 'msg_' + randomUUID().replaceAll('-', ''), type: 'message', role, model: 'co2-import', content,
      stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 },
    };
    const entry = { parentUuid, isSidechain: false, userType: 'external', cwd, sessionId, version,
      uuid: randomUUID(), type: role, timestamp: new Date(first + i).toISOString(), message };
    parentUuid = entry.uuid;
    return JSON.stringify(entry);
  });
  entries.push(JSON.stringify({ type: 'custom-title', sessionId, customTitle: title }));
  return Buffer.from(entries.join('\n') + '\n');
}

export function claudeImportHandlers(runtimeDir, local = {}) {
  const { home = os.homedir(), env = process.env, run = runClaude, desktopDirs = claudeDesktopSessionDirs({ home, env }),
    desktopInstalled = env.CO2_RECEIVER_CLAUDE_APP === '1', waitMs = 12000 } = local;
  const config = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const projects = path.join(config, 'projects');
  const base = path.join(runtimeDir, 'imported-projects');
  let cli, version, created;
  const launch = async (file, args, cwd) => {
    const result = await run(file, args, { cwd, env: cliEnvironment(home, env), windowsHide: true,
      timeout: args[0] === '--version' ? 4000 : 15000, maxBuffer: 16384 });
    return result.stdout;
  };

  return {
    async importStatus() {
      try {
        if (!desktopInstalled || !path.isAbsolute(config) || !path.isAbsolute(runtimeDir)) return false;
        // A URL handler and standalone CLI also exist on machines which
        // have never initialized Code mode. Check the catalog directory
        // itself, without listing any sessions or inspecting a login.
        const initialized = await Promise.all(desktopDirs.map(async dir => {
          try {
            await assertProtectedPath(dir, { directory: true });
            await fs.access(dir, fs.constants.R_OK | fs.constants.W_OK);
            return true;
          } catch { return false; }
        }));
        if (!initialized.some(Boolean)) return false;
        if (process.platform === 'darwin') await fs.access('/usr/bin/script', fs.constants.X_OK);
        // Longer project names use an internal, version-dependent hash.
        const root = await fs.realpath(runtimeDir);
        if (projectName(path.join(root, 'imported-projects', randomUUID())).length > 200) return false;
        for (const dir of [config, projects]) {
          await assertProtectedPath(dir, { directory: true, privateAccess: process.platform === 'win32' });
        }
        await fs.access(projects, fs.constants.W_OK);
        const file = local.cli ?? await findClaudeCli(home, env, { preferStandalone: true });
        if (!file || !path.isAbsolute(file) || (cli && file !== cli)) return false;
        const result = (await launch(file, ['--version'], root)).trim();
        const match = /^(2\.1\.(\d+)) \(Claude Code\)$/.exec(result);
        // A packaged x64 worker may run under emulation on Windows ARM64.
        const minimum = process.platform === 'win32' && os.machine() === 'arm64' ? 334 : 285;
        if (!match || Number(match[2]) < minimum || (version && match[1] !== version)) return false;
        cli = file;
        version = match[1];
        return true;
      } catch { return false; }
    },
    async importSession(input) {
      if (!cli || created) throw unavailable();
      const { importId } = input;
      const workspace = path.join(base, importId);
      let submitted = false;
      try {
        await assertProtectedPath(base, { directory: true, privateAccess: true });
        await assertProtectedPath(workspace, { directory: true, privateAccess: true });
        const cwd = await fs.realpath(workspace);
        const encoded = projectName(cwd);
        if (encoded.length > 200 || path.basename(cwd) !== importId) throw unavailable();
        // Never search for, read, chmod, replace or append to an existing
        // project or conversation. mkdir and file creation are exclusive.
        const directory = path.join(projects, encoded);
        await createPrivateDirectory(directory);
        const sessionId = randomUUID();
        const file = path.join(directory, sessionId + '.jsonl');
        const bytes = transcript(input, { sessionId, cwd }, version);
        submitted = true;
        await writePrivateFile(file, bytes);
        const stat = await assertPrivateFile(file);
        if (stat.size !== bytes.length || stat.nlink !== 1) throw protocolError('import_unknown');
        created = { importId, sessionId, cwd, since: Date.now() };
        return { importId, sessionId };
      } catch (error) {
        throw Object.assign(error, { outcome: submitted ? 'unknown' : 'notSubmitted' });
      }
    },
    async revealImported({ importId, sessionId }) {
      if (created?.importId !== importId || created.sessionId !== sessionId) return false;
      try {
        if (created.launched && await desktopReceivedImport(desktopDirs, created)) return true;
        // The only navigation command takes the locally generated UUID.
        // A CLI exit code alone is not a Desktop acknowledgement.
        await launch(cli, ['--desktop', '--resume', sessionId], created.cwd);
        created.launched = true;
        const deadline = Date.now() + waitMs;
        do {
          if (await desktopReceivedImport(desktopDirs, created)) return true;
          if (Date.now() >= deadline) return false;
          await delay(400);
        } while (true);
      } catch { return false; }
    },
  };
}
