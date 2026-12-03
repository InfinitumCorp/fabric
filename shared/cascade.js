// fabric-enc-v2: 512-bit key material, used as a two-layer cascade.
//
// This is NOT a new cipher. There is no "AES-512". The scheme is:
//   master key   64 random bytes (512 bits), supplied by the platform key store.
//   sub-keys     HKDF-SHA-512 over the master key, one distinct label per purpose and
//                per context (user, org, unit, conversation, object). Two 256-bit keys
//                come out of each derivation: one for AES-256-GCM, one for ChaCha20-Poly1305.
//   content      inner layer AES-256-GCM, outer layer ChaCha20-Poly1305 over the inner
//                ciphertext. Each layer has its own fresh random 96-bit nonce and its own
//                16-byte tag. Both tags are verified on open.
//   hashes       SHA-512 (content / integrity), HMAC-SHA-512 (tokens).
//
// Envelope (text, JSON-safe):  "fabric-enc-v2." + base64url(JSON {v, n1, n2, ct})
// Everything except the outer tag is authenticated as AAD of both layers, so a flipped
// bit, a swapped context or a wrong key fails with CascadeError.

import {
  createCipheriv, createDecipheriv, hkdfSync, randomBytes, createHash, createHmac,
  timingSafeEqual,
} from 'node:crypto';

export const FORMAT = 'fabric-enc-v2';
export const MASTER_BYTES = 64; // 512 bits
const PREFIX = FORMAT + '.';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export class CascadeError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function assertMaster(master) {
  if (!Buffer.isBuffer(master) || master.length !== MASTER_BYTES) {
    throw new CascadeError('bad_master', `master key must be ${MASTER_BYTES} bytes (512 bits)`);
  }
}

// Context is a non-empty string such as "user:<id>/conversation:<id>/object:<id>".
// It becomes part of the HKDF info, so each context gets independent keys.
function assertContext(context) {
  if (typeof context !== 'string' || context.length === 0 || context.length > 512) {
    throw new CascadeError('bad_context', 'context must be a non-empty string up to 512 characters');
  }
}

/** Derive the two 256-bit keys for one purpose and context with HKDF-SHA-512. */
export function deriveCascadeKeys(master, purpose, context) {
  assertMaster(master);
  assertContext(context);
  const info = Buffer.from(`${FORMAT}|${purpose}|${context}`, 'utf8');
  const okm = Buffer.from(hkdfSync('sha512', master, Buffer.alloc(0), info, 64));
  return { aes: okm.subarray(0, 32), chacha: okm.subarray(32, 64) };
}

/** Encrypt bytes under the cascade. Returns the envelope string. */
export function sealCascade(master, purpose, context, plaintext, aad = Buffer.alloc(0)) {
  const data = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext);
  const keys = deriveCascadeKeys(master, purpose, context);
  const aadAll = Buffer.from(`${FORMAT}|${purpose}|${context}|`, 'utf8');
  const fullAad = Buffer.concat([aadAll, aad]);

  const n1 = randomBytes(NONCE_BYTES);
  const inner = createCipheriv('aes-256-gcm', keys.aes, n1, { authTagLength: TAG_BYTES });
  inner.setAAD(fullAad);
  const innerCt = Buffer.concat([inner.update(data), inner.final(), inner.getAuthTag()]);

  const n2 = randomBytes(NONCE_BYTES);
  const outer = createCipheriv('chacha20-poly1305', keys.chacha, n2, { authTagLength: TAG_BYTES });
  outer.setAAD(fullAad);
  const outerCt = Buffer.concat([outer.update(innerCt), outer.final(), outer.getAuthTag()]);

  const body = { v: 2, n1: n1.toString('base64url'), n2: n2.toString('base64url'), ct: outerCt.toString('base64url') };
  return PREFIX + Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
}

/** Decrypt an envelope. Throws CascadeError on any tamper, wrong key or wrong context. */
export function openCascade(master, purpose, context, envelope, aad = Buffer.alloc(0)) {
  if (typeof envelope !== 'string' || !envelope.startsWith(PREFIX)) {
    throw new CascadeError('bad_format', `not a ${FORMAT} envelope`);
  }
  let n1, n2, ct;
  try {
    const body = JSON.parse(Buffer.from(envelope.slice(PREFIX.length), 'base64url').toString('utf8'));
    if (!body || typeof body !== 'object' || body.v !== 2
      || typeof body.n1 !== 'string' || typeof body.n2 !== 'string' || typeof body.ct !== 'string') {
      throw new Error('shape');
    }
    n1 = Buffer.from(body.n1, 'base64url');
    n2 = Buffer.from(body.n2, 'base64url');
    ct = Buffer.from(body.ct, 'base64url');
  } catch {
    throw new CascadeError('bad_format', 'envelope body is not a valid fabric-enc-v2 body');
  }
  if (n1.length !== NONCE_BYTES || n2.length !== NONCE_BYTES || ct.length < 2 * TAG_BYTES) {
    throw new CascadeError('bad_format', 'envelope fields have the wrong size');
  }

  const keys = deriveCascadeKeys(master, purpose, context);
  const fullAad = Buffer.concat([Buffer.from(`${FORMAT}|${purpose}|${context}|`, 'utf8'), aad]);

  try {
    const outerCt = ct.subarray(0, ct.length - TAG_BYTES);
    const outerTag = ct.subarray(ct.length - TAG_BYTES);
    const outer = createDecipheriv('chacha20-poly1305', keys.chacha, n2, { authTagLength: TAG_BYTES });
    outer.setAAD(fullAad);
    outer.setAuthTag(outerTag);
    const innerCt = Buffer.concat([outer.update(outerCt), outer.final()]);

    const innerBody = innerCt.subarray(0, innerCt.length - TAG_BYTES);
    const innerTag = innerCt.subarray(innerCt.length - TAG_BYTES);
    const inner = createDecipheriv('aes-256-gcm', keys.aes, n1, { authTagLength: TAG_BYTES });
    inner.setAAD(fullAad);
    inner.setAuthTag(innerTag);
    return Buffer.concat([inner.update(innerBody), inner.final()]);
  } catch {
    throw new CascadeError('auth_failed', 'authentication failed: wrong key, context or the data was changed');
  }
}

/** SHA-512 digest, hex. Used for content and integrity hashes. */
export function sha512Hex(bytes) {
  return createHash('sha512').update(bytes).digest('hex');
}

/** HMAC-SHA-512 tag over a message under a key (tokens). */
export function hmacSha512(key, message) {
  return createHmac('sha512', key).update(message).digest();
}

/** Constant-time comparison for two equal-length buffers. */
export function safeEqual(a, b) {
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A fresh 512-bit master key. Production keys come from the platform key store, never from here. */
export function generateMasterKey() {
  return randomBytes(MASTER_BYTES);
}
