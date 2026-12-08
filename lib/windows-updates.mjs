import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, createPublicKey, verify } from 'node:crypto';

export const WINDOWS_UPDATE_FEED = 'https://raw.githubusercontent.com/SpaceCoder-Kafka/codex-co2/updates/v2/windows-x64.json';
export const WINDOWS_UPDATE_INTERVAL = 86400;
export const MAX_WINDOWS_INSTALLER = 1024 * 1024 * 1024;
const repository = 'https://github.com/SpaceCoder-Kafka/codex-co2';
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const canonicalBase64 = (value, size) => typeof value === 'string' && Buffer.from(value, 'base64').toString('base64') === value
  && (size == null || Buffer.from(value, 'base64').length === size);
export const validWindowsUpdateKey = value => canonicalBase64(value, 32);
const validBuild = value => typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
export function windowsUpdateAsset(item) {
  if (!/^\d+\.\d+\.\d+$/.test(item.version ?? '') || !validBuild(item.build) || !['stable', 'preview'].includes(item.channel)) throw new Error('Invalid Windows release metadata');
  return `Codex-Co2-${item.version}-build${item.build}-windows-x64${item.channel === 'preview' ? '-preview' : ''}-setup.exe`;
}
export function windowsUpdateURL(item) {
  const asset = windowsUpdateAsset(item);
  const tag = item.channel === 'preview' ? `v${item.version}-preview.${item.build}` : `v${item.version}`;
  return `${repository}/releases/download/${tag}/${asset}`;
}
export function validateWindowsUpdatePayload(payload) {
  if (!exactKeys(payload, ['formatVersion', 'platform', 'architecture', 'items']) || payload.formatVersion !== 1
      || payload.platform !== 'win32' || payload.architecture !== 'x64' || !Array.isArray(payload.items) || !payload.items.length || payload.items.length > 1000) throw new Error('Invalid Windows update feed');
  const builds = new Set();
  for (const item of payload.items) {
    if (!exactKeys(item, ['version', 'build', 'channel', 'minimumWindowsBuild', 'url', 'size', 'sha256'])
        || !Number.isSafeInteger(item.minimumWindowsBuild) || item.minimumWindowsBuild < 17763
        || !Number.isSafeInteger(item.size) || item.size <= 0 || item.size > MAX_WINDOWS_INSTALLER
        || !/^[a-f0-9]{64}$/.test(item.sha256 ?? '') || item.url !== windowsUpdateURL(item)
        || builds.has(item.build)) throw new Error('Invalid Windows update item');
    builds.add(item.build);
  }
  return payload;
}
export function verifyWindowsUpdateFeed(raw, publicKey) {
  if (!validWindowsUpdateKey(publicKey)) throw new Error('Invalid Windows update public key');
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (bytes.length > 1024 * 1024) throw new Error('Windows update feed is too large');
  const envelope = JSON.parse(bytes.toString('utf8'));
  if (!exactKeys(envelope, ['payload', 'signature']) || !canonicalBase64(envelope.payload) || !canonicalBase64(envelope.signature, 64)) throw new Error('Invalid signed Windows update envelope');
  const payload = Buffer.from(envelope.payload, 'base64');
  const key = createPublicKey({ format: 'der', type: 'spki', key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(publicKey, 'base64')]) });
  if (!verify(null, payload, key, Buffer.from(envelope.signature, 'base64'))) throw new Error('Windows update feed signature verification failed');
  return validateWindowsUpdatePayload(JSON.parse(payload.toString('utf8')));
}
export function windowsUpdateConfiguration(manifest, { testing = false } = {}) {
  const updater = manifest.updater;
  const loopback = raw => { try { const url = new URL(raw); return url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port && !url.username && !url.password && !url.hash; } catch { return false; } };
  if (manifest.platform !== 'win32' || manifest.architecture !== 'x64' || !validBuild(manifest.build)
      || !['stable', 'preview'].includes(manifest.channel) || !updater || updater.automatic !== false
      || updater.interval !== WINDOWS_UPDATE_INTERVAL || !validWindowsUpdateKey(updater.publicKey)
      || updater.feedURL !== WINDOWS_UPDATE_FEED && !(testing && manifest.distributable === false && updater.testing === true && loopback(updater.feedURL))) throw new Error('Invalid Windows updater configuration');
  return updater;
}
export function selectWindowsUpdate(payload, { build, channel, windowsBuild = 17763 }) {
  if (!validBuild(build) || !['stable', 'preview'].includes(channel) || !Number.isSafeInteger(windowsBuild) || windowsBuild < 17763) throw new Error('Invalid installed Windows version');
  validateWindowsUpdatePayload(payload);
  const newer = payload.items.filter(item => BigInt(item.build) > BigInt(build) && (channel === 'preview' || item.channel === 'stable'));
  const supported = newer.filter(item => item.minimumWindowsBuild <= windowsBuild).sort((a, b) => Number(b.build) - Number(a.build));
  if (newer.length && !supported.length) {
    const minimum = Math.min(...newer.map(item => item.minimumWindowsBuild));
    const error = new Error(`The available update requires Windows build ${minimum} or newer; this computer is build ${windowsBuild}.`);
    error.code = 'WINDOWS_UPDATE_UNSUPPORTED'; throw error;
  }
  return supported[0] ?? null;
}

function allowedRedirect(url, testing) {
  if (url.username || url.password || url.hash) return false;
  if (testing && url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port) return true;
  return url.protocol === 'https:' && !url.port && ['github.com', 'release-assets.githubusercontent.com'].includes(url.hostname);
}
async function request(url, { fetchImpl, signal, redirects, testing }) {
  for (let count = 0; ; count++) {
    signal.throwIfAborted();
    const response = await fetchImpl(url, { redirect: 'manual', signal });
    if (![301, 302, 303, 307, 308].includes(response.status)) {
      if (!response.ok) { await response.body?.cancel(); throw new Error(`Windows update request failed: HTTP ${response.status}`); }
      return response;
    }
    await response.body?.cancel();
    if (count >= redirects || !response.headers.get('location')) throw new Error('Windows update redirect limit exceeded');
    const next = new URL(response.headers.get('location'), url);
    if (!allowedRedirect(next, testing)) throw new Error('Unsafe Windows update redirect');
    url = next.href;
  }
}
export async function checkWindowsUpdate(manifest, { fetchImpl = fetch, windowsBuild = 17763, testing = false, signal } = {}) {
  const updater = windowsUpdateConfiguration(manifest, { testing });
  const response = await request(updater.feedURL, { fetchImpl, signal: AbortSignal.any([AbortSignal.timeout(30000), ...(signal ? [signal] : [])]), redirects: 0, testing });
  const chunks = []; let size = 0;
  for await (const bytes of response.body) { size += bytes.length; if (size > 1024 * 1024) throw new Error('Windows update feed is too large'); chunks.push(bytes); }
  return selectWindowsUpdate(verifyWindowsUpdateFeed(Buffer.concat(chunks), updater.publicKey), { ...manifest, windowsBuild });
}
export async function downloadWindowsUpdate(candidate, directory, { fetchImpl = fetch, progress = () => {}, testing = false, signal } = {}) {
  validateWindowsUpdatePayload({ formatVersion: 1, platform: 'win32', architecture: 'x64', items: [candidate] });
  if (!path.isAbsolute(directory) || (await fs.lstat(directory)).isSymbolicLink() || !(await fs.stat(directory)).isDirectory()) throw new Error('Expected a native-created update directory');
  const part = path.join(directory, 'installer.part'), target = path.join(directory, 'installer.exe');
  if (await fs.lstat(target).catch(error => { if (error.code !== 'ENOENT') throw error; })) throw new Error('Windows update installer already exists');
  const handle = await fs.open(part, 'wx', 0o600);
  try {
    const response = await request(candidate.url, { fetchImpl, signal: AbortSignal.any([AbortSignal.timeout(600000), ...(signal ? [signal] : [])]), redirects: 3, testing });
    const advertised = response.headers.get('content-length');
    if (advertised != null && Number(advertised) !== candidate.size) { await response.body?.cancel(); throw new Error('Windows update installer size mismatch'); }
    const hash = createHash('sha256'); let size = 0;
    for await (const bytes of response.body) {
      signal?.throwIfAborted();
      size += bytes.length;
      if (size > candidate.size) throw new Error('Windows update installer exceeds its signed size');
      hash.update(bytes); await handle.writeFile(bytes); progress(size / candidate.size);
    }
    if (size !== candidate.size || hash.digest('hex') !== candidate.sha256) throw new Error('Windows update installer checksum/size mismatch');
    signal?.throwIfAborted();
    await handle.sync(); await handle.close();
    // Exclusive creation also protects a second worker from replacing a result.
    await fs.link(part, target); await fs.unlink(part);
    return { fileName: 'installer.exe', sha256: candidate.sha256 };
  } catch (error) { await handle.close().catch(() => {}); await fs.unlink(part).catch(() => {}); throw error; }
}
