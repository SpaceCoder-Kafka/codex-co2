import { createCipheriv, createDecipheriv, createHmac, createPrivateKey, createPublicKey, diffieHellman, hkdfSync, randomBytes } from 'node:crypto';
import { createE2EE } from './e2ee-protocol.mjs';

// RFC 8410 DER wrappers let raw X25519 scalars and points use node:crypto.
const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const bytes = value => new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
const privateKey = secret => {
  if (secret?.length !== 32) throw new Error('Invalid X25519 secret');
  return createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, secret]), format: 'der', type: 'pkcs8' });
};
const publicKey = point => {
  if (point?.length !== 32) throw new Error('Invalid X25519 public key');
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, point]), format: 'der', type: 'spki' });
};

export const nodePrimitives = Object.freeze({
  random: length => bytes(randomBytes(length)),
  x25519Public: secret => bytes(createPublicKey(privateKey(secret)).export({ format: 'der', type: 'spki' }).subarray(SPKI_PREFIX.length)),
  x25519: (secret, point) => bytes(diffieHellman({ privateKey: privateKey(secret), publicKey: publicKey(point) })),
  hkdf: (ikm, salt, info, length) => new Uint8Array(hkdfSync('sha256', ikm, salt, info, length)),
  hmac: (key, data) => bytes(createHmac('sha256', key).update(data).digest()),
  aeadSeal(key, nonce, aad, plaintext) {
    const cipher = createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
    cipher.setAAD(aad, { plaintextLength: plaintext.length });
    return bytes(Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]));
  },
  aeadOpen(key, nonce, aad, sealed) {
    if (sealed.length < 16) throw new Error('Invalid ciphertext');
    const decipher = createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
    decipher.setAAD(aad, { plaintextLength: sealed.length - 16 });
    decipher.setAuthTag(sealed.subarray(sealed.length - 16));
    return bytes(Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]));
  },
});

export const e2ee = createE2EE(nodePrimitives);
export { E2EE_VERSION, IMPORT_SEAL_OVERHEAD, LANES } from './e2ee-protocol.mjs';
