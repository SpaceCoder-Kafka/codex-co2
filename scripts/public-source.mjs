import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const forbiddenPath = /(?:^|\/)(?:\.git|\.coop|node_modules|dist|auth\.json|\.npmrc|\.env(?:\..*)?)(?:\/|$)|\.(?:pem|key|p12|pfx|sqlite(?:-.*)?|db|jsonl|ndjson|har|zip|dmg|exe|msi|pdb|nupkg|log)$/i;
const patterns = [
  ['private key', /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/],
  ['provider credential', /\b(?:sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{24,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16})/],
  ['credential-bearing URL', /https?:\/\/[^\s/:]+:[^\s/@]+@/],
  ['personal absolute path', /\/(?:Users|home)\/[A-Za-z][^\s"'<>]*/],
  ['personal Windows absolute path', /\b[A-Za-z]:[\\/](?:Users|Documents and Settings)[\\/][A-Za-z][^\s"'<>]*/i],
  ['private documentation reference', /codex-co2-\x64oc/],
];

export function scanPublicFile(name, bytes) {
  if (forbiddenPath.test(name)) throw new Error(`Private export path: ${name}`);
  const text = bytes.toString('utf8');
  for (const [label, pattern] of patterns) if (pattern.test(text)) throw new Error(`Public scan: ${label} in ${name}`);
}

const claudeMarketplace = '.claude-plugin/marketplace.json';

// Customize accepts a plugin archive with its own manifest at the root.
// Package the portable source, before the local installer adds machine paths.
export async function writeClaudePluginZip(source, resources, dist) {
  const { zipSync } = await import('fflate');
  const prefix = 'plugins/claude-code/';
  const entries = { LICENSE: source.contents.get('LICENSE') };
  for (const [name, bytes] of source.contents) {
    if (name.startsWith(prefix)) entries[name.slice(prefix.length)] = bytes;
  }
  if (!entries.LICENSE || !entries['.claude-plugin/plugin.json']) throw new Error('Incomplete Claude plugin archive');
  const archive = zipSync(entries, { mtime: new Date(2000, 0, 1) });
  const name = 'co2-claude-plugin.zip';
  await fs.writeFile(path.join(resources, name), archive);
  const download = path.join(dist, name);
  await fs.writeFile(download, archive);
  await fs.writeFile(download + '.sha256', hash(archive) + '  ' + name + '\n');
  await fs.writeFile(download + '.source.json', JSON.stringify({ sourceSHA256: source.sha256, files: source.files }, null, 2) + '\n');
}

// Every build refreshes one portable marketplace at dist/latest/claude-plugin.
// Machines without the Co² App (for example Linux) register it once and run
// npm run claude-plugin:latest after each build. Claude Code caches plugins by
// version, so the version carries a digest of the plugin payload.
export async function writeLatestClaudeMarketplace(source, root) {
  const prefix = 'plugins/claude-code/', manifestName = prefix + '.claude-plugin/plugin.json';
  const payload = [...source.contents].filter(([name]) => name.startsWith(prefix)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const digest = createHash('sha256');
  for (const [name, bytes] of payload) digest.update(name + '\0' + bytes.length + '\0').update(bytes);
  const plugin = JSON.parse(source.contents.get(manifestName));
  if (plugin.name !== 'co2' || !/^\d+\.\d+\.\d+$/.test(plugin.version) || !source.contents.get(claudeMarketplace)) throw new Error('Incomplete Claude plugin marketplace');
  const version = plugin.version + '-local.' + digest.digest('hex').slice(0, 12);
  const files = new Map([...payload, [manifestName, Buffer.from(JSON.stringify({ ...plugin, version }, null, 2) + '\n')],
    [claudeMarketplace, source.contents.get(claudeMarketplace)], ['LICENSE', source.contents.get('LICENSE')]]);
  const latest = path.join(root, 'dist/latest'), directory = path.join(latest, 'claude-plugin'), previous = directory + '.previous';
  await fs.mkdir(latest, { recursive: true });
  const staging = await fs.mkdtemp(path.join(latest, '.claude-plugin-'));
  try {
    for (const [name, bytes] of files) {
      await fs.mkdir(path.dirname(path.join(staging, name)), { recursive: true });
      await fs.writeFile(path.join(staging, name), bytes);
    }
    await fs.rm(previous, { recursive: true, force: true });
    try { await fs.rename(directory, previous); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await fs.rename(staging, directory);
    await fs.rm(previous, { recursive: true, force: true });
  } finally { await fs.rm(staging, { recursive: true, force: true }); }
  return { directory, version };
}

export async function copyServiceSources(contents, service) {
  for (const [name, bytes] of contents) {
    if (name !== claudeMarketplace && !['lib', 'owner', 'public', 'plugins'].includes(name.split('/')[0])) continue;
    const target = path.join(service, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, bytes);
  }
}

export function verifyBundledClaudePlugin(sourceFiles, bundleFiles, servicePrefix) {
  // Earlier releases supported manual installation and shipped no marketplace.
  if (!Object.hasOwn(sourceFiles, 'lib/claude-plugin-install.mjs')) return;
  const payload = Object.keys(sourceFiles).filter(name => name.startsWith('plugins/claude-code/'));
  for (const name of [claudeMarketplace, 'lib/claude-plugin-install.mjs', ...payload]) {
    if (!sourceFiles[name] || bundleFiles[servicePrefix + name] !== sourceFiles[name]) {
      throw new Error(`Missing or modified Claude plugin resource: ${name}`);
    }
  }
}

export async function publicSource(root = sourceRoot) {
  root = await fs.realpath(root);
  const names = JSON.parse(await fs.readFile(path.join(root, 'scripts/public-files.json'), 'utf8'));
  if (!Array.isArray(names) || new Set(names).size !== names.length || !names.includes('scripts/public-files.json')) throw new Error('Invalid public allowlist');
  const files = {}, contents = new Map();
  for (const name of [...names].sort()) {
    if (typeof name !== 'string' || name.includes('\\') || path.isAbsolute(name) || name.split('/').some(p => !p || p === '.' || p === '..')) throw new Error('Unsafe export path');
    const absolute = path.join(root, name), stat = await fs.lstat(absolute);
    if (!stat.isFile() || stat.isSymbolicLink() || await fs.realpath(absolute) !== absolute) throw new Error(`Non-regular public file: ${name}`);
    const bytes = await fs.readFile(absolute);
    scanPublicFile(name, bytes); files[name] = hash(bytes); contents.set(name, bytes);
  }
  return { files, contents, sha256: hash(JSON.stringify(files)) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await publicSource();
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: sourceRoot, encoding: 'utf8' }).split('\0').filter(Boolean);
  const extra = tracked.filter(name => !Object.hasOwn(result.files, name));
  if (extra.length) throw new Error(`Tracked files outside the public allowlist: ${extra.join(', ')}`);
  console.log(JSON.stringify({ publicFiles: result.contents.size, sourceSHA256: result.sha256, patternScan: 'passed', note: 'Pattern screening is not a complete secret or rights audit.' }));
}
