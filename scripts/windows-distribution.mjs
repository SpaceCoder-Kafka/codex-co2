import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { WINDOWS_UPDATE_FEED, WINDOWS_UPDATE_INTERVAL, validWindowsUpdateKey, windowsUpdateConfiguration } from '../lib/windows-updates.mjs';

export const WINDOWS = Object.freeze({ architecture: 'x64', runtime: 'win-x64', minimumBuild: 17763,
  nodeVersion: '22.23.3', cloudflaredVersion: '2026.10.1',
  cloudflaredSHA256: '4d2490e74082c5d48dbfedaf92576fa5bd1702379ab88eb7faa0cfbe8dc891b6',
  dotnetSDK: '8.0.426', dotnetRuntime: '8.0.32', webView2SDK: '1.0.3537.50',
  nugetArchiveSHA512: Object.freeze({
    'microsoft.web.webview2': 'QWnduPtmvtQjH07KtLRQgyYa857P1/cyM8stgy052d53P6WoN4mngtL0bGhs+0DyivdYVirm0GOfaRSM7bcc6w==',
    'microsoft.netcore.app.runtime.win-x64': 'I7aVEenFvsRc2xeTBu3iyy2SG9PmA+XQjIXt3SrdL+G+QP7dt/QJlTnqW13kMSSLPv8q/h+cxaGIEHP6ExUwDg==',
    'microsoft.windowsdesktop.app.runtime.win-x64': 'uvjRYtXc8PFhIRyjfqs2zo99jqtaaLrKw5yyFUZpNQm+O3M9YsyRe6o9cFTsRZDHtKqzY4CE+V+JQvfOF6cDgA=='
  }) });
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export function windowsAssetName({ version, build, channel }, suffix = 'setup.exe') {
  if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[1-9]\d*$/.test(build) || !['preview', 'stable'].includes(channel)
      || !['setup.exe', 'portable.zip'].includes(suffix)) throw new Error('Invalid Windows release metadata');
  return `Codex-Co2-${version}-build${build}-windows-x64${channel === 'preview' ? '-preview' : ''}-${suffix}`;
}
export function peArchitecture(bytes) {
  if (bytes.length < 64 || bytes.toString('ascii', 0, 2) !== 'MZ') throw new Error('Expected a Windows PE executable');
  const offset = bytes.readUInt32LE(60);
  if (offset < 64 || offset + 24 > bytes.length || bytes.toString('ascii', offset, offset + 4) !== 'PE\0\0') throw new Error('Invalid Windows PE header');
  const machine = bytes.readUInt16LE(offset + 4);
  return machine === 0x8664 ? 'x64' : machine === 0x14c ? 'x86' : machine === 0xaa64 ? 'arm64' : 'unknown';
}
export async function fileInventory(directory, prefix = '') {
  const inventory = {};
  for (const entry of (await fs.readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const absolute = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Windows distribution contains a symlink: ${relative}`);
    if (/(^|\/)(\.coop|auth\.json|server\.json|host-service\.json|sessions|desktop-profile|relay-registration\.json)(\/|$)/i.test(relative)
        || /\.(jsonl|sqlite|db|key|pem|pfx|p12)$/i.test(relative)) throw new Error(`Private file in Windows distribution: ${relative}`);
    if (entry.isDirectory()) Object.assign(inventory, await fileInventory(absolute, relative));
    else if (entry.isFile()) inventory[relative] = sha256(await fs.readFile(absolute));
    else throw new Error(`Unexpected Windows distribution entry: ${relative}`);
  }
  return inventory;
}

export async function windowsReleaseConfiguration(root, env = process.env) {
  const release = JSON.parse(await fs.readFile(path.join(root, 'macos/release.json'), 'utf8'));
  const { version } = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  windowsAssetName({ ...release, version });
  if (!Number.isSafeInteger(Number(release.build)) || release.repository !== 'SpaceCoder-Kafka/codex-co2') throw new Error('Invalid Windows release metadata');
  const testing = env.CO2_BUILD_UPDATE_TESTING === '1';
  const publicKey = env.CO2_UPDATE_PUBLIC_KEY ?? release.publicKey;
  if (!validWindowsUpdateKey(publicKey)) throw new Error('Windows releases require a valid update signing public key');
  const updater = { automatic: false, feedURL: env.CO2_UPDATE_FEED_URL ?? WINDOWS_UPDATE_FEED, publicKey, interval: WINDOWS_UPDATE_INTERVAL,
    ...(testing ? { testing: true } : {}) };
  windowsUpdateConfiguration({ ...release, version, platform: 'win32', architecture: 'x64', updater, distributable: !testing }, { testing });
  return { ...release, version, testing, updater };
}

// Sidecars alone cannot show what an NSIS installer actually contains. Extract
// without running it and compare the entire payload against the verified app.
export async function verifyWindowsInstallerPayload({ app, installer, stagingRoot,
  sevenZip = process.env.CO2_BUILD_7Z ?? (process.platform === 'darwin' ? '7zz' : '7z'), extract }) {
  await fs.mkdir(stagingRoot, { recursive: true, mode: 0o700 });
  const directory = await fs.mkdtemp(path.join(stagingRoot, 'installer-payload-'));
  try {
    if (extract) await extract(installer, directory);
    else {
      try { execFileSync(sevenZip, ['x', '-y', '-o' + directory, installer], { encoding: 'utf8', stdio: 'pipe', timeout: 180000 }); }
      catch (error) { throw new Error('Cannot verify NSIS payload. Install 7-Zip or set CO2_BUILD_7Z to a compatible executable.', { cause: error }); }
    }
    const expected = await fileInventory(app), actual = await fileInventory(directory);
    // NSIS's extraction format also exposes its installer plugins and generated
    // uninstaller. They are not files copied from APP_DIR by the installer.
    for (const name of Object.keys(actual)) {
      if (name.startsWith('$PLUGINSDIR/') || /^(?:\[NSIS\]\.nsi|uninstall\.exe)$/i.test(name)) delete actual[name];
    }
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('NSIS installer payload differs from the verified Windows bundle');
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}
