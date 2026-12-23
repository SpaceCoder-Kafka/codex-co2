import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import { privateIPv4, validLanHostname } from './lan-network.mjs';
import { MAX_FILE_BYTES } from './thread-files.mjs';
import { allowsAttachment, DEFAULT_EXPORT_POLICY } from './export-policy.mjs';
import { IMAGE_CHUNK_BYTES, MAX_IMAGE_BYTES } from './thread-images.mjs';
import { e2ee, IMPORT_SEAL_OVERHEAD } from './e2ee.mjs';
import { fromBase64url } from './e2ee-protocol.mjs';

export const importClaimPath = '/guest-import/claim';
export const importAssetPath = '/guest-import/asset';
export const importWindowChunks = 8;
export const importTicketPattern = /^[0-9a-f]{64}$/;
const maxSnapshotBytes = 64 * 1024;
const validId = value => typeof value === 'string' && importTicketPattern.test(value);

export function parseImportLink(raw) {
  if (typeof raw !== 'string' || raw.length > 2048 || !/^codex-co2:\/\/import\/?\?/i.test(raw)) {
    throw new Error('无效的 Co² 导入链接');
  }
  const link = new URL(raw);
  const origin = link.searchParams.get('origin'), ticket = link.searchParams.get('ticket'), key = link.searchParams.get('key');
  // `key` is the guest's one-time import key for end-to-end encrypted shares.
  if (link.protocol !== 'codex-co2:' || link.host !== 'import' || link.username || link.password
    || (link.pathname !== '' && link.pathname !== '/') || link.hash
    || link.searchParams.size !== (key === null ? 2 : 3) || (key !== null && !e2ee.validKey(key))
    || [...link.searchParams.keys()].some(name => link.searchParams.getAll(name).length !== 1)
    || !origin || !importTicketPattern.test(ticket ?? '')) throw new Error('无效的 Co² 导入链接');
  const url = new URL(origin);
  const local = privateIPv4(url.hostname) || validLanHostname(url.hostname) || url.hostname === '127.0.0.1';
  if (url.origin !== origin || (url.protocol !== 'https:' && !(url.protocol === 'http:' && local && Number(url.port) >= 1024))) {
    throw new Error('导入链接需要 HTTPS 共享地址或明确的本地共享地址');
  }
  return { origin, ticket, ...(key !== null ? { key } : {}) };
}

export function validateImportSnapshot(snapshot) {
  if (snapshot?.version !== 1 || typeof snapshot.title !== 'string' || typeof snapshot.truncated !== 'boolean'
    || !Array.isArray(snapshot.messages) || !snapshot.messages.length || Buffer.byteLength(JSON.stringify(snapshot)) > maxSnapshotBytes
    || snapshot.messages.some(m => !m || !['user', 'assistant'].includes(m.role) || typeof m.text !== 'string' || !m.text.trim())) {
    throw new Error('没有可导入的对话文本，或共享快照格式不受支持');
  }
  return { version: 1, title: snapshot.title, truncated: snapshot.truncated,
    messages: snapshot.messages.map(({ role, text }) => ({ role, text })) };
}

export function importSnapshotFromGuestView(snapshot) {
  if (snapshot?.type !== 'snapshot' || !['idle', 'running'].includes(snapshot.status) || !Array.isArray(snapshot.items)) {
    throw new Error('共享会话未连接');
  }
  return validateImportSnapshot({ version: 1, title: snapshot.title, truncated: snapshot.historyTruncated === true,
    messages: snapshot.items.filter(m => ['user', 'assistant'].includes(m?.role) && typeof m.text === 'string' && m.text.trim())
      .map(({ role, text }) => ({ role, text })) });
}

function validatedAttachment(ref) {
  if (!validId(ref?.id) || !['file', 'image'].includes(ref.kind) || typeof ref.name !== 'string' || [...ref.name].length > 240) {
    throw new Error('共享附件格式不受支持');
  }
  const attachment = { id: ref.id, name: ref.name, kind: ref.kind };
  if (ref.index !== undefined || ref.syntax !== undefined) {
    if (!['image', 'link'].includes(ref.syntax) || !Number.isSafeInteger(ref.index) || ref.index < 0) throw new Error('无效的附件位置');
    Object.assign(attachment, { index: ref.index, syntax: ref.syntax });
  }
  if (ref.remoteUrl !== undefined) {
    const url = typeof ref.remoteUrl === 'string' && ref.remoteUrl.length <= 4096 && URL.canParse(ref.remoteUrl) && new URL(ref.remoteUrl);
    if (ref.kind !== 'image' || !url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('无效的外链图片');
    attachment.remoteUrl = url.href;
  }
  if (ref.unavailable === true) attachment.unavailable = true;
  return attachment;
}

export function validateImportManifest(data) {
  if (data?.version !== 2 || typeof data.title !== 'string' || typeof data.truncated !== 'boolean' ||
    !Array.isArray(data.messages) || !data.messages.length || Buffer.byteLength(JSON.stringify(data)) > maxSnapshotBytes) {
    throw new Error('共享会话清单格式不受支持');
  }
  const messages = data.messages.map(message => {
    if (!['user', 'assistant'].includes(message?.role) || typeof message.text !== 'string' ||
      !Array.isArray(message.attachments) || message.attachments.length > 16 || (!message.text.trim() && !message.attachments.length)) {
      throw new Error('没有可导入的对话或附件');
    }
    return { role: message.role, text: message.text, attachments: message.attachments.map(validatedAttachment) };
  });
  return { version: 2, title: data.title, truncated: data.truncated, messages };
}

// The host already bound each opaque id to the selected thread. Preserve Markdown
// token positions only for structured references that appear in the guest view.
export function importManifestFromGuestView(snapshot, { selected = false, policy = DEFAULT_EXPORT_POLICY } = {}) {
  if (!policy.formats.includes('agent')) throw new Error('未允许导出到其他 Agent');
  if (snapshot?.type !== 'snapshot' || !['idle', 'running'].includes(snapshot.status) || !Array.isArray(snapshot.items)) {
    throw new Error('共享会话未连接');
  }
  const messages = [];
  const originals = Array.isArray(snapshot.capabilities) && snapshot.capabilities.includes('file-original');
  const activities = snapshot.capabilities?.includes('activity-details');
  const visibleItems = snapshot.items.filter(item => typeof item?.text === 'string' &&
    (['user', 'assistant'].includes(item.role) || (activities && item.role === 'activity')));
  for (const item of selected ? visibleItems : visibleItems.slice(-500)) {
    if (item.role === 'activity') continue;
    const attachments = [];
    const files = (item.files ?? []).filter(file => !file.preview);
    const images = item.images ?? [];
    const coveredImages = new Set(files.map(file => file.previewImageId).filter(validId));
    for (const ref of images) {
      if (originals && coveredImages.has(ref.id)) continue;
      const attachment = { id: ref.id, name: ref.name, kind: 'image' };
      if (ref.index !== undefined) Object.assign(attachment, { syntax: 'image', index: ref.index });
      if (ref.linkIndex !== undefined) Object.assign(attachment, { syntax: 'link', index: ref.linkIndex });
      // Preserve the marked position even for attachment-only messages.
      // Unavailable entries never receive an asset grant or a remote URL.
      if (!allowsAttachment(policy, ref, true)) attachment.unavailable = true;
      else if (ref.url !== undefined) attachment.remoteUrl = ref.url;
      attachments.push(attachment);
    }
    for (const ref of files) {
      if (!originals && ref.previewImageId && images.some(image => image.id === ref.previewImageId)) continue;
      if (ref.syntax && attachments.some(image => image.syntax === ref.syntax && image.index === ref.index)) continue;
      const attachment = { id: ref.id, name: ref.name, kind: 'file' };
      if (ref.syntax !== undefined) Object.assign(attachment, { syntax: ref.syntax, index: ref.index });
      else if (ref.previewImageId) {
        const preview = images.find(image => image.id === ref.previewImageId);
        if (preview?.index !== undefined) Object.assign(attachment, { syntax: 'image', index: preview.index });
      }
      if (!originals || !allowsAttachment(policy, ref)) attachment.unavailable = true;
      attachments.push(attachment);
    }
    if (item.text.trim() || attachments.length) messages.push({ role: item.role, text: item.text, attachments });
  }
  const manifest = { version: 2, title: snapshot.title, truncated: snapshot.historyTruncated === true || (!selected && visibleItems.length > 500), messages };
  if (selected && Buffer.byteLength(JSON.stringify(manifest)) > maxSnapshotBytes) throw Object.assign(new Error('Import too large'), { code: 'IMPORT_TOO_LARGE' });
  return validateImportManifest(manifest);
}

function lookupLanName(hostname, options, callback) {
  dns.lookup(hostname, { family: 4, all: true }, (err, records) => {
    if (err) return callback(err);
    if (!records?.length || !records.every(r => privateIPv4(r.address))) return callback(new Error('共享名称未解析到内网地址'));
    if (options.all) callback(null, records);
    else callback(null, records[0].address, 4);
  });
}

// Both requests stay on the origin confirmed in the native dialog. Neither follows
// redirects nor sends browser credentials. Paths and headers come from this module.
async function importRequest(origin, endpoint, ticket, headers, timeout) {
  const url = new URL(endpoint, origin);
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.request(url, { method: 'POST', signal: AbortSignal.timeout(timeout),
      headers: { Origin: origin, Authorization: 'Co2Import ' + ticket, 'Content-Length': '0', ...headers },
      ...(url.protocol === 'http:' && validLanHostname(url.hostname) ? { lookup: lookupLanName } : {}) }, resolve);
    req.on('error', reject);
    req.end();
  });
}

async function readBounded(response, limit) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response) {
    bytes += chunk.length;
    if (bytes > limit) throw new Error('导入内容过大');
    chunks.push(chunk);
  }
  if (!response.complete) throw new Error('导入传输中断');
  return Buffer.concat(chunks, bytes);
}

async function claimData(origin, ticket, headers) {
  const response = await importRequest(origin, importClaimPath, ticket, headers, 16000);
  try {
    if (response.statusCode !== 200) throw new Error('导入请求未能领取，请保持访客网页在线，再次点击「导入到其他Agent」');
    if (!response.headers['content-type']?.startsWith('application/json')) throw new Error('共享站点返回的导入数据无效');
    return JSON.parse((await readBounded(response, maxSnapshotBytes)).toString('utf8'));
  } finally { response.destroy(); }
}

export async function claimImportSnapshot(raw) {
  const { origin, ticket } = parseImportLink(raw);
  return validateImportSnapshot(await claimData(origin, ticket, {}));
}

// Reads the relay's sealed frames: total chunks, sealed length, sealed bytes.
// Every chunk must arrive in order and authenticate against its position.
export function openSealedAsset(buffer, { key, kind, id, limit }) {
  const chunks = [];
  let offset = 0, index = 0, total = null, size = 0;
  while (offset < buffer.length) {
    if (buffer.length - offset < 8) throw new Error('附件传输不完整');
    const frameTotal = buffer.readUInt32BE(offset), length = buffer.readUInt32BE(offset + 4);
    offset += 8;
    if ((total !== null && frameTotal !== total) || frameTotal < 1 || frameTotal > Math.ceil(limit / IMAGE_CHUNK_BYTES)
      || index >= frameTotal || length < IMPORT_SEAL_OVERHEAD || length > IMAGE_CHUNK_BYTES + IMPORT_SEAL_OVERHEAD
      || buffer.length - offset < length) throw new Error('附件传输不完整');
    total = frameTotal;
    const plain = e2ee.importOpen(key, ['asset', kind, id, index, total], new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length));
    offset += length;
    if ((index < total - 1 && plain.length !== IMAGE_CHUNK_BYTES) || (size += plain.length) > limit) throw new Error('附件传输不完整');
    chunks.push(Buffer.from(plain)); index++;
  }
  if (total === null || index !== total) throw new Error('附件传输不完整');
  return Buffer.concat(chunks, size);
}

export async function claimReceiverImport(raw) {
  const { origin, ticket, key } = parseImportLink(raw);
  const data = await claimData(origin, ticket, { 'X-Co2-Import-Version': key ? '3' : '2' });
  if (!key && data?.version === 1) return { snapshot: validateImportSnapshot(data) };
  let manifest = data;
  if (key) {
    if (data?.version !== 3 || typeof data.sealed !== 'string' || data.sealed.length > 96 * 1024) throw new Error('共享会话清单格式不受支持');
    try { manifest = { ...e2ee.decodeJSON(e2ee.importOpen(key, ['manifest'], fromBase64url(data.sealed))), transferToken: data.transferToken }; }
    catch { throw new Error('导入数据未通过加密校验，请在访客网页重新点击「导入到其他Agent」'); }
  } else if (data?.version === 3) throw new Error('导入链接缺少加密密钥，请在访客网页重新点击「导入到其他Agent」');
  const snapshot = validateImportManifest({ ...manifest, transferToken: undefined });
  data.transferToken = manifest.transferToken;
  const files = new Map();
  for (const message of snapshot.messages) {
    for (const attachment of message.attachments) {
      if (!attachment.remoteUrl && !attachment.unavailable) files.set(attachment.id, attachment.kind);
    }
  }
  if (files.size && !validId(data.transferToken)) throw new Error('缺少附件领取凭据');
  async function fetchAsset(ref) {
    const kind = files.get(ref.id);
    if (!kind || kind !== ref.kind) throw new Error('附件未授权');
    const response = await importRequest(origin, importAssetPath, data.transferToken, { 'X-Co2-Asset': ref.id }, 120000);
    try {
      const limit = kind === 'image' ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
      const type = response.headers['content-type']?.split(';')[0];
      if (response.statusCode !== 200 || type !== (key ? 'application/vnd.codex-co2.sealed-frames' : 'application/octet-stream')) {
        throw new Error('无法取得附件原件');
      }
      if (!key) return await readBounded(response, limit);
      const frames = Math.ceil(limit / IMAGE_CHUNK_BYTES);
      const sealed = await readBounded(response, limit + frames * (8 + IMPORT_SEAL_OVERHEAD));
      return openSealedAsset(sealed, { key, kind, id: ref.id, limit });
    } finally { response.destroy(); }
  }
  return { snapshot, fetchAsset };
}
