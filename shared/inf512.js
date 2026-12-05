// inf512-v1: 512-bit key material for FabriC++ (see SECURITY-ENCRYPTION.md).
// There is no "AES-512". This is a 512-bit master key, HKDF-SHA-512 subkeys, AES-256-GCM
// records (WebCrypto, so it runs in Node and browsers) and SHA-512 / HMAC-SHA-512.
// Envelope: "INF5" | version(1) | alg(1) | kdf(1) | salt(32) | nonce(12) | ciphertext+tag.
const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();
export const FORMAT = 'inf512-v1';
export const MAGIC = enc.encode('INF5');
export const ALG = { GCM: 1, XTS: 2 };
export const KDF_HKDF_SHA512 = 1;
const HEAD = 4 + 3, SALT = 32, NONCE = 12;

export const rand = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));
export const newMasterKey = () => rand(64);

export function checkMaster(master) {
  if (!(master instanceof Uint8Array) || master.length !== 64) throw new Error('inf512: master key must be 64 bytes');
  return master;
}

/** info = "inf512-v1|<product>|<purpose>|<id>" */
export const infoFor = (product, purpose, id = '') => `${FORMAT}|${product}|${purpose}|${id}`;

/** HKDF-SHA-512 subkey of `length` bytes. */
export async function hkdf512(master, salt, info, length = 32) {
  const base = await subtle.importKey('raw', checkMaster(master), 'HKDF', false, ['deriveBits']);
  const bits = await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-512', salt, info: enc.encode(info) }, base, length * 8);
  return new Uint8Array(bits);
}

export const sha512 = async (bytes) => new Uint8Array(await subtle.digest('SHA-512', bytes));

export async function hmac512(keyBytes, data) {
  const k = await subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-512' }, false, ['sign']);
  return new Uint8Array(await subtle.sign('HMAC', k, data));
}

/** Constant-time comparison. */
export function ctEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

const header = (alg) => { const h = new Uint8Array(HEAD); h.set(MAGIC); h[4] = 1; h[5] = alg; h[6] = KDF_HKDF_SHA512; return h; };
const cat = (...p) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };

/** True when `bytes` starts with the INF5 magic (so plaintext/legacy data can be told apart). */
export const isEnvelope = (bytes) => bytes.length >= HEAD + SALT + NONCE + 16 && MAGIC.every((b, i) => bytes[i] === b);

/** Records, messages, tokens, snapshots: AES-256-GCM, fresh salt and 96-bit nonce, AAD = header + info. */
export async function seal(master, info, plain) {
  const salt = rand(SALT), nonce = rand(NONCE), head = header(ALG.GCM);
  const key = await subtle.importKey('raw', await hkdf512(master, salt, info), 'AES-GCM', false, ['encrypt']);
  const aad = cat(head, enc.encode(info));
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad }, key, plain));
  return cat(head, salt, nonce, ct);
}

export async function open(master, info, sealed) {
  if (!isEnvelope(sealed)) throw new Error('inf512: not an INF5 envelope');
  if (sealed[4] !== 1 || sealed[5] !== ALG.GCM || sealed[6] !== KDF_HKDF_SHA512) throw new Error('inf512: unsupported envelope');
  const salt = sealed.subarray(HEAD, HEAD + SALT), nonce = sealed.subarray(HEAD + SALT, HEAD + SALT + NONCE);
  const key = await subtle.importKey('raw', await hkdf512(master, salt, info), 'AES-GCM', false, ['decrypt']);
  const aad = cat(sealed.subarray(0, HEAD), enc.encode(info));
  try {
    return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad }, key, sealed.subarray(HEAD + SALT + NONCE)));
  } catch { throw new Error('inf512: authentication failed'); }
}

export const sealJson = (master, info, obj) => seal(master, info, enc.encode(JSON.stringify(obj)));
export const openJson = async (master, info, sealed) => JSON.parse(new TextDecoder().decode(await open(master, info, sealed)));

/** Master key from base64url: 64 bytes, or a legacy 32-byte key expanded with HKDF-SHA-512. */
export async function masterFromB64(text, legacyInfo = infoFor('fabric', 'legacy-expand')) {
  const raw = (() => { const s = String(text || "").replace(/-/g, "+").replace(/_/g, "/"); const bin = atob(s + "=".repeat((4 - s.length % 4) % 4)); return Uint8Array.from(bin, (c) => c.charCodeAt(0)); })();
  if (raw.length === 64) return raw;
  if (raw.length !== 32) throw new Error('inf512: key must be 64 bytes (or a legacy 32), base64url');
  const base = await subtle.importKey('raw', raw, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-512', salt: new Uint8Array(64), info: enc.encode(legacyInfo) }, base, 512));
}
