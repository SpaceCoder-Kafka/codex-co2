import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { checkWindowsUpdate, downloadWindowsUpdate, selectWindowsUpdate, verifyWindowsUpdateFeed,
  validateWindowsUpdatePayload, WINDOWS_UPDATE_FEED, windowsUpdateConfiguration, windowsUpdateURL } from '../lib/windows-updates.mjs';
import { verifyWindowsInstallerPayload, windowsReleaseConfiguration } from '../scripts/windows-distribution.mjs';

const pair = generateKeyPairSync('ed25519');
const publicKey = Buffer.from(pair.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
const installer = Buffer.from('Synthetic installer bytes. Never executed.');
const item = (build = '53', channel = 'stable', changes = {}) => {
  const release = { version: '0.7.1', build, channel };
  return { ...release, minimumWindowsBuild: 17763, url: windowsUpdateURL(release), size: installer.length,
    sha256: createHash('sha256').update(installer).digest('hex'), ...changes };
};
const payload = (items = [item()]) => ({ formatVersion: 1, platform: 'win32', architecture: 'x64', items });
const signed = body => {
  const bytes = Buffer.from(JSON.stringify(body));
  return JSON.stringify({ payload: bytes.toString('base64'), signature: sign(null, bytes, pair.privateKey).toString('base64') });
};
const manifest = { platform: 'win32', architecture: 'x64', version: '0.7.0', build: '52', channel: 'stable',
  updater: { automatic: false, feedURL: WINDOWS_UPDATE_FEED, publicKey, interval: 86400 } };
async function temporary(run) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'co2-synthetic-windows-update-'));
  try { return await run(directory); } finally { await fs.rm(directory, { recursive: true, force: true }); }
}

test('Windows signed feed verifies original payload bytes and rejects tampering, invalid keys and signatures', () => {
  const feed = signed(payload());
  assert.deepEqual(verifyWindowsUpdateFeed(feed, publicKey), payload());
  const tampered = JSON.parse(feed); tampered.payload = Buffer.from(JSON.stringify(payload([item('99')]))).toString('base64');
  assert.throws(() => verifyWindowsUpdateFeed(JSON.stringify(tampered), publicKey), /signature verification/);
  assert.throws(() => verifyWindowsUpdateFeed(feed, Buffer.alloc(32, 2).toString('base64')), /signature verification/);
  assert.throws(() => verifyWindowsUpdateFeed(feed, 'invalid'), /public key/);
  assert.throws(() => verifyWindowsUpdateFeed(JSON.stringify({ ...JSON.parse(feed), extra: true }), publicKey), /envelope/);
  assert.throws(() => verifyWindowsUpdateFeed(Buffer.alloc(1024 * 1024 + 1), publicKey), /too large/);
});

test('signed Windows feeds bind exact platform, architecture, artifact path, names, sizes and hashes', () => {
  for (const changes of [{ platform: 'darwin' }, { architecture: 'arm64' }, { formatVersion: 2 }, { items: [] }, { items: [item(), item()] }]) {
    assert.throws(() => verifyWindowsUpdateFeed(signed({ ...payload(), ...changes }), publicKey));
  }
  for (const changes of [{ build: '0' }, { build: '9007199254740992' }, { url: 'https://example.invalid/installer.exe' },
    { url: item().url + '?download=1' }, { url: item().url.replace('/v0.7.1/', '/v0.7.0/') },
    { url: item().url.replace('windows-x64', 'windows-arm64') }, { url: item().url.replace('https:', 'http:') },
    { channel: 'beta' }, { size: 0 }, { size: 1024 * 1024 * 1024 + 1 }, { sha256: 'bad' }, { minimumWindowsBuild: 17000 }]) {
    assert.throws(() => verifyWindowsUpdateFeed(signed(payload([item('53', 'stable', changes)])), publicKey));
  }
});

test('Windows candidates use increasing global builds and respect stable, preview and OS compatibility', () => {
  const feed = payload([item('53'), item('54', 'preview'), item('55', 'stable', { minimumWindowsBuild: 26100 })]);
  assert.equal(selectWindowsUpdate(feed, { ...manifest, windowsBuild: 19045 }).build, '53');
  assert.equal(selectWindowsUpdate(feed, { ...manifest, channel: 'preview', windowsBuild: 19045 }).build, '54');
  assert.equal(selectWindowsUpdate(feed, { ...manifest, windowsBuild: 26100 }).build, '55');
  assert.equal(selectWindowsUpdate(feed, { ...manifest, build: '55', windowsBuild: 26100 }), null);
  assert.equal(selectWindowsUpdate(payload([item('51')]), manifest), null);
  assert.throws(() => selectWindowsUpdate(payload([item('53', 'stable', { minimumWindowsBuild: 26100 })]), { ...manifest, windowsBuild: 19045 }), error => error.code === 'WINDOWS_UPDATE_UNSUPPORTED');
  // Build is authoritative even when a release resets its display version.
  const reset = item('56', 'stable', { version: '0.1.0' }); reset.url = windowsUpdateURL(reset);
  assert.equal(selectWindowsUpdate(payload([reset]), manifest).build, '56');
});

test('production Windows update configuration is fixed and test loopback requires an undistributable explicit mode', () => {
  assert.deepEqual(windowsUpdateConfiguration(manifest), manifest.updater);
  for (const updater of [{ feedURL: 'https://example.invalid/feed' }, { automatic: true }, { interval: 1 }, { publicKey: '' }]) {
    assert.throws(() => windowsUpdateConfiguration({ ...manifest, updater: { ...manifest.updater, ...updater } }), /configuration/);
  }
  const local = { ...manifest, distributable: false, updater: { ...manifest.updater, testing: true, feedURL: 'http://127.0.0.1:1234/feed' } };
  assert.throws(() => windowsUpdateConfiguration(local), /configuration/);
  assert.equal(windowsUpdateConfiguration(local, { testing: true }).feedURL, local.updater.feedURL);
  assert.throws(() => windowsUpdateConfiguration({ ...local, distributable: true }, { testing: true }), /configuration/);
});

test('Windows release builds embed the shared public key and fail closed on arbitrary feed overrides', () => temporary(async directory => {
  await fs.mkdir(path.join(directory, 'macos'));
  await fs.writeFile(path.join(directory, 'macos/release.json'), JSON.stringify({ build: '52', channel: 'stable', repository: 'SpaceCoder-Kafka/codex-co2', publicKey }));
  await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ version: '0.7.0' }));
  const release = await windowsReleaseConfiguration(directory, {});
  assert.equal(release.updater.feedURL, WINDOWS_UPDATE_FEED); assert.equal(release.updater.publicKey, publicKey);
  await assert.rejects(windowsReleaseConfiguration(directory, { CO2_UPDATE_FEED_URL: 'http://127.0.0.1:1234/feed' }));
  assert.equal((await windowsReleaseConfiguration(directory, { CO2_BUILD_UPDATE_TESTING: '1', CO2_UPDATE_FEED_URL: 'http://127.0.0.1:1234/feed' })).testing, true);
}));

test('checks fetch only the embedded feed, verify before selecting and reject redirected feeds', async () => {
  const fetchImpl = async (url, options) => {
    assert.equal(url, WINDOWS_UPDATE_FEED); assert.equal(options.redirect, 'manual');
    return new Response(signed(payload()), { status: 200 });
  };
  assert.equal((await checkWindowsUpdate(manifest, { fetchImpl })).build, '53');
  await assert.rejects(checkWindowsUpdate(manifest, { fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'https://example.invalid/feed' } }) }), /redirect limit/);
  await assert.rejects(checkWindowsUpdate(manifest, { fetchImpl: async () => new Response(signed(payload()), { status: 503 }) }), /HTTP 503/);
});

test('Windows downloads follow only HTTPS release redirects and exclusively publish verified installer bytes', () => temporary(async directory => {
  const urls = [], progresses = [];
  const fetchImpl = async (url, options) => {
    urls.push(url); assert.equal(options.redirect, 'manual');
    if (urls.length === 1) return new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/synthetic/installer?token=synthetic' } });
    return new Response(installer, { headers: { 'content-length': String(installer.length) } });
  };
  assert.deepEqual(await downloadWindowsUpdate(item(), directory, { fetchImpl, progress: value => progresses.push(value) }), { fileName: 'installer.exe', sha256: item().sha256 });
  assert.equal(urls[0], item().url); assert.equal(progresses.at(-1), 1);
  assert.deepEqual(await fs.readFile(path.join(directory, 'installer.exe')), installer);
  assert.deepEqual(await fs.readdir(directory), ['installer.exe']);
  await assert.rejects(downloadWindowsUpdate(item(), directory, { fetchImpl }), /already exists/);
}));

test('Windows failed, redirected, truncated or oversized downloads never leave an executable', async () => {
  for (const fetchImpl of [
    async () => new Response(Buffer.from('tampered')),
    async () => new Response(installer.subarray(1)),
    async () => new Response(Buffer.concat([installer, Buffer.from('extra')])),
    async () => new Response(installer, { headers: { 'content-length': '1' } }),
    async () => new Response(null, { status: 302, headers: { location: 'http://release-assets.githubusercontent.com/installer' } }),
    async () => new Response(null, { status: 302, headers: { location: 'https://example.invalid/installer.exe' } }),
    async () => new Response(null, { status: 302, headers: { location: item().url } }),
  ]) await temporary(async directory => {
    await assert.rejects(downloadWindowsUpdate(item(), directory, { fetchImpl }));
    assert.deepEqual(await fs.readdir(directory), []);
  });
});

test('Windows downloader refuses symlink staging directories and occupied part paths', { skip: process.platform === 'win32' }, () => temporary(async directory => {
  const linked = path.join(directory, 'linked'); await fs.symlink(directory, linked);
  await assert.rejects(downloadWindowsUpdate(item(), linked), /native-created/);
  const occupied = path.join(directory, 'installer.part'); await fs.writeFile(occupied, 'occupied');
  await assert.rejects(downloadWindowsUpdate(item(), directory), /EEXIST/);
  assert.equal(await fs.readFile(occupied, 'utf8'), 'occupied');
}));


test('NSIS extraction proves exact bundle contents rather than trusting adjacent sidecars', () => temporary(async directory => {
  const app = path.join(directory, 'app'), stagingRoot = path.join(directory, 'staging');
  await fs.mkdir(path.join(app, 'resources'), { recursive: true });
  await fs.writeFile(path.join(app, 'CodexCo2.exe'), 'synthetic app binary');
  await fs.writeFile(path.join(app, 'resources/manifest.json'), 'synthetic bundle manifest');
  const extract = async (_installer, output) => {
    await fs.cp(app, output, { recursive: true });
    await fs.mkdir(path.join(output, '$PLUGINSDIR')); await fs.writeFile(path.join(output, '$PLUGINSDIR/System.dll'), 'NSIS plugin');
  };
  await verifyWindowsInstallerPayload({ app, installer: 'synthetic.exe', stagingRoot, extract });
  await assert.rejects(verifyWindowsInstallerPayload({ app, installer: 'synthetic.exe', stagingRoot, extract: async (file, output) => {
    await extract(file, output); await fs.writeFile(path.join(output, 'CodexCo2.exe'), 'a different app binary');
  } }), /payload differs/);
  await assert.rejects(verifyWindowsInstallerPayload({ app, installer: 'synthetic.exe', stagingRoot, extract: async (file, output) => {
    await extract(file, output); await fs.writeFile(path.join(output, 'extra.exe'), 'an unexpected binary');
  } }), /payload differs/);
  await assert.rejects(verifyWindowsInstallerPayload({ app, installer: 'synthetic.exe', stagingRoot, sevenZip: path.join(directory, 'missing-extractor') }), /Install 7-Zip/);
  assert.deepEqual(await fs.readdir(stagingRoot), []);
}));


test('cancelled Windows downloads remove partial bytes and do not publish a result', () => temporary(async directory => {
  const cancellation = new AbortController();
  const fetchImpl = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(installer.subarray(0, 1));
      cancellation.abort(new Error('Synthetic cancellation'));
      controller.enqueue(installer.subarray(1)); controller.close();
    }
  }));
  await assert.rejects(downloadWindowsUpdate(item(), directory, { fetchImpl, signal: cancellation.signal }), /Synthetic cancellation/);
  assert.deepEqual(await fs.readdir(directory), []);
}));
