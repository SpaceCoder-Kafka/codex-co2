import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { x25519 } from '@noble/curves/ed25519.js';
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { createE2EE, base64url, fromBase64url } from '../lib/e2ee-protocol.mjs';
import { e2ee as nodeE2EE, nodePrimitives } from '../lib/e2ee.mjs';

const nobleE2EE = createE2EE({
  random: length => webcrypto.getRandomValues(new Uint8Array(length)),
  x25519Public: secret => x25519.getPublicKey(secret),
  x25519: (secret, point) => x25519.getSharedSecret(secret, point),
  hkdf: (ikm, salt, info, length) => hkdf(sha256, ikm, salt, info, length),
  hmac: (key, data) => hmac(sha256, key, data),
  aeadSeal: (key, nonce, aad, plaintext) => chacha20poly1305(key, nonce, aad).encrypt(plaintext),
  aeadOpen: (key, nonce, aad, sealed) => chacha20poly1305(key, nonce, aad).decrypt(sealed),
});

function pair(guestSide = nodeE2EE, hostSide = nodeE2EE, { key = nodeE2EE.newKey(), roomId = 'room-1', guestId = 'guest-1' } = {}) {
  const hello = guestSide.guestHello({ key, roomId, guestId });
  const accepted = hostSide.hostAccept({ key, roomId, guestId, hello: JSON.parse(JSON.stringify(hello.message)) });
  return { key, guest: hello.accept(JSON.parse(JSON.stringify(accepted.message))), host: accepted.session };
}

test('primitives match published RFC vectors', () => {
  // RFC 7748 section 6.1
  const alice = Buffer.from('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a', 'hex');
  const bobPublic = Buffer.from('de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f', 'hex');
  assert.equal(Buffer.from(nodePrimitives.x25519Public(alice)).toString('hex'), '8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a');
  assert.equal(Buffer.from(nodePrimitives.x25519(alice, bobPublic)).toString('hex'), '4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742');
  // RFC 8439 section 2.8.2
  const key = Buffer.from('808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f', 'hex');
  const nonce = Buffer.from('070000004041424344454647', 'hex'), aad = Buffer.from('50515253c0c1c2c3c4c5c6c7', 'hex');
  const plain = Buffer.from("Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.");
  const sealed = nodePrimitives.aeadSeal(key, nonce, aad, plain);
  assert.equal(Buffer.from(sealed.subarray(-16)).toString('hex'), '1ae10b594f09e26a7e902ecbd0600691');
  assert.deepEqual(Buffer.from(chacha20poly1305(key, nonce, aad).encrypt(plain)), Buffer.from(sealed));
  assert.deepEqual(Buffer.from(nodePrimitives.aeadOpen(key, nonce, aad, sealed)), plain);
});

test('base64url is canonical and round-trips', () => {
  for (let n = 0; n < 40; n++) {
    const bytes = webcrypto.getRandomValues(new Uint8Array(n));
    assert.equal(base64url(bytes), Buffer.from(bytes).toString('base64url'));
    assert.deepEqual(fromBase64url(base64url(bytes)), bytes);
  }
  assert.throws(() => fromBase64url('AB'.padEnd(43, 'A').slice(0, 42) + 'B'));
  assert.throws(() => fromBase64url('a+b='));
  assert.equal(nodeE2EE.validKey('A'.repeat(43)), true);
  assert.equal(nodeE2EE.validKey('A'.repeat(42) + 'B'), false);
});

test('Node and noble peers interoperate in both roles and directions', () => {
  for (const [guestSide, hostSide] of [[nobleE2EE, nodeE2EE], [nodeE2EE, nobleE2EE], [nobleE2EE, nobleE2EE]]) {
    const { guest, host } = pair(guestSide, hostSide);
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(host.open(guest.seal({ type: 'proposal', text: '你好 ' + i }, i % 2 ? 'upload' : 'default')).message, { type: 'proposal', text: '你好 ' + i });
      assert.deepEqual(guest.open(host.seal({ type: 'snapshot', n: i })), { lane: 'default', message: { type: 'snapshot', n: i } });
    }
  }
});

test('handshake rejects a wrong invitation key, another room or guest, and tampered acknowledgements', () => {
  const key = nodeE2EE.newKey();
  const hello = nodeE2EE.guestHello({ key, roomId: 'room', guestId: 'g' });
  assert.throws(() => nodeE2EE.hostAccept({ key: nodeE2EE.newKey(), roomId: 'room', guestId: 'g', hello: hello.message }), /authentication/);
  assert.throws(() => nodeE2EE.hostAccept({ key, roomId: 'other', guestId: 'g', hello: hello.message }), /authentication/);
  assert.throws(() => nodeE2EE.hostAccept({ key, roomId: 'room', guestId: 'h', hello: hello.message }), /authentication/);
  assert.throws(() => nodeE2EE.hostAccept({ key, roomId: 'room', guestId: 'g', hello: { ...hello.message, extra: 1 } }));
  const accepted = nodeE2EE.hostAccept({ key, roomId: 'room', guestId: 'g', hello: hello.message });
  const otherKey = nodeE2EE.newKey();
  const forged = nodeE2EE.hostAccept({ key: otherKey, roomId: 'room', guestId: 'g', hello: nodeE2EE.guestHello({ key: otherKey, roomId: 'room', guestId: 'g' }).message });
  assert.throws(() => hello.accept(forged.message), /authentication/);
  assert.throws(() => hello.accept({ ...accepted.message, pub: forged.message.pub }), /authentication/);
  // A low-order public point would make the shared secret predictable.
  const lowOrder = nodeE2EE.guestHello({ key, roomId: 'room', guestId: 'g' });
  const zeroPoint = base64url(new Uint8Array(32));
  assert.throws(() => nodeE2EE.hostAccept({ key, roomId: 'room', guestId: 'g', hello: { ...lowOrder.message, pub: zeroPoint } }));
});

test('sessions reject tampering, replay, reordering, lane changes and keep failing afterwards', () => {
  const check = (mutate, pattern) => {
    const { guest, host } = pair();
    const envelope = guest.seal({ type: 'proposal', text: 'x' });
    assert.throws(() => host.open(mutate(structuredClone(envelope), guest)), pattern);
    assert.equal(host.broken, true);
    assert.throws(() => host.open(guest.seal({ type: 'proposal', text: 'later' })), /closed/);
  };
  check(e => ({ ...e, ct: e.ct.slice(0, -2) + (e.ct.endsWith('AA') ? 'BA' : 'AA') }));
  check(e => ({ ...e, seq: 1 }));
  check(e => ({ ...e, lane: 'upload' }));
  check(e => ({ ...e, v: 2 }));
  check(e => ({ ...e, extra: true }));
  const { guest, host } = pair();
  const first = guest.seal({ type: 'a' }), second = guest.seal({ type: 'b' });
  assert.deepEqual(host.open(first).message, { type: 'a' });
  assert.throws(() => host.open(first)); // replay
  const other = pair();
  const one = other.guest.seal({ type: 'a' }), two = other.guest.seal({ type: 'b' });
  assert.throws(() => other.host.open(two)); // reorder
  assert.throws(() => other.host.open(one));
  void second;
  // A host frame cannot be reflected back to the host as a guest frame.
  const reflect = pair();
  assert.throws(() => reflect.host.open(reflect.host.seal({ type: 'snapshot' })));
});

test('recovery keys and import data open only for the intended recipient and context', () => {
  const key = nodeE2EE.newKey();
  const browser = nobleE2EE.recoveryKeyPair();
  assert.equal(nobleE2EE.recoveryPublic(browser.secret), browser.pub);
  const sealed = nodeE2EE.sealRecoveryKey({ key, recipient: browser.pub, requestId: 'req-1' });
  assert.equal(nobleE2EE.openRecoveryKey({ secret: browser.secret, sealed, requestId: 'req-1' }), key);
  assert.throws(() => nobleE2EE.openRecoveryKey({ secret: browser.secret, sealed, requestId: 'req-2' }));
  assert.throws(() => nobleE2EE.openRecoveryKey({ secret: nobleE2EE.recoveryKeyPair().secret, sealed, requestId: 'req-1' }));
  assert.equal(JSON.stringify(sealed).includes(key), false);

  const importKey = nodeE2EE.newKey(), data = new Uint8Array([1, 2, 3]);
  const box = nodeE2EE.importSeal(importKey, ['asset', 'a'.repeat(64), 0, 1], data);
  assert.deepEqual(nodeE2EE.importOpen(importKey, ['asset', 'a'.repeat(64), 0, 1], box), data);
  assert.throws(() => nodeE2EE.importOpen(importKey, ['asset', 'a'.repeat(64), 1, 2], box));
  assert.throws(() => nodeE2EE.importOpen(nodeE2EE.newKey(), ['asset', 'a'.repeat(64), 0, 1], box));
  const empty = nodeE2EE.importSeal(importKey, ['asset', 'b', 0, 1], new Uint8Array());
  assert.equal(empty.length, 28);
});

test('the vendored browser bundle runs without crypto.subtle and matches Node', async () => {
  const { build } = await import('esbuild');
  const result = await build({ entryPoints: [fileURLToPath(new URL('../public/e2ee-entry.mjs', import.meta.url))], bundle: true,
    write: false, format: 'iife', platform: 'browser', target: ['chrome120', 'firefox122', 'safari17'], logLevel: 'silent' });
  // Plain-HTTP LAN pages expose getRandomValues but not subtle.
  const context = vm.createContext({ crypto: { getRandomValues: array => webcrypto.getRandomValues(array) }, TextEncoder, TextDecoder });
  vm.runInContext(result.outputFiles[0].text, context);
  const browser = context.Co2E2EE;
  const key = nodeE2EE.newKey();
  const hello = browser.guestHello({ key, roomId: 'room', guestId: 'guest' });
  const accepted = nodeE2EE.hostAccept({ key, roomId: 'room', guestId: 'guest', hello: JSON.parse(JSON.stringify(hello.message)) });
  const guest = hello.accept(JSON.parse(JSON.stringify(accepted.message)));
  const roundTrip = value => JSON.parse(JSON.stringify(value));
  const fromBrowser = accepted.session.open(roundTrip(guest.seal({ type: 'proposal', text: '中文' })));
  assert.equal(fromBrowser.message.text, '中文');
  const toBrowser = roundTrip(guest.open(roundTrip(accepted.session.seal({ type: 'snapshot', items: [] }))));
  assert.equal(toBrowser.message.type, 'snapshot');
});
