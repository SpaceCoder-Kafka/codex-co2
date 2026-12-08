#!/usr/bin/env node
// For a computer without the Co² App (for example Linux): point Claude Code's
// codex-co2 marketplace at dist/latest/claude-plugin, which every macOS and
// Windows build refreshes, and install or update co2@codex-co2 from it.
// Run once after each build. An earlier codex-co2 registration (an older dist
// directory, a checkout or GitHub) is replaced. Set CLAUDE_BIN to pick the CLI.
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const directory = path.join(root, 'dist/latest/claude-plugin');
const NAME = 'codex-co2', ID = 'co2@codex-co2';
const claude = process.env.CLAUDE_BIN || 'claude';
const call = args => execFileSync(claude, ['plugin', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
const list = args => JSON.parse(call([...args, '--json']));

let manifest;
try { manifest = JSON.parse(await fs.readFile(path.join(directory, 'plugins/claude-code/.claude-plugin/plugin.json'), 'utf8')); }
catch { throw new Error(`No built plugin at ${directory}. Run npm run build:macos or npm run build:windows first.`); }

const market = list(['marketplace', 'list']).find(entry => entry.name === NAME);
const current = market?.source === 'directory' && [market.path, market.installLocation].every(file => file === directory);
if (market && !current) {
  console.log(`Replacing the ${NAME} marketplace (${market.source}: ${market.path ?? market.repo ?? market.url ?? market.installLocation}).`);
  call(['marketplace', 'remove', NAME]);
}
if (!current) call(['marketplace', 'add', directory]);
else call(['marketplace', 'update', NAME]);

const installed = list(['list']).find(entry => entry.id === ID && entry.scope === 'user');
call([installed ? 'update' : 'install', ID, '--scope', 'user']);
const result = list(['list']).find(entry => entry.id === ID && entry.scope === 'user');
if (result?.version !== manifest.version) throw new Error(`Claude Code reports ${ID} ${result?.version ?? 'not installed'}, expected ${manifest.version}.`);
if (result.enabled === false) console.log(`${ID} is installed but disabled. Enable it with: ${claude} plugin enable ${ID}`);
console.log(`${ID} ${manifest.version} from ${directory}. Restart Claude Code sessions to load it.`);
