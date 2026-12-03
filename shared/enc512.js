// fabric-enc-v2: 512-bit key material for data at rest.
//
// There is no AES-512. This format uses 512 bits of key material in total, split into two
// independent 256-bit keys that encrypt in a cascade:
//   1. inner: AES-256-GCM under key A, random 96-bit nonce
//   2. outer: ChaCha20-Poly1305 under key B, its own random 96-bit nonce
// Both authentication tags are verified on read. A bit flip, a wrong key or a wrong label fails.
//
// Keys: every master key is 64 random bytes from the platform key store (never in git). Each
// purpose gets its own sub-key with HKDF-SHA-512, bound to a label such as
// `user:<id>|object:<id>|purpose`. Nothing here invents a key or reads one from a file.
//
// Only vetted primitives are used, through shared/noble.js: @noble/ciphers (AES-GCM and
// ChaCha20-Poly1305) and @noble/hashes (HKDF, SHA-512). The same code runs in Node and in the browser (/vendor/noble/).
//
// Envelope layout (binary):
//   magic "FE2" (3) | version 0x01 (1) | nonceA (12) | nonceB (12) | ciphertext (plaintext + 2 tags)
// The header, the label and the caller's AAD are authenticated by both layers.

import { gcm, chacha20poly1305, hkdfSha512, sha512, randomBytes, concatBytes } from './noble.js';

export const FORMAT_ID = 'fabric-enc-v2';
export const MASTER_KEY_BYTES = 64; // 512 bits
export const MAGIC = Uint8Array.from([0x46, 0x45, 0x32]); // "FE2"
export const VERSION = 0x01;
const NONCE_BYTES = 12;
const HEADER_BYTES = MAGIC.length + 1 + NONCE_BYTES * 2;
const TAG_BYTES = 16;
const HKDF_SALT = new TextEncoder().encode('FABRIC/enc-v2/salt');
const enc = new TextEncoder();

/** True for a 512-bit master key given as Uint8Array. */
export function isMasterKey(key) {
  return key instanceof Uint8Array && key.length === MASTER_KEY_BYTES;
}

/** Throws unless `key` is a 512-bit master key. Keys are never generated or logged here. */
export function assertMasterKey(key) {
  if (!isMasterKey(key)) throw new Error('fabric-enc-v2: master key must be 64 bytes (512 bits)');
  return key;
}

/** A fresh 512-bit master key from the OS CSPRNG. Callers store it in the key store, never in git. */
export function generateMasterKey() {
  return randomBytes(MASTER_KEY_BYTES);
}

/**
 * Two independent 256-bit keys for one purpose, from the master key by HKDF-SHA-512.
 * `label` names the user, organization or unit, the object or conversation, and the purpose,
 * so every sub-key is distinct. The 64 derived bytes are split: first half AES, second ChaCha.
 */
export function deriveCascadeKeys(master, label) {
  assertMasterKey(master);
  if (typeof label !== 'string' || label.length < 3 || label.length > 512) {
    throw new Error('fabric-enc-v2: label must be a 3-512 character string');
  }
  const okm = hkdfSha512(master, HKDF_SALT, enc.encode(`${FORMAT_ID}|${label}`), 64);
  return { aesKey: okm.slice(0, 32), chachaKey: okm.slice(32, 64) };
}

/** A label for a user, organization or unit, an object and a purpose. */
export function labelFor({ scope, id, object = '', purpose }) {
  if (!['user', 'org', 'unit'].includes(scope)) throw new Error('fabric-enc-v2: scope must be user, org or unit');
  if (!id || !purpose) throw new Error('fabric-enc-v2: id and purpose are required');
  return `${scope}:${id}|object:${object}|purpose:${purpose}`;
}

function aadFor(header, label, extra) {
  const parts = [header, enc.encode(label)];
  if (extra && extra.length) parts.push(extra);
  return concatBytes(...parts);
}

/** True when `bytes` starts with the fabric-enc-v2 magic and version. */
export function isEncV2(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < HEADER_BYTES + 2 * TAG_BYTES) return false;
  for (let i = 0; i < MAGIC.length; i++) if (bytes[i] !== MAGIC[i]) return false;
  return bytes[MAGIC.length] === VERSION;
}

/**
 * Encrypt `plaintext` (Uint8Array) for a label. `aad` is optional extra authenticated data.
 * Returns the envelope as a Uint8Array.
 */
export function seal(master, label, plaintext, aad = null) {
  if (!(plaintext instanceof Uint8Array)) throw new TypeError('fabric-enc-v2: plaintext must be bytes');
  const { aesKey, chachaKey } = deriveCascadeKeys(master, label);
  const nonceA = randomBytes(NONCE_BYTES);
  const nonceB = randomBytes(NONCE_BYTES);
  const header = concatBytes(MAGIC, Uint8Array.of(VERSION), nonceA, nonceB);
  const ad = aadFor(header, label, aad);
  // inner layer, AES-256-GCM; the outer layer's AAD includes the inner ciphertext's binding via the header
  const inner = gcm(aesKey, nonceA, ad).encrypt(plaintext);
  const outer = chacha20poly1305(chachaKey, nonceB, ad).encrypt(inner);
  return concatBytes(header, outer);
}

/**
 * Decrypt an envelope for a label. Throws on any tampering, a wrong key, or a wrong label or AAD.
 * Both tags are verified: the outer layer first, then the inner.
 */
export function open(master, label, envelope, aad = null) {
  if (!isEncV2(envelope)) throw new Error('fabric-enc-v2: not a fabric-enc-v2 envelope');
  const { aesKey, chachaKey } = deriveCascadeKeys(master, label);
  const header = envelope.subarray(0, HEADER_BYTES);
  const nonceA = envelope.subarray(MAGIC.length + 1, MAGIC.length + 1 + NONCE_BYTES);
  const nonceB = envelope.subarray(MAGIC.length + 1 + NONCE_BYTES, HEADER_BYTES);
  const body = envelope.subarray(HEADER_BYTES);
  const ad = aadFor(header, label, aad);
  let inner;
  let plaintext;
  try {
    inner = chacha20poly1305(chachaKey, nonceB, ad).decrypt(body);
    plaintext = gcm(aesKey, nonceA, ad).decrypt(inner);
  } catch {
    throw new Error('fabric-enc-v2: authentication failed');
  }
  return plaintext;
}

/** Like open(), but also accepts a legacy value from `legacyOpen` and returns { plaintext, upgraded }. */
export function openAny(master, label, bytes, legacyOpen = null, aad = null) {
  if (isEncV2(bytes)) return { plaintext: open(master, label, bytes, aad), upgraded: false };
  if (!legacyOpen) throw new Error('fabric-enc-v2: unknown envelope and no legacy reader');
  return { plaintext: legacyOpen(bytes), upgraded: true };
}

/**
 * Migrate one stored value to fabric-enc-v2 on write. `readLegacy` gets the old bytes and returns
 * plaintext. Returns the new envelope, or null when the value is already v2 (nothing to write).
 */
export function migrateToV2(master, label, storedBytes, readLegacy, aad = null) {
  if (isEncV2(storedBytes)) return null;
  const plaintext = readLegacy(storedBytes);
  if (!(plaintext instanceof Uint8Array)) throw new TypeError('fabric-enc-v2: legacy reader must return bytes');
  return seal(master, label, plaintext, aad);
}

/** Base64url text form of an envelope, for storing in JSON. Works in Node and the browser. */
export function toText(envelope) {
  let bin = '';
  for (const b of envelope) bin += String.fromCharCode(b);
  return globalThis.btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function fromText(text) {
  const s = String(text).replace(/-/g, '+').replace(/_/g, '/');
  const bin = globalThis.atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
