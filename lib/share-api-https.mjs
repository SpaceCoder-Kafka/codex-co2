import https from 'node:https';
import { createSecureContext } from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { platformBridgePath } from './platform.mjs';
import { lanRequestAllowed, privateIPv4 } from './lan-network.mjs';
import { apiErrorResponse, apiFailure, validateApiRequest } from './share-api-access.mjs';

export const SHARE_PATH = '/api/v1/shares';
export const DEFAULT_API_PORT = 47831;
const MAX_BODY = 1024;

export function validateCertificate({ cert, key }, address) {
  if (!privateIPv4(address) || typeof cert !== 'string' || typeof key !== 'string' || cert.length > 32768
    || key.length > 16384 || !/^(?:\s*-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*)+$/.test(cert)) {
    throw new Error('invalid_tls');
  }
  const leaf = new X509Certificate(cert);
  if (!leaf.checkIP(address) || Date.parse(leaf.validFrom) > Date.now() || Date.parse(leaf.validTo) <= Date.now()) {
    throw new Error('invalid_tls');
  }
  createSecureContext({ cert, key, minVersion: 'TLSv1.2' });
  return leaf;
}

// No changes to any OS or browser trust store. The tool can explicitly trust
// this public certificate, or the owner can supply a trusted PEM pair instead.
export async function generateCertificate(runtimeDir, address) {
  if (!privateIPv4(address)) throw new Error('invalid_address');
  if (process.platform === 'win32') {
    const { stdout } = await promisify(execFile)(platformBridgePath(), ['--co2-platform', 'api-certificate', address],
      { timeout: 15000, windowsHide: true, maxBuffer: 16384 });
    const { ok, cert, key } = JSON.parse(stdout);
    if (!ok) throw new Error('invalid_tls');
    return { cert, key, generated: true };
  }
  const dir = await fs.mkdtemp(path.join(runtimeDir, 'api-tls-'));
  try {
    const config = ['[req]', 'distinguished_name=dn', 'prompt=no', 'x509_extensions=server',
      '[dn]', 'CN=' + address, '[server]', 'subjectAltName=IP:' + address,
      'basicConstraints=critical,CA:FALSE', 'extendedKeyUsage=serverAuth',
      'keyUsage=critical,digitalSignature,keyEncipherment', ''].join('\n');
    await fs.writeFile(path.join(dir, 'request.cnf'), config, { mode: 0o600 });
    await promisify(execFile)('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256',
      '-nodes', '-config', 'request.cnf', '-days', '365', '-keyout', 'server.key', '-out', 'server.crt'],
    { cwd: dir, timeout: 15000, windowsHide: true, env: { PATH: '/usr/bin:/bin', HOME: dir } });
    return { cert: await fs.readFile(path.join(dir, 'server.crt'), 'utf8'),
      key: await fs.readFile(path.join(dir, 'server.key'), 'utf8'), generated: true };
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

async function readInput(req) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')
    || req.headers['content-encoding'] || Number(req.headers['content-length']) > MAX_BODY) throw apiFailure('INVALID_REQUEST');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > MAX_BODY) throw apiFailure('INVALID_REQUEST');
    chunks.push(chunk);
  }
  try { return validateApiRequest(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))); }
  catch { throw apiFailure('INVALID_REQUEST'); }
}

export function shareRequestHandler({ address, port, origins, request }) {
  let active = 0;
  return async (req, res) => {
    const headers = { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8',
      'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', Vary: 'Origin' };
    const reply = (status, body) => {
      if (!res.destroyed) res.writeHead(status, headers).end(body ? JSON.stringify(body) : undefined);
    };
    const fail = error => {
      const { status, code, message, retryable } = apiErrorResponse(error);
      if (!req.complete) { headers.Connection = 'close'; req.resume(); }
      reply(status, { error: { code, message, retryable } });
    };
    if (!lanRequestAllowed(req, { address, port }) || req.url !== SHARE_PATH
      || req.headersDistinct?.host?.length !== 1 || req.headers.cookie) return fail(apiFailure('REQUEST_DENIED'));
    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (!origins.includes(origin) || req.headersDistinct.origin?.length !== 1) return fail(apiFailure('REQUEST_DENIED'));
      headers['Access-Control-Allow-Origin'] = origin;
    }
    if (req.method === 'OPTIONS') {
      if (!origin || req.headers['access-control-request-method'] !== 'POST'
        || (req.headers['access-control-request-headers'] ?? '').split(',').some(k =>
          !['authorization', 'content-type'].includes(k.trim().toLowerCase()))) return fail(apiFailure('REQUEST_DENIED'));
      headers['Access-Control-Allow-Methods'] = 'POST';
      headers['Access-Control-Allow-Headers'] = 'Authorization, Content-Type';
      if (req.headers['access-control-request-private-network'] === 'true') headers['Access-Control-Allow-Private-Network'] = 'true';
      return reply(204);
    }
    if (req.method !== 'POST') return fail(apiFailure('INVALID_REQUEST'));
    const bearer = /^Bearer ([A-Za-z0-9._~+/-]{16,256}={0,2})$/i.exec(req.headers.authorization ?? '');
    if (!bearer || req.headersDistinct.authorization?.length !== 1) return fail(apiFailure('INVALID_KEY'));
    if (active >= 24) return fail(apiFailure('TOO_MANY_REQUESTS'));
    active++;
    try {
      const input = await readInput(req);
      const { inviteUrl } = await request(bearer[1], input, () => !res.destroyed);
      reply(200, { inviteUrl });
    } catch (error) { fail(error); }
    finally { active--; }
  };
}

export async function startShareApiListener(options) {
  const { address, port, tls: { cert, key } } = options;
  if (!privateIPv4(address)) throw new Error('invalid_address');
  validateCertificate({ cert, key }, address);
  const server = https.createServer({ cert, key, minVersion: 'TLSv1.2', maxHeaderSize: 8192,
    headersTimeout: 8000, requestTimeout: 15000, handshakeTimeout: 8000 }, shareRequestHandler(options));
  server.maxConnections = 64;
  server.on('clientError', (_error, socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: address, port, exclusive: true }, resolve);
  });
  return { close() {
    const done = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    return done;
  } };
}
