// Copies the Agent client modules into the Claude Code, Codex and Harness plugins.
// Each installs a plugin directory on its own, so the server must not import
// files outside it. `--check` fails when a copy differs from lib/.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const AGENT_PLUGIN_MODULES = ['agent-mcp.mjs', 'agent-client.mjs', 'message-pages.mjs', 'agent-connection-protection.mjs', 'e2ee.mjs', 'e2ee-protocol.mjs', 'lan-network.mjs'];
// The Claude Code plugin also hosts this session for the local Co² (co2-host/1).
export const HOST_PLUGIN_MODULES = ['host-protocol.mjs', 'host-provider-sdk.mjs', 'claude-code-provider.mjs', 'claude-code-transcript.mjs', 'claude-code-images.mjs',
  'claude-code-sessions.mjs', 'claude-code-host.mjs', 'claude-code-hook.mjs', 'user-presentation.mjs', 'guest-uploads.mjs'];
export const PLUGIN_COPIES = { 'plugins/claude-code/server': [...AGENT_PLUGIN_MODULES, ...HOST_PLUGIN_MODULES], 'plugins/codex-agent/server': AGENT_PLUGIN_MODULES,
  'plugins/deepseek-harness/server': [...AGENT_PLUGIN_MODULES, 'host-protocol.mjs', 'host-provider-sdk.mjs', 'deepseek-provider.mjs', 'deepseek-import.mjs', 'guest-uploads.mjs'] };
export const AGENT_PLUGIN_SERVERS = Object.keys(PLUGIN_COPIES);
export const AGENT_PLUGIN_SERVER = AGENT_PLUGIN_SERVERS[0];

export function agentPluginDrift(base = root) {
  return AGENT_PLUGIN_SERVERS.flatMap(server => PLUGIN_COPIES[server].filter(name => {
    const source = fs.readFileSync(path.join(base, 'lib', name));
    const copy = path.join(base, server, name);
    return !fs.existsSync(copy) || !source.equals(fs.readFileSync(copy));
  }).map(name => `${server}/${name}`));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const drift = agentPluginDrift();
  if (process.argv.includes('--check')) {
    if (drift.length) { console.error('Agent plugin copies are out of date: ' + drift.join(', ') + '. Run npm run agent-plugin:sync.'); process.exit(1); }
    console.log('Agent plugin copies match lib/.');
  } else {
    for (const server of AGENT_PLUGIN_SERVERS) {
      for (const name of PLUGIN_COPIES[server]) fs.copyFileSync(path.join(root, 'lib', name), path.join(root, server, name));
    }
    console.log('Copied plugin modules into ' + AGENT_PLUGIN_SERVERS.join(' and ') + '.');
  }
}
