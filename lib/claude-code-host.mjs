import path from 'node:path';
import { createClaudeCodeProvider } from './claude-code-provider.mjs';
import { claudeConfigDirs } from './claude-code-sessions.mjs';

// Runs inside a Claude Code session, in the co2 plugin's MCP server process.
// Claude Code gives that process the session ID, its cross-session socket and
// token, and the plugin's private data folder. The provider connects to the
// local Co² only if Co² is running; otherwise it waits quietly.

export const approvalDirOf = env => env.CLAUDE_PLUGIN_DATA ? path.join(env.CLAUDE_PLUGIN_DATA, 'approval') : null;

export function startSessionHost(env = process.env, { log = () => {} } = {}) {
  const sessionId = env.CLAUDE_CODE_SESSION_ID;
  if (!sessionId || env.CO2_HOST === 'off') return null;
  const provider = createClaudeCodeProvider({ mode: 'session', ownSession: sessionId,
    ownSocket: env.CLAUDE_CODE_MESSAGING_SOCKET, ownToken: env.CLAUDE_CODE_MESSAGING_TOKEN,
    approvalDir: approvalDirOf(env), dirs: claudeConfigDirs({ env }) });
  provider.on('connected', () => log('Co² connected'));
  return provider.start();
}
