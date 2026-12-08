#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { SPARKLE, sparkleDistribution } from './sparkle-distribution.mjs';
import { WINDOWS, peArchitecture, sha256, windowsAssetName, verifyWindowsInstallerPayload } from './windows-distribution.mjs';
import { WINDOWS_UPDATE_FEED, validateWindowsUpdatePayload, verifyWindowsUpdateFeed, windowsUpdateConfiguration, windowsUpdateURL } from '../lib/windows-updates.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2), options = {};
for (let i = 0; i < args.length; i++) {
  const key = args[i];
  if (['--initial', '--testing'].includes(key)) options[key.slice(2)] = true;
  else if (['--app', '--installer', '--output', '--previous-feed', '--key-file'].includes(key) && args[i + 1] && !args[i + 1].startsWith('--')) options[key.slice(2)] = args[++i];
  else throw new Error('Usage: npm run updates:prepare:windows -- --app <directory> --installer <setup.exe> --output <windows-x64.json> (--initial | --previous-feed <signed-feed.json>) [--key-file <Ed25519-seed-file>] [--testing]');
}
if (!options.app || !options.installer || !options.output || Boolean(options.initial) === Boolean(options['previous-feed'])) throw new Error('Provide app, installer, output, and exactly one of --initial or --previous-feed');
const app = path.resolve(options.app), installer = path.resolve(options.installer), output = path.resolve(options.output);
if (path.basename(output) !== 'windows-x64.json' || output === path.resolve(options['previous-feed'] ?? '') || output === installer || output.startsWith(app + path.sep)) throw new Error('Write the feed to a separate windows-x64.json outside the bundle and previous feed');
if (await fs.lstat(output).catch(error => { if (error.code !== 'ENOENT') throw error; })) throw new Error('Refusing to overwrite an existing Windows update feed');
const manifest = JSON.parse(await fs.readFile(path.join(app, 'resources/manifest.json'), 'utf8'));
windowsUpdateConfiguration(manifest, { testing: Boolean(options.testing) });
if (Boolean(manifest.updater.testing) !== Boolean(options.testing) || Boolean(options.testing) !== (manifest.distributable === false)) throw new Error('Windows bundle/update testing mode mismatch');
if (manifest.buildOrigin?.local === true && !options.testing) throw new Error('Local builds cannot be published as Windows updates; rebuild at the release tag or set CO2_BUILD_RELEASE=1');
if (manifest.updater.feedURL !== WINDOWS_UPDATE_FEED && !options.testing) throw new Error('Unexpected Windows release feed');
if (path.basename(installer) !== windowsAssetName(manifest)) throw new Error('Windows installer name does not match bundle metadata');
execFileSync(process.execPath, [path.join(root, 'scripts/check-windows-bundle.mjs'), app], { stdio: 'inherit' });
const installerSize = (await fs.stat(installer)).size;
if (installerSize <= 0 || installerSize > 1024 * 1024 * 1024) throw new Error('Windows installer exceeds the supported update size');
const bytes = await fs.readFile(installer), checksum = await fs.readFile(installer + '.sha256', 'utf8');
const source = JSON.parse(await fs.readFile(installer + '.source.json', 'utf8'));
if (checksum !== `${sha256(bytes)}  ${path.basename(installer)}\n` || source.sourceSHA256 !== manifest.source.sha256 || JSON.stringify(source.files) !== JSON.stringify(manifest.source.files)) throw new Error('Windows installer checksum/source inventory mismatch');
if (peArchitecture(bytes) !== 'x86') throw new Error('Expected the NSIS x86 bootstrap for a Windows x64 installer');
await fs.mkdir(path.join(root, '.coop'), { recursive: true, mode: 0o700 });
if (process.platform !== 'win32') await fs.chmod(path.join(root, '.coop'), 0o700);
await verifyWindowsInstallerPayload({ app, installer, stagingRoot: path.join(root, '.coop/build-cache/windows') });
let previousItems = [];
if (options['previous-feed']) previousItems = verifyWindowsUpdateFeed(await fs.readFile(path.resolve(options['previous-feed'])), manifest.updater.publicKey).items;
if (previousItems.some(item => BigInt(item.build) >= BigInt(manifest.build))) throw new Error('Windows release build must increase globally across channels');
const item = { version: manifest.version, build: manifest.build, channel: manifest.channel, minimumWindowsBuild: manifest.minimumWindowsBuild ?? WINDOWS.minimumBuild,
  url: windowsUpdateURL(manifest), size: bytes.length, sha256: sha256(bytes) };
const payload = Buffer.from(JSON.stringify(validateWindowsUpdatePayload({ formatVersion: 1, platform: 'win32', architecture: 'x64', items: [item, ...previousItems] })));
let signature;
if (options['key-file']) {
  const seedText = (await fs.readFile(path.resolve(options['key-file']), 'utf8')).trim();
  if (!/^[A-Za-z0-9+/]{43}=$/.test(seedText) || Buffer.from(seedText, 'base64').length !== 32) throw new Error('Expected a 32-byte Ed25519 private seed');
  const privateKey = createPrivateKey({ format: 'der', type: 'pkcs8', key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seedText, 'base64')]) });
  if (Buffer.from(createPublicKey(privateKey).export({ format: 'jwk' }).x, 'base64url').toString('base64') !== manifest.updater.publicKey) throw new Error('Windows signing key does not match bundle public key');
  signature = sign(null, payload, privateKey).toString('base64');
} else {
  if (options.testing || process.platform !== 'darwin') throw new Error('Provide an explicit --key-file; only production macOS signing may use the dedicated Sparkle Keychain account');
  const cache = path.join(root, '.coop/build-cache'); await fs.mkdir(cache, { recursive: true, mode: 0o700 }); await fs.chmod(path.join(root, '.coop'), 0o700);
  const temporary = await fs.mkdtemp(path.join(cache, 'windows-feed-'));
  try {
    const file = path.join(temporary, 'payload.json'); await fs.writeFile(file, payload, { mode: 0o600 });
    const { distribution } = await sparkleDistribution(cache);
    signature = execFileSync(path.join(distribution, 'bin/sign_update'), ['--account', SPARKLE.account, '-p', file], { encoding: 'utf8' }).trim();
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
}
const envelope = JSON.stringify({ payload: payload.toString('base64'), signature }, null, 2) + '\n';
verifyWindowsUpdateFeed(envelope, manifest.updater.publicKey);
await fs.mkdir(path.dirname(output), { recursive: true }); await fs.writeFile(output, envelope, { flag: 'wx' });
console.log(JSON.stringify({ prepared: output, version: item.version, build: item.build, channel: item.channel, distributable: !options.testing,
  sourceSHA256: manifest.source.sha256, published: false, next: 'Publish the matching installer and provenance assets, then publish this signed feed unchanged at updates/v2/windows-x64.json. Keep the previous signed feed for the next preparation.' }));
