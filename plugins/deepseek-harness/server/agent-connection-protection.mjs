import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const SERVICE = 'codex-co2-agent-resume-v2';
const MAX_OUTPUT_BYTES = 512 * 1024;
const KEY = /^[A-Za-z0-9_-]{43}$/;
const SEALED = /^[A-Za-z0-9_-]+$/;
const POWERSHELL = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$request = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$buffer = [Convert]::FromBase64String($request.value)
$entropy = [Convert]::FromBase64String($request.context)
$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
if ($request.action -eq 'protect') {
  $result = [System.Security.Cryptography.ProtectedData]::Protect($buffer, $entropy, $scope)
} else {
  $result = [System.Security.Cryptography.ProtectedData]::Unprotect($buffer, $entropy, $scope)
}
[Console]::Out.Write([Convert]::ToBase64String($result))
`;

function command(binary, args, input, env) {
  const result = spawnSync(binary, args, { input, env, encoding: 'utf8', windowsHide: true, timeout: 4000, maxBuffer: MAX_OUTPUT_BYTES });
  // OS tools can print supplied data, so their output and errors stay private.
  return result.status === 0 ? result.stdout.trim() : null;
}

function selectedEnvironment(names) {
  return Object.fromEntries(names.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]));
}

function keychain(profile) {
  const security = '/usr/bin/security';
  const env = { PATH: '/usr/bin:/bin', LANG: 'C' };
  const lookup = () => command(security, ['find-generic-password', '-s', SERVICE, '-a', profile, '-w'], undefined, env);
  return { lookup, create(key) {
    // Interactive security reads a command on stdin. Only constant or strictly
    // base64url/hex words are interpolated. A duplicate never replaces a key.
    command(security, ['-i'], `add-generic-password -s ${SERVICE} -a ${profile} -w ${key}\n`, env);
  } };
}

function secretService(profile) {
  const binary = '/usr/bin/secret-tool';
  const env = selectedEnvironment(['HOME', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'DISPLAY', 'WAYLAND_DISPLAY', 'LANG']);
  const attributes = ['service', SERVICE, 'profile', profile];
  return {
    lookup: () => command(binary, ['lookup', ...attributes], undefined, env),
    create: key => command(binary, ['store', '--label', 'Codex Co² Agent reconnection', ...attributes], key, env),
  };
}

function windowsProtection(profile) {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  if (!/^[A-Za-z]:\\[^"\r\n]+$/.test(systemRoot)) return null;
  const binary = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const env = selectedEnvironment(['SystemRoot', 'WINDIR', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP']);
  const context = Buffer.from(profile, 'hex').toString('base64');
  const transform = (action, value) => {
    const input = JSON.stringify({ action, value: value.toString('base64'), context });
    const result = command(binary, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', POWERSHELL], input, env);
    if (!result || !/^[A-Za-z0-9+/]+={0,2}$/.test(result)) throw new Error('Windows credential protection unavailable');
    return Buffer.from(result, 'base64');
  };
  return {
    seal: bytes => transform('protect', bytes).toString('base64url'),
    open(sealed) {
      if (!SEALED.test(sealed)) throw new Error('Invalid protected connection data');
      return transform('unprotect', Buffer.from(sealed, 'base64url'));
    },
  };
}

export function aesConnectionProtection(profile, keyFor) {
  const aad = Buffer.from(`${SERVICE}/${profile}`);
  return {
    seal(bytes) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', keyFor(true), nonce);
      cipher.setAAD(aad);
      const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]);
      return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url');
    },
    open(sealed) {
      if (!SEALED.test(sealed)) throw new Error('Invalid protected connection data');
      const bytes = Buffer.from(sealed, 'base64url');
      if (bytes.length <= 28) throw new Error('Invalid protected connection data');
      const decipher = createDecipheriv('aes-256-gcm', keyFor(false), bytes.subarray(0, 12));
      decipher.setAAD(aad);
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
    },
  };
}

export function createConnectionProtection(directory) {
  const profile = createHash('sha256').update(directory).digest('hex');
  if (process.platform === 'win32') return windowsProtection(profile);
  const vault = process.platform === 'darwin' ? keychain(profile) : process.platform === 'linux' ? secretService(profile) : null;
  if (!vault) return null;
  let key;
  return aesConnectionProtection(profile, create => {
    if (key) return key;
    let value = vault.lookup();
    if (value === null && create) {
      vault.create(randomBytes(32).toString('base64url'));
      value = vault.lookup();
    }
    if (!value || !KEY.test(value)) throw new Error('OS credential storage unavailable');
    key = Buffer.from(value, 'base64url');
    return key;
  });
}
