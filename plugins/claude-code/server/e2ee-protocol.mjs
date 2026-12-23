// End-to-end encryption between the owner's helper and each guest browser.
// This module is shared verbatim by Node (node:crypto primitives) and the guest
// page (vendored noble primitives). It must not import platform APIs.
//
// Threat model: the relay, TLS terminators and LAN observers can read and
// replay every frame but never learn the invitation key `k`, which travels only
// in the invitation fragment. Code delivered by the relay is still trusted; this
// layer does not defend against an active party that rewrites the guest page.
export const E2EE_VERSION = 1;
// `ack` carries only download acknowledgements from a guest, with its own relay budget.
export const LANES = Object.freeze(['default', 'upload', 'ack', 'resource']);
const MAX_CIPHERTEXT_CHARS = 192 * 1024;
const KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64_INDEX = Object.fromEntries([...B64].map((char, index) => [char, index]));

export function base64url(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
    if (i + 1 < bytes.length) out += B64[(n >> 6) & 63];
    if (i + 2 < bytes.length) out += B64[n & 63];
  }
  return out;
}

export function fromBase64url(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) throw new Error('Invalid base64url');
  const out = new Uint8Array(Math.floor(text.length * 3 / 4));
  let bits = 0, value = 0, offset = 0;
  for (const char of text) {
    value = (value << 6) | B64_INDEX[char]; bits += 6;
    if (bits >= 8) { bits -= 8; out[offset++] = (value >> bits) & 255; }
  }
  // Reject non-canonical trailing bits so one byte string has one encoding.
  if (bits && (value & ((1 << bits) - 1))) throw new Error('Invalid base64url');
  return out;
}

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => record(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const equalBytes = (a, b) => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
};
const zero = bytes => bytes.every(byte => byte === 0);

export function createE2EE(primitives) {
  const p = primitives;
  for (const name of ['random', 'x25519Public', 'x25519', 'hkdf', 'hmac', 'aeadSeal', 'aeadOpen']) {
    if (typeof p?.[name] !== 'function') throw new Error('Missing E2EE primitive: ' + name);
  }
  const encoder = new TextEncoder(), decoder = new TextDecoder('utf-8', { fatal: true });
  // JSON arrays give every MAC, AAD and KDF label an unambiguous encoding.
  const label = parts => encoder.encode(JSON.stringify(['co2-e2ee', E2EE_VERSION, ...parts]));
  const validKey = value => {
    if (typeof value !== 'string' || !KEY_PATTERN.test(value)) return false;
    try { return base64url(fromBase64url(value)) === value; } catch { return false; }
  };
  const keyBytes = value => {
    if (!validKey(value)) throw new Error('Invalid E2EE key');
    return fromBase64url(value);
  };
  const id = value => typeof value === 'string' && value.length > 0 && value.length <= 128;
  const helloKey = key => p.hkdf(keyBytes(key), new Uint8Array(32), label(['hello']), 32);
  const shared = (secret, peer) => {
    const result = p.x25519(secret, peer);
    if (!(result instanceof Uint8Array) && !ArrayBuffer.isView(result)) throw new Error('Invalid key agreement');
    // A low-order peer point yields an all-zero secret that an observer can predict.
    if (result.length !== 32 || zero(result)) throw new Error('Invalid key agreement');
    return result;
  };
  const nonce = seq => {
    const bytes = new Uint8Array(12);
    const high = Math.floor(seq / 2 ** 32), low = seq >>> 0;
    for (let i = 0; i < 4; i++) { bytes[4 + i] = (high >>> (24 - 8 * i)) & 255; bytes[8 + i] = (low >>> (24 - 8 * i)) & 255; }
    return bytes;
  };

  class Session {
    #sendKey; #recvKey; #sendSeq = 0; #recvSeq = 0; #broken = false;
    constructor(side, roomId, guestId, sendKey, recvKey) {
      this.side = side; this.roomId = roomId; this.guestId = guestId;
      this.#sendKey = sendKey; this.#recvKey = recvKey;
    }
    get sent() { return this.#sendSeq; }
    get received() { return this.#recvSeq; }
    get broken() { return this.#broken; }
    #aad(direction, lane, seq) { return label(['message', direction, this.roomId, this.guestId, lane, seq]); }
    seal(inner, lane = 'default') {
      if (this.#broken) throw new Error('E2EE session closed');
      if (!LANES.includes(lane) || !record(inner)) throw new Error('Invalid sealed message');
      const seq = this.#sendSeq;
      if (!Number.isSafeInteger(seq + 1)) throw new Error('E2EE sequence exhausted');
      const direction = this.side === 'guest' ? 'g2h' : 'h2g';
      const ct = p.aeadSeal(this.#sendKey, nonce(seq), this.#aad(direction, lane, seq), encoder.encode(JSON.stringify(inner)));
      this.#sendSeq++;
      return { type: 'sealed', v: E2EE_VERSION, lane, seq, ct: base64url(ct) };
    }
    open(envelope) {
      if (this.#broken) throw new Error('E2EE session closed');
      try {
        if (!exact(envelope, ['type', 'v', 'lane', 'seq', 'ct']) || envelope.type !== 'sealed' || envelope.v !== E2EE_VERSION
          || !LANES.includes(envelope.lane) || envelope.seq !== this.#recvSeq || typeof envelope.ct !== 'string'
          || envelope.ct.length > MAX_CIPHERTEXT_CHARS) throw new Error('Invalid sealed envelope');
        const direction = this.side === 'guest' ? 'h2g' : 'g2h';
        const plain = p.aeadOpen(this.#recvKey, nonce(envelope.seq), this.#aad(direction, envelope.lane, envelope.seq), fromBase64url(envelope.ct));
        const inner = JSON.parse(decoder.decode(plain));
        if (!record(inner)) throw new Error('Invalid sealed payload');
        this.#recvSeq++;
        return { lane: envelope.lane, message: inner };
      } catch (error) {
        // Replay, reordering or tampering ends the session; nothing is skipped.
        this.#broken = true;
        throw error;
      }
    }
    close() { this.#broken = true; }
  }

  const derive = (secret, peer, key, roomId, guestId, guestPub, hostPub, side) => {
    const okm = p.hkdf(shared(secret, peer), keyBytes(key), label(['session', roomId, guestId, guestPub, hostPub]), 64);
    const g2h = okm.slice(0, 32), h2g = okm.slice(32, 64);
    return side === 'guest' ? new Session('guest', roomId, guestId, g2h, h2g) : new Session('host', roomId, guestId, h2g, g2h);
  };
  const keyPair = () => {
    const secret = p.random(32);
    return { secret, pub: base64url(p.x25519Public(secret)) };
  };
  const pubBytes = value => {
    if (!validKey(value)) throw new Error('Invalid public key');
    return fromBase64url(value);
  };

  return Object.freeze({
    version: E2EE_VERSION,
    validKey,
    newKey: () => base64url(p.random(32)),
    // Guest side: build the hello, then accept the host's matching acknowledgement.
    guestHello({ key, roomId, guestId }) {
      if (!id(roomId) || !id(guestId)) throw new Error('Invalid handshake identity');
      const mine = keyPair(), macKey = helloKey(key);
      const mac = p.hmac(macKey, label(['hello', 'guest', roomId, guestId, mine.pub]));
      return {
        message: { type: 'hello', v: E2EE_VERSION, pub: mine.pub, mac: base64url(mac) },
        accept(ack) {
          if (!exact(ack, ['type', 'v', 'pub', 'mac']) || ack.type !== 'hello-ack' || ack.v !== E2EE_VERSION || !validKey(ack.mac)) {
            throw new Error('Invalid handshake acknowledgement');
          }
          const hostPub = pubBytes(ack.pub);
          const expected = p.hmac(macKey, label(['hello', 'host', roomId, guestId, mine.pub, ack.pub]));
          if (!equalBytes(expected, fromBase64url(ack.mac))) throw new Error('Handshake authentication failed');
          return derive(mine.secret, hostPub, key, roomId, guestId, mine.pub, ack.pub, 'guest');
        },
      };
    },
    // Host side: verify a guest hello and return the acknowledgement plus session.
    hostAccept({ key, roomId, guestId, hello }) {
      if (!id(roomId) || !id(guestId)) throw new Error('Invalid handshake identity');
      if (!exact(hello, ['type', 'v', 'pub', 'mac']) || hello.type !== 'hello' || hello.v !== E2EE_VERSION || !validKey(hello.mac)) {
        throw new Error('Invalid handshake');
      }
      const guestPub = pubBytes(hello.pub), macKey = helloKey(key);
      const expected = p.hmac(macKey, label(['hello', 'guest', roomId, guestId, hello.pub]));
      if (!equalBytes(expected, fromBase64url(hello.mac))) throw new Error('Handshake authentication failed');
      const mine = keyPair();
      const mac = p.hmac(macKey, label(['hello', 'host', roomId, guestId, hello.pub, mine.pub]));
      return { message: { type: 'hello-ack', v: E2EE_VERSION, pub: mine.pub, mac: base64url(mac) },
        session: derive(mine.secret, guestPub, key, roomId, guestId, hello.pub, mine.pub, 'host') };
    },
    // Recovery: an approved invitation key is sealed to the requesting browser.
    recoveryKeyPair() { const pair = keyPair(); return { secret: base64url(pair.secret), pub: pair.pub }; },
    recoveryPublic: secret => base64url(p.x25519Public(keyBytes(secret))),
    sealRecoveryKey({ key, recipient, requestId }) {
      if (!id(requestId)) throw new Error('Invalid recovery request');
      const eph = keyPair();
      const wrap = p.hkdf(shared(eph.secret, pubBytes(recipient)), label(['recovery']), label(['recovery', requestId, eph.pub, recipient]), 32);
      const ct = p.aeadSeal(wrap, new Uint8Array(12), label(['recovery-key', requestId]), keyBytes(key));
      return { epk: eph.pub, ct: base64url(ct) };
    },
    openRecoveryKey({ secret, sealed, requestId }) {
      if (!id(requestId) || !exact(sealed, ['epk', 'ct']) || typeof sealed.ct !== 'string' || sealed.ct.length > 128) throw new Error('Invalid sealed recovery key');
      const recipient = base64url(p.x25519Public(keyBytes(secret)));
      const wrap = p.hkdf(shared(keyBytes(secret), pubBytes(sealed.epk)), label(['recovery']), label(['recovery', requestId, sealed.epk, recipient]), 32);
      const plain = p.aeadOpen(wrap, new Uint8Array(12), label(['recovery-key', requestId]), fromBase64url(sealed.ct));
      if (plain.length !== 32) throw new Error('Invalid recovery key');
      return base64url(plain);
    },
    // Import: the guest's one-time key protects manifests and originals that the
    // relay hands to the recipient's native Co². Random nonces tolerate retries.
    importSeal(key, parts, bytes) {
      const derived = p.hkdf(keyBytes(key), new Uint8Array(32), label(['import']), 32);
      const iv = p.random(12);
      const ct = p.aeadSeal(derived, iv, label(['import', ...parts]), bytes);
      const out = new Uint8Array(12 + ct.length);
      out.set(iv); out.set(ct, 12);
      return out;
    },
    importOpen(key, parts, sealed) {
      if (!(sealed instanceof Uint8Array) || sealed.length < 28) throw new Error('Invalid sealed import data');
      const derived = p.hkdf(keyBytes(key), new Uint8Array(32), label(['import']), 32);
      return p.aeadOpen(derived, sealed.subarray(0, 12), label(['import', ...parts]), sealed.subarray(12));
    },
    encodeJSON: value => encoder.encode(JSON.stringify(value)),
    decodeJSON: bytes => JSON.parse(decoder.decode(bytes)),
  });
}

// Overhead of importSeal: 12-byte nonce plus 16-byte tag.
export const IMPORT_SEAL_OVERHEAD = 28;
