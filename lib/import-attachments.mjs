import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { markdown, markdownRefs, rebind } from './markdown-references.mjs';
import { ensurePrivateDirectory, writePrivateFile } from './platform.mjs';
import { MAX_FILE_BYTES } from './thread-files.mjs';
import { MAX_IMAGE_BYTES, imageMimeType } from './thread-images.mjs';

const maxFiles = 128, maxTotalBytes = 256 * 1024 * 1024;
function shortUtf8(text, limit) {
  let result = '', size = 0;
  for (const c of text) {
    size += Buffer.byteLength(c);
    if (size > limit) break;
    result += c;
  }
  return result;
}

function storageName(ref, number, bytes) {
  const label = ref.name.replace(/[^\p{L}\p{M}\p{N} ._()-]/gu, '_').trim().replace(/^\.+|[. ]+$/g, '') || '附件';
  const extension = path.extname(label);
  let ext = shortUtf8(extension, 24);
  if (ref.kind === 'image') {
    const mime = imageMimeType(bytes);
    if (!mime) throw new Error('Invalid image');
    const formats = { 'image/png': ['.png'], 'image/jpeg': ['.jpg', '.jpeg'], 'image/webp': ['.webp'] };
    if (!formats[mime].includes(ext.toLowerCase())) ext = formats[mime][0];
  }
  // A local prefix prevents filename collisions, Windows device names, hidden
  // configuration and special discovery names such as AGENTS.md or Makefile.
  return String(number).padStart(3, '0') + '-' + shortUtf8(label.slice(0, label.length - extension.length), 160) + ext;
}

function markdownPath(file) {
  return file.split(path.sep).map(encodeURIComponent).join('/').replace(/^([A-Z])%3A\//i, '$1:/')
    .replaceAll('(', '%28').replaceAll(')', '%29');
}

export async function materializeImportAttachments(manifest, workspace, fetchAsset) {
  const directory = path.join(workspace, 'attachments');
  const summary = { saved: 0, missing: 0, remote: 0, missingFiles: [] };
  const seen = new Map(), messages = [], savedNames = [];
  let attempted = 0, transferred = 0;
  async function materialize(ref) {
    if (ref.remoteUrl) { summary.remote++; return { remote: ref.remoteUrl }; }
    if (ref.unavailable) return { reason: '分享端未提供原件' };
    const number = ++attempted;
    if (number > maxFiles || transferred >= maxTotalBytes) return { reason: '超过本次导入配额' };
    let file;
    try {
      const bytes = await fetchAsset(ref);
      if (!Buffer.isBuffer(bytes)) return { reason: '原件不可用' };
      transferred += bytes.length;
      if (bytes.length > (ref.kind === 'image' ? MAX_IMAGE_BYTES : MAX_FILE_BYTES) || transferred > maxTotalBytes) {
        return { reason: '超过本次导入配额' };
      }
      const name = storageName(ref, number, bytes);
      await ensurePrivateDirectory(directory);
      file = path.join(directory, name);
      await writePrivateFile(file, bytes);
      summary.saved++;
      return { target: markdownPath(file), name };
    } catch (error) {
      if (file && error.code !== 'EEXIST') await fs.rm(file, { force: true }).catch(() => {});
      return { reason: '未能取得或保存原件' };
    }
  }
  for (const message of manifest.messages) {
    let text = message.text;
    const additions = [];
    const names = new Set();
    for (const ref of message.attachments) {
      const key = ref.kind + ':' + ref.id;
      if (!seen.has(key)) {
        const result = await materialize(ref);
        seen.set(key, result);
        if (result.reason) summary.missing++;
      }
      const result = seen.get(key);
      if (result.name) names.add(result.name);
      const name = ref.name.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim() || '附件';
      const label = name.replace(/[\\\x60*_\[\]<>$~|]/g, '\\$&');
      if (result.reason) {
        summary.missingFiles.push({ message: messages.length + 1, name, reason: result.reason });
        additions.push('附件「' + label + '」未保存（' + result.reason + '）。');
      }
      if (ref.syntax && Number.isInteger(ref.index)) {
        if (result.remote) {
          const token = markdownRefs(text)[ref.syntax][ref.index];
          if (token?.attrGet(ref.syntax === 'image' ? 'src' : 'href') === markdown.normalizeLink(result.remote)) continue;
        } else {
          const changed = rebind(text, ref, result.target ?? '#co2-attachment-unavailable', randomUUID);
          if (changed !== null) { text = changed; continue; }
        }
      }
      if (result.remote) {
        additions.push('外链图片 [' + label + '](<' + result.remote.replaceAll('>', '%3E').replaceAll('<', '%3C') + '>)');
      } else if (result.target) {
        additions.push((ref.kind === 'image' ? '!' : '') + '[' + label + '](' + result.target + ')');
      }
    }
    messages.push({ role: message.role, text: [text, ...additions].filter(Boolean).join('\n\n') });
    savedNames.push([...names]);
  }
  return { messages, summary, savedNames };
}
