import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import os from 'node:os';

// Only the provider-issued name of a Quick Tunnel is eligible. No custom
// hostname, port, path, invitation or guest probe ID goes to the resolver.
const quickOrigin = /^https:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com)$/;
const reserved = new BlockList();
for (const subnet of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
  '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24',
  '203.0.113.0/24', '224.0.0.0/3', '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20']) {
  const [address, bits] = subnet.split('/');
  reserved.addSubnet(address, Number(bits), isIP(address) === 6 ? 'ipv6' : 'ipv4');
}

function publicAddress(value, family) {
  return typeof value === 'string' && isIP(value) === family && (family === 4
    ? !reserved.check(value) : /^[23][a-f0-9]{3}:/i.test(value) && !value.includes('%') && !reserved.check(value, 'ipv6'));
}

// Direct AAAA queries don't honor the system resolver's address-configuration
// filter. Link-local IPv6 alone cannot reach a public IPv6 endpoint.
function hasConfiguredIPv6() {
  try {
    return Object.values(os.networkInterfaces()).some(list => list?.some(info =>
      info.family === 'IPv6' && !info.internal && !/^fe[89ab]/i.test(info.address)));
  } catch { return true; }
}

const requestedFamily = options => typeof options === 'number' ? options : options?.family;

// Even when HTTPS reused a live socket, WSS needs a new one. Give it the
// same public peer for this probe only. It still authenticates the original
// host and has to return the right relay-specific probe ID.
export function quickTunnelGuestLookup(origin, address, lookup) {
  const host = quickOrigin.exec(origin)?.[1], family = isIP(address);
  if (!host || !family || !publicAddress(address, family)) return lookup;
  return (name, options, callback) => {
    const wanted = requestedFamily(options);
    if (name !== host || (wanted && wanted !== family)) return lookup(name, options, callback);
    queueMicrotask(() => options?.all ? callback(null, [{ address, family }]) : callback(null, address, family));
  };
}

function addresses(body, host, family) {
  const answer = JSON.parse(body);
  const type = family === 4 ? 1 : 28;
  const matches = record => record?.type === type && (record.name === host || record.name === host + '.');
  if (answer?.Status !== 0 || answer.TC !== false || answer.Question?.length !== 1 || !matches(answer.Question[0])
    || !Array.isArray(answer.Answer)) return [];
  return answer.Answer.filter(rr => matches(rr) && publicAddress(rr.data, family))
    .slice(0, 8).map(rr => ({ address: rr.data, family }));
}

function query(host, family, signal) {
  const url = new URL('https://cloudflare-dns.com/dns-query');
  url.searchParams.set('name', host);
  url.searchParams.set('type', family === 4 ? 'A' : 'AAAA');
  return new Promise(resolve => {
    // Ordinary certificate verification, no redirects and no recursive use
    // of this lookup function for the DNS service itself.
    const req = https.get(url, { agent: false, signal, headers: { accept: 'application/dns-json' } }, res => {
      const fail = () => { resolve([]); res.destroy(); };
      res.on('error', () => resolve([]));
      if (res.statusCode !== 200 || res.headers['content-type']?.split(';')[0].trim() !== 'application/dns-json') return fail();
      let body = '';
      res.on('data', chunk => {
        body += chunk;
        if (body.length > 16384) fail();
      });
      res.on('end', () => {
        try { resolve(addresses(body, host, family)); } catch { resolve([]); }
      });
    });
    req.on('error', () => resolve([]));
  });
}

async function resolveQuickTunnel(host, signal) {
  const stop = new AbortController();
  const deadline = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(2500)]);
  let timer;
  try {
    const records = await Promise.all([4, 6].map(async family => {
      const result = await query(host, family, deadline);
      // Don't strand a usable answer behind a stalled second family.
      if (result.length && (family === 4 || hasConfiguredIPv6())) timer ??= setTimeout(() => stop.abort(), 75);
      return result;
    }));
    return records.flat();
  } finally { clearTimeout(timer); stop.abort(); }
}

// One lookup function per HTTPS + WSS probe. The public DNS answer is never
// installed globally or retained between probes. The URL, Host, TLS SNI and
// certificate checks all keep using the original name.
export function quickTunnelLookup(origin, lookup, signal, onFallback) {
  const host = quickOrigin.exec(origin)?.[1];
  if (!host) return lookup;
  let pending;
  return (name, options, callback) => {
    if (name !== host) return lookup(name, options, callback);
    lookup(name, options, (error, address, family) => {
      const wanted = requestedFamily(options);
      const onlyV6 = !error && (options?.all ? address?.length && address.every(r => r.family === 6) : family === 6);
      const needIPv4 = onlyV6 && wanted !== 6 && !hasConfiguredIPv6();
      const original = () => callback(error, address, family);
      if (signal.aborted || (!needIPv4 && !['ENOTFOUND', 'EAI_AGAIN'].includes(error?.code))) return original();
      if (!pending) {
        onFallback?.();
        pending = resolveQuickTunnel(host, signal);
      }
      pending.then(records => {
        const target = needIPv4 ? 4 : wanted;
        const candidates = target === 4 || target === 6 ? records.filter(r => r.family === target) : records;
        if (signal.aborted || !candidates.length) return original();
        if (options?.all) callback(null, candidates);
        else callback(null, candidates[0].address, candidates[0].family);
      }, original);
    });
  };
}
