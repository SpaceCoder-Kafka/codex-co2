import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findClaudeCli } from './claude-plugin-install.mjs';
import { UUID, protocolError } from './host-protocol.mjs';

const worker = fileURLToPath(import.meta.url);
const execute = promisify(execFile);
const unavailable = () => Object.assign(protocolError('fork_unavailable'), { outcome: 'notSubmitted' });

// Run the vendor's local session API with just the selected registry's
// configuration directory. No query(), prompts, inherited session tokens,
// SDK binary or model process. Keep errors and transcripts out of stdout.
if (process.argv[1] === worker) {
  try {
    const id = process.argv[2];
    if (!UUID.test(id) || !path.isAbsolute(process.env.CLAUDE_CONFIG_DIR ?? '')) throw unavailable();
    const { forkSession } = await import('@anthropic-ai/claude-agent-sdk');
    const { sessionId } = await forkSession(id, { dir: process.cwd() });
    if (!UUID.test(sessionId) || sessionId.toLowerCase() === id.toLowerCase()) throw unavailable();
    process.stdout.write(sessionId);
  } catch { process.exitCode = 1; }
}

export function createClaudeFork({ home = os.homedir(), env = process.env, resolveCli = findClaudeCli, run = execute } = {}) {
  // Use the installed Claude CLI, never an executable from the project.
  const environment = { HOME: home, USERPROFILE: home, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    PATH: process.platform === 'win32' ? path.join(env.SystemRoot ?? env.SYSTEMROOT, 'System32') : '/usr/bin:/bin:/usr/sbin:/sbin' };
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'TMPDIR']) {
    if (env[key]) environment[key] = env[key];
  }
  let cli;
  return {
    async available() {
      try {
        const file = await resolveCli(home, env, { preferStandalone: true });
        if (!file || !path.isAbsolute(file)) return false;
        if (file !== cli) {
          const { stdout } = await run(file, ['--help'], { cwd: home, env: environment, windowsHide: true, timeout: 4500, maxBuffer: 131072 });
          if (!/--bg\b/.test(stdout) || !/--resume\b/.test(stdout) || !/--fork-session\b/.test(stdout)) return false;
          cli = file;
        }
        return true;
      } catch { return false; }
    },
    async create(session, canContinue) {
      const { cwd, configDir, sessionId } = session;
      if (!cli || !UUID.test(sessionId) || !path.isAbsolute(cwd) || !path.isAbsolute(configDir) || !canContinue()) throw unavailable();
      const options = { cwd, env: { ...environment, CLAUDE_CONFIG_DIR: configDir }, timeout: 15000, windowsHide: true, maxBuffer: 65536 };
      const { stdout } = await run(process.execPath, [worker, sessionId], options);
      const child = stdout.trim();
      if (!UUID.test(child) || child.toLowerCase() === sessionId.toLowerCase()) throw protocolError('fork_unconfirmed');
      // A saved fork must survive a CLI launch failure. The manager holds its
      // ID as a candidate until its own live plugin/socket and history verify.
      if (canContinue()) await run(cli, ['--bg', '--resume', child], options).catch(() => {});
      return child;
    },
  };
}
