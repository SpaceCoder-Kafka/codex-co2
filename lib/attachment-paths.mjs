import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { storedGuestUploadPath } from './guest-uploads.mjs';

export const IMPORTED_ATTACHMENT_ROOT = Symbol('verified import attachment root');

function ordinaryWindowsDrivePath(file) {
  return /^[A-Za-z]:[\\/]/.test(file) && !file.slice(2).includes(':')
    && !file.split(/[\\/]/).slice(1).some(part => /[. ]$/.test(part)
      || /^(?:con(?:in\$|out\$)?|prn|aux|nul|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(part));
}

// Desktop can return a verbatim drive path for a structured attachment.
// Accept that drive alias only. UNC, devices, streams and verbatim segments
// whose meaning would change when normalized are never attachment sources.
export function localAttachmentPath(file, platform = process.platform) {
  if (typeof file !== 'string' || !file || file.length > 4096 || file.includes('\0')) return null;
  if (platform !== 'win32') return path.posix.isAbsolute(file) ? file : null;
  const prefix = '\\\\?\\';
  if (file.startsWith(prefix)) file = file.slice(prefix.length);
  if (!ordinaryWindowsDrivePath(file)) return null;
  return path.win32.normalize(file);
}

// Assistant links are inferred from Markdown, unlike files deliberately
// attached by a user. Private project files must not fall through to download.
export function privateProjectPath(file) {
  if (file.split(path.sep).some(part => /^(?:\.git|\.ssh|\.aws|\.azure|\.gnupg|\.env(?:rc)?(?:\..*)?|\.npmrc|\.yarnrc(?:\.yml)?|\.netrc|\.pypirc|\.docker|\.kube|\.terraform|\.secrets?)$/i.test(part))) return true;
  const name = path.basename(file);
  return /^(?:(?:secrets?|credentials?|auth|tokens?)(?:[._-][\w.-]*)?\.(?:json[5c]?|ya?ml|toml|ini|conf|cfg|txt|xml|properties)|(?:service[-_]?account|client[-_]?secret)[\w.-]*\.json)$/i.test(name)
    || /^(?:secrets?|credentials?|auth|tokens?|id_(?:rsa|dsa|ecdsa|ed25519)|.+\.(?:key|pem|p12|pfx|jks|keystore))$/i.test(name);
}

export function previewPathAllowed(file, root) {
  if (!root || !localAttachmentPath(file) || !localAttachmentPath(root)
    || root === path.parse(root).root || file.split(path.sep).includes('..')) return false;
  const home = path.relative(root, os.homedir());
  if (!home || !path.isAbsolute(home) && home !== '..' && !home.startsWith('..' + path.sep)) return false;
  const relative = path.relative(root, file);
  return Boolean(relative && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
    && !privateProjectPath(file));
}

// Desktop stores inline visualizations under YYYY/MM/DD/<thread id>.
// A marker can never authorize a sibling conversation or another local page.
export function visualizationRoot(file, threadId, home = os.homedir()) {
  if (!file || typeof threadId !== 'string' || !/^[a-z0-9_-]{1,200}$/i.test(threadId)) return null;
  const base = path.join(home, '.codex', 'visualizations');
  const parts = path.relative(base, file).split(path.sep);
  if (parts.length !== 5 || !/^\d{4}$/.test(parts[0]) || !/^\d\d$/.test(parts[1])
    || !/^\d\d$/.test(parts[2]) || parts[3] !== threadId || !/\.html?$/i.test(parts[4])) return null;
  return path.dirname(file);
}

export function markdownAttachmentPath(url, platform = process.platform) {
  // Markdown normalizes Windows backslashes to %5C. Allow an encoded
  // separator only in an explicit local drive path or its verbatim alias.
  if (platform === 'win32') {
    if (!/^[a-z]:(?:[\\/]|%5c)|^%5c%5c%3f%5c[a-z]:/i.test(url)) return null;
  } else if (!url.startsWith('/') || url.startsWith('//')) return null;
  let decoded;
  try { decoded = decodeURIComponent(url); } catch { return null; }
  if (decoded.startsWith('//')) return null;
  const local = localAttachmentPath(decoded, platform);
  return local && (/^[a-z]:\//i.test(decoded) ? decoded : local);
}

// Comparing display text never changes the native path used to read bytes.
export function sameAttachmentPath(source, display, platform = process.platform) {
  if (platform !== 'win32') return source === display;
  const canonical = localAttachmentPath(source, platform);
  return canonical !== null && canonical.toLowerCase() === localAttachmentPath(display, platform)?.toLowerCase();
}

export function importedAttachmentPath(file, root) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || path.dirname(file) !== root
    || path.basename(root) !== 'attachments') return false;
  const project = path.dirname(root), projects = path.dirname(project), runtime = path.dirname(projects);
  return path.basename(runtime) === '.coop' && path.basename(projects) === 'imported-projects'
    && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(path.basename(project))
    && /^\d{3}-[\p{L}\p{M}\p{N} ._()-]+$/u.test(path.basename(file)) && !/[. ]$/.test(file);
}

// Check both the original attachment and its real path before any body read.
// Windows paths are case insensitive and must not open UNC/device/ADS paths.
export function protectedAttachmentPath(file, { allowVisualizations = false, importedRoot, platform = process.platform, home = os.homedir() } = {}) {
  const windows = platform === 'win32', paths = windows ? path.win32 : path.posix;
  if (typeof file !== 'string' || !paths.isAbsolute(file) || file.includes('\0')) return true;
  if (windows && !ordinaryWindowsDrivePath(file)) return true;
  const imported = importedAttachmentPath(file, importedRoot);
  const normalize = value => { const normalized = paths.normalize(value); return windows ? normalized.toLowerCase() : normalized; };
  file = normalize(file); home = normalize(home);
  const within = root => file === root || file.startsWith(root + paths.sep);
  const visualization = allowVisualizations && within(paths.join(home, '.codex', 'visualizations'));
  // Protect case aliases on macOS without widening its visualization exception
  // on case-sensitive volumes.
  if (platform === 'darwin') { file = file.toLowerCase(); home = home.toLowerCase(); }
  return within(paths.join(home, '.codex')) && !visualization
    || ['.ssh', '.aws', '.gnupg'].some(name => within(paths.join(home, name)))
    || file.split(paths.sep).includes('.coop') && !storedGuestUploadPath(file) && !imported
    || ['auth.json', 'credentials.json', 'credentials'].includes(paths.basename(file).toLowerCase()) && !storedGuestUploadPath(file);
}

// Runtime paths can have a system alias above .coop (such as /tmp on macOS).
// Every component inside the private upload tree must still name the original file.
export async function resolveAttachmentPath(source, importedRoot) {
  const resolved = await fs.realpath(source);
  if (storedGuestUploadPath(source) || importedAttachmentPath(source, importedRoot)) {
    const runtime = path.resolve(source, '../../../..');
    const root = await fs.realpath(runtime);
    if (path.basename(root) !== '.coop' || resolved !== path.join(root, path.relative(runtime, source))) {
      throw new Error('Stored attachment path changed');
    }
  }
  return resolved;
}
