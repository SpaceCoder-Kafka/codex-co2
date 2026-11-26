// Bundled by scripts/build-web.mjs into /vendor/e2ee.js. The guest page cannot
// rely on crypto.subtle: LAN invitations use plain HTTP, which is not a secure
// context. crypto.getRandomValues remains available there.
import { x25519 } from '@noble/curves/ed25519.js';
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { createE2EE } from '../lib/e2ee-protocol.mjs';

const primitives = {
  random: length => crypto.getRandomValues(new Uint8Array(length)),
  x25519Public: secret => x25519.getPublicKey(secret),
  x25519: (secret, point) => x25519.getSharedSecret(secret, point),
  hkdf: (ikm, salt, info, length) => hkdf(sha256, ikm, salt, info, length),
  hmac: (key, data) => hmac(sha256, key, data),
  aeadSeal: (key, nonce, aad, plaintext) => chacha20poly1305(key, nonce, aad).encrypt(plaintext),
  aeadOpen: (key, nonce, aad, sealed) => chacha20poly1305(key, nonce, aad).decrypt(sealed),
};

globalThis.Co2E2EE = createE2EE(primitives);
