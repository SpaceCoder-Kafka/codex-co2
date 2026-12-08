import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

// Use the release's source inventory (the public allowlist in a checkout).
// Local worktree files, arbitrary dependencies and other plugins stay outside
// the marketplace that Claude inspects and caches.
export async function bundledPluginFiles(root, prefix) {
  let names;
  try {
    const release = JSON.parse(await fs.readFile(path.join(root, '../manifest.json'), 'utf8'));
    names = Object.keys(release.source.files);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    names = JSON.parse(await fs.readFile(path.join(root, 'scripts/public-files.json'), 'utf8'));
  }
  const files = new Map();
  const source = await fs.realpath(path.join(root, prefix));
  for (const entry of names.filter(name => name.startsWith(prefix)).sort()) {
    const relative = entry.slice(prefix.length);
    const file = path.join(source, relative);
    if (!relative || relative.includes('\\') || relative.split('/').some(p => !p || p === '.' || p === '..')
      || await fs.realpath(file) !== file || !(await fs.lstat(file)).isFile()) throw new Error('Unexpected bundled plugin entry');
    files.set(relative, await fs.readFile(file));
  }
  return files;
}

// A local build (see scripts/build-origin.mjs) replaces earlier Co² plugin
// registrations, so installing it always updates the plugins it carries. A
// release build or a source checkout keeps existing registrations.
export async function isLocalBuild(root) {
  try { return JSON.parse(await fs.readFile(path.join(root, '../manifest.json'), 'utf8')).buildOrigin?.local === true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

// Reject additional hooks or files and never follow links while comparing a
// cached plugin. Read bytes only for files in the reviewed public payload.
export async function matchesPayload(root, files, relative = '') {
  const dir = path.join(root, relative);
  if (!(await fs.lstat(dir).catch(() => null))?.isDirectory()) return false;
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const prefix = relative ? relative + '/' : '';
  const expected = new Set([...files.keys()].filter(name => name.startsWith(prefix))
    .map(name => name.slice(prefix.length).split('/')[0]));
  if (entries.length !== expected.size) return false;
  for (const entry of entries) {
    if (!expected.has(entry.name)) return false;
    const name = prefix + entry.name;
    if (entry.isDirectory()) {
      if (files.has(name) || !await matchesPayload(root, files, name)) return false;
    } else {
      if (!entry.isFile() || !files.has(name)) return false;
      const target = path.join(root, name);
      const bytes = files.get(name);
      if ((await fs.lstat(target)).size !== bytes.length || !(await fs.readFile(target)).equals(bytes)) return false;
    }
  }
  return true;
}

// Stage under the private marketplace before publishing the complete revision.
export async function publishPluginFiles(marketplace, payload, files) {
  let previous;
  try { previous = await fs.lstat(payload); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!previous || !await matchesPayload(payload, files)) {
    const staging = await fs.mkdtemp(path.join(marketplace, '.install-'));
    const backup = path.join(marketplace, '.previous-' + randomUUID());
    try {
      for (const [name, bytes] of files) {
        const target = path.join(staging, name);
        await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        await fs.writeFile(target, bytes, { flag: 'wx', mode: 0o600 });
      }
      if (previous) await fs.rename(payload, backup);
      try { await fs.rename(staging, payload); }
      catch (error) { if (previous) await fs.rename(backup, payload); throw error; }
      if (previous) await fs.rm(backup, { recursive: true, force: true });
    } finally { await fs.rm(staging, { recursive: true, force: true }); }
  }
}
