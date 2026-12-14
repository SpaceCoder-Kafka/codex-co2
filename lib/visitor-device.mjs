import { lookupService } from 'node:dns/promises';
import { privateIPv4 } from './lan-network.mjs';

// Match more specific clients first. A browser can advertise several engines
// and platforms in the same header. Never forward the raw header or versions.
const platforms = [
  ['iPad', /\biPad\b|Macintosh.*Mobile\//i],
  ['iPhone', /\biPhone\b/i],
  ['Android', /\bAndroid\b/i],
  ['ChromeOS', /\bCrOS\b/i],
  ['Windows', /\bWindows\b/i],
  ['macOS', /\bMacintosh\b|\bMac OS X\b/i],
  ['Linux', /\bLinux\b/i],
];
const browsers = [
  ['DingTalk', /\bDingTalk\//i],
  ['WeChat', /\bMicroMessenger\//i],
  ['Edge', /\bEdg(?:e|A|iOS)?\//i],
  ['Opera', /\b(?:OPR|OPiOS)\//i],
  ['Firefox', /\b(?:Firefox|FxiOS)\//i],
  ['Chrome', /\b(?:Chrome|CriOS|HeadlessChrome)\//i],
  ['Safari', /\bVersion\/.*\bSafari\//i],
];

export function requestDevice(req, lan) {
  const ua = req.headers['user-agent'] ?? '';
  const match = rules => rules.find(([, pattern]) => pattern.test(ua))?.[0];
  return visitorDevice({ platform: match(platforms), browser: match(browsers),
    address: lan ? req.socket.remoteAddress?.replace(/^::ffff:/i, '') : undefined }, lan);
}

// Treat relay metadata as display hints only. An external relay cannot supply
// a hostname, trigger a lookup or make arbitrary text into a message author.
export function visitorDevice(input, intranetOnly) {
  const device = {};
  if (platforms.some(([name]) => name === input?.platform)) device.platform = input.platform;
  if (browsers.some(([name]) => name === input?.browser)) device.browser = input.browser;
  if (intranetOnly && privateIPv4(input?.address)) device.address = input.address;
  return Object.keys(device).length ? device : undefined;
}

export function deviceLabel(device) {
  const platform = device?.platform === 'macOS' ? 'Mac' : device?.platform;
  return [platform, device?.browser].filter(Boolean).join(' · ') || '访客';
}

function computerName(hostname) {
  if (typeof hostname !== 'string' || hostname.length > 254) return;
  const name = hostname.replace(/\.$/, '').replace(/\.local$/i, '');
  if (!name || name.length > 253 || /^(?:localhost(?:\.|$)|[\d.]+$)/i.test(name)
    || !name.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return;
  return name;
}

// OS reverse lookups cannot be cancelled. Bound actual outstanding work even
// after the UI deadline, and share lookups across simultaneous tabs.
export function createVisitorResolver(lookup = lookupService, timeoutMs = 1500) {
  const pending = new Map();
  return async address => {
    if (!privateIPv4(address)) return;
    if (pending.has(address)) return pending.get(address);
    if (pending.size >= 2) return;
    let timer;
    const result = Promise.resolve().then(() => lookup(address, 0))
      .then(record => computerName(record.hostname)).catch(() => undefined)
      .finally(() => { clearTimeout(timer); pending.delete(address); });
    const deadline = new Promise(resolve => { timer = setTimeout(resolve, timeoutMs).unref(); });
    pending.set(address, Promise.race([result, deadline]));
    return pending.get(address);
  };
}
