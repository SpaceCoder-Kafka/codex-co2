import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { storedGuestUploadPath } from './guest-uploads.mjs';

export const IMPORTED_ATTACHMENT_ROOT = Symbol('verified import attachment root');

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
  if (windows && (!/^[A-Za-z]:[\\/]/.test(file) || file.slice(2).includes(':')
    || file.split(/[\\/]/).slice(1).some(part => /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)))) return true;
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
