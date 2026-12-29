// Owner-only configuration and lifetime of the independent LAN HTTPS listener.
// Only a scoped, revocable authorization travels from here to startOwner.
import { randomBytes, randomUUID, scrypt, timingSafeEqual, X509Certificate } from 'node:crypto';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertPrivateFile, ensurePrivateDirectory } from './platform.mjs';
import { writeJson } from './runtime.mjs';
import { UUID } from './host-protocol.mjs';
import { privateIPv4, selectLanAddress } from './lan-network.mjs';
import { apiFailure, realProject, includesProject, validProjectPath } from './share-api-access.mjs';
import { DEFAULT_API_PORT, SHARE_PATH, generateCertificate, startShareApiListener, validateCertificate } from './share-api-https.mjs';

const MAX_STATE = 256 * 1024;
const derive = promisify(scrypt);
const validPort = n => Number.isInteger(n) && n >= 1024 && n <= 65535;
const bearerValue = /^[A-Za-z0-9._~+/-]{16,256}={0,2}$/;
const only = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).every(k => keys.includes(k));
const list = (value, max, test) => Array.isArray(value) && value.length <= max && value.every(test)
  && new Set(value).size === value.length;
const validName = name => typeof name === 'string' && name.trim() && name.length <= 60 && !/[\x00-\x1f\x7f]/.test(name);
const validHash = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const validOrigin = value => {
  try {
    const url = new URL(value);
    return value.length <= 512 && ['http:', 'https:'].includes(url.protocol) && url.origin === value && !value.includes('*');
  } catch { return false; }
};
const validRoots = roots => list(roots, 32, root => validProjectPath(root) && path.dirname(root) !== root && path.normalize(root) === root)
  && roots.length > 0;
const invalid = () => new Error('开放 API 设置无效。');
const unavailable = () => new Error('无法安全读取或保存开放 API 设置，请检查本机运行目录。');
const invalidTls = () => new Error('请提供匹配所选内网 IP 的有效 PEM 证书和私钥。');
const addressError = () => new Error('请选择可用的内网 IP，与内网分享地址保持一致。');
const listenError = () => new Error('内网 API 监听失败，请检查 IP 和端口占用。');
const randomKey = () => randomBytes(32).toString('base64url');

function validateState(data) {
  if (!only(data, ['version', 'enabled', 'address', 'port', 'origins', 'keys', 'salt', 'tls']) || data.version !== 1
    || !validHash(data.salt) || typeof data.enabled !== 'boolean' || !validPort(data.port)
    || data.address !== null && !privateIPv4(data.address) || data.enabled && (!data.address || !data.tls)
    || data.tls !== null && !(only(data.tls, ['cert', 'key', 'generated']) && typeof data.tls.cert === 'string'
      && typeof data.tls.key === 'string' && typeof data.tls.generated === 'boolean')
    || !list(data.origins, 32, validOrigin)
    || !list(data.keys, 32, key => only(key, ['id', 'name', 'hash', 'roots', 'enabled'])
      && typeof key.id === 'string' && UUID.test(key.id) && validName(key.name) && validHash(key.hash)
      && validRoots(key.roots) && typeof key.enabled === 'boolean')
    || new Set(data.keys.map(key => key.id)).size !== data.keys.length
    || new Set(data.keys.map(key => key.hash)).size !== data.keys.length
    || Buffer.byteLength(JSON.stringify(data, null, 2)) + 1 > MAX_STATE) throw invalid();
  return data;
}

async function rootsFor(input) {
  if (!list(input, 32, validProjectPath) || !input.length) throw new Error('请填写已存在的项目绝对路径，每行一个。');
  const roots = [...new Set(await Promise.all(input.map(realProject)))];
  if (!validRoots(roots)) throw new Error('请填写已存在的项目绝对路径，每行一个。');
  return roots;
}

async function load(file) {
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    await assertPrivateFile(file, await handle.stat(), { maxBytes: MAX_STATE });
    return validateState(JSON.parse(await handle.readFile('utf8')));
  } catch (error) {
    if (error.code !== 'ENOENT') throw unavailable();
    return { version: 1, enabled: false, address: null, port: DEFAULT_API_PORT, origins: [], keys: [], salt: randomKey(), tls: null };
  } finally { await handle?.close(); }
}

export async function openShareApi({ runtimeDir, issue, changed, selectedAddress = () => null,
  selectAddress = selectLanAddress, listen = startShareApiListener, generate = generateCertificate }) {
  await ensurePrivateDirectory(runtimeDir);
  const file = path.join(runtimeDir, 'share-api.json');
  let config;
  try { config = await load(file); }
  catch { return { enabled: false, view: () => ({ failed: true, enabled: false, keys: [], error: unavailable().message }),
    manage: async () => { throw unavailable(); }, start() {}, close() {} }; }

  let stopped = false, listener, failure, pending = Promise.resolve();
  function addressFor(value) {
    try {
      const selected = selectedAddress();
      const address = selectAddress(value || selected || undefined);
      if (!privateIPv4(address) || selected && address !== selected) throw addressError();
      return address;
    } catch { throw addressError(); }
  }
  const validAddress = address => {
    try { return address === addressFor(address); } catch { return false; }
  };
  const running = () => Boolean(!stopped && config.enabled && listener && validAddress(config.address));
  const allowed = ({ keyId, cwd }) => config.keys.some(k => k.id === keyId && k.enabled && includesProject(k.roots, cwd));
  async function request(binding, value, input, connected) {
    const current = () => listener === binding && running() && connected();
    if (!current()) throw apiFailure('INVITE_UNAVAILABLE');
    const digest = await derive(value, config.salt, 32);
    const key = config.keys.find(k => k.enabled && timingSafeEqual(Buffer.from(k.hash, 'base64url'), digest));
    if (!key || !current()) throw apiFailure('INVALID_KEY');
    return issue({ input, key, address: config.address, current: () => current() && config.keys.includes(key) });
  }
  async function bind(state) {
    const address = addressFor(state.address);
    try { validateCertificate(state.tls, address); } catch { throw invalidTls(); }
    let binding;
    try {
      binding = await listen({ address, port: state.port, tls: state.tls, origins: state.origins,
        request: (...args) => request(binding, ...args) });
    } catch { throw listenError(); }
    return binding;
  }
  async function start() {
    if (!config.enabled || stopped || listener) return;
    try { listener = await bind(config); failure = null; }
    catch (error) { failure = error.message; }
  }
  async function commit(next, rebind, keysOnly = false) {
    validateState(next);
    const old = listener;
    // Revocation must remain possible even if a port conflict or invalid
    // certificate prevented startup. Only network changes retry a failed bind.
    const replace = !keysOnly && next.enabled && (rebind || !old);
    const samePort = old && next.port === config.port && next.address === config.address;
    let fresh;
    try {
      if (replace && samePort) {
        listener = null;
        await old.close();
      }
      if (replace) fresh = await bind(next);
      try { await writeJson(file, next); } catch { throw unavailable(); }
    } catch (error) {
      await fresh?.close();
      if (old && !listener) await start();
      throw error;
    }
    config = next;
    listener = next.enabled ? fresh ?? old : null;
    if (listener || !config.enabled) failure = null;
    changed();
    if (old && old !== listener && !(replace && samePort)) await old.close();
  }
  async function update(action, data = {}) {
    if (stopped) throw invalid();
    if (action === 'certificate' && config.tls && only(data, [])) {
      try { return { certificate: new X509Certificate(config.tls.cert).toString() }; }
      catch { throw invalidTls(); }
    }
    const next = { ...config, keys: [...config.keys] };
    let result = {};
    const network = ['enabled', 'address', 'port', 'origins', 'cert', 'privateKey', 'regenerate'];
    if (action === 'add' && only(data, ['name', 'secret', 'roots', ...network])) {
      const name = data.name ?? 'Key ' + (next.keys.length + 1);
      const secret = data.secret ?? randomKey();
      if (!validName(name) || next.keys.length >= 32) throw invalid();
      if (typeof secret !== 'string' || !bearerValue.test(secret)) throw new Error('请使用 16–256 位有效的 API Key。');
      const roots = await rootsFor(data.roots);
      const hash = (await derive(secret, config.salt, 32)).toString('base64url');
      if (config.keys.some(k => k.hash === hash)) throw new Error('这个 API Key 已存在。');
      next.keys.push({ id: randomUUID(), name, hash, roots, enabled: true });
      result = { secret };
    } else if (['edit', 'remove'].includes(action) && only(data, action === 'edit' ? ['id', 'name', 'roots', 'enabled'] : ['id'])) {
      const index = next.keys.findIndex(k => k.id === data.id);
      if (index < 0) throw invalid();
      if (action === 'remove') next.keys.splice(index, 1);
      else {
        const key = { ...next.keys[index] };
        if (data.roots !== undefined) key.roots = await rootsFor(data.roots);
        if (data.name !== undefined) key.name = data.name;
        if (data.enabled !== undefined) key.enabled = data.enabled;
        next.keys[index] = key;
      }
      if (!next.keys.length) next.enabled = false;
      await commit(next, false, true);
      return {};
    } else if (action !== 'configure' || !only(data, network)) throw invalid();

    if (data.enabled !== undefined) next.enabled = data.enabled;
    if (data.port !== undefined) next.port = data.port;
    if (data.origins !== undefined) {
      if (!list(data.origins, 32, validOrigin)) throw new Error('请填写完整网页来源，只包含协议、域名或 IP 和端口。');
      next.origins = data.origins;
    }
    if (!validPort(next.port)) throw new Error('请选择 1024–65535 之间的端口。');
    if (next.enabled) {
      if (!next.keys.length) throw invalid();
      next.address = addressFor(data.address ?? next.address);
      if (data.cert !== undefined || data.privateKey !== undefined) {
        next.tls = { cert: data.cert, key: data.privateKey, generated: false };
      } else if (data.regenerate || !next.tls || next.address !== config.address && next.tls.generated) {
        try { next.tls = await generate(runtimeDir, next.address); } catch { throw invalidTls(); }
      }
      try { validateCertificate(next.tls, next.address); } catch { throw invalidTls(); }
    }
    await commit(next, next.address !== config.address || next.port !== config.port || next.tls !== config.tls
      || JSON.stringify(next.origins) !== JSON.stringify(config.origins));
    return result;
  }
  return {
    start,
    get enabled() { return config.enabled && !stopped; },
    allows: allowed,
    view() {
      const online = running();
      return { enabled: config.enabled, online, address: config.address, port: config.port,
        origins: [...config.origins], generated: config.tls?.generated, hasCertificate: Boolean(config.tls),
        endpoint: online ? 'https://' + config.address + ':' + config.port + SHARE_PATH : null,
        error: failure ?? (config.enabled && !online ? addressError().message : null),
        keys: config.keys.map(({ id, name, roots, enabled }) => ({ id, name, roots: [...roots], enabled })) };
    },
    manage(action, data) {
      const work = pending.then(() => update(action, data));
      pending = work.catch(() => {});
      return work;
    },
    async close() {
      stopped = true;
      await pending;
      await listener?.close();
      listener = null;
    },
  };
}
