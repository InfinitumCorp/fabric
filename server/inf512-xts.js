// inf512-v1 for files (Node): AES-256-XTS with a 512-bit key, then HMAC-SHA-512 over the whole
// envelope, verified BEFORE any decryption (XTS itself has no authentication).
//   "INF5" | 1 | 2 (XTS) | 1 (HKDF-SHA-512) | salt(32) | plaintext length (u64 BE) | ciphertext | mac(64)
// The file is cut into 4096-byte data units; the 16-byte tweak is the unit index (little endian).
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual, hkdfSync } from 'node:crypto';
import { MAGIC, ALG, KDF_HKDF_SHA512, checkMaster } from '../shared/inf512.js';

export const UNIT = 4096;
const HEAD = 7, SALT = 32, LEN = 8, MAC = 64;

const hkdf = (master, salt, info, n) => Buffer.from(hkdfSync('sha512', checkMaster(master), salt, info, n));

/** Raw XTS over `data` (length a multiple of 16, at least 16). key = 64 bytes, halves must differ. */
export function xts(key, data, decrypt = false) {
  if (key.length !== 64) throw new Error('inf512: XTS key must be 64 bytes');
  if (Buffer.from(key.subarray(0, 32)).equals(Buffer.from(key.subarray(32)))) throw new Error('inf512: XTS key halves must differ');
  const out = [];
  for (let i = 0, u = 0; i < data.length; i += UNIT, u++) {
    const tweak = Buffer.alloc(16);
    tweak.writeBigUInt64LE(BigInt(u));
    const c = (decrypt ? createDecipheriv : createCipheriv)('aes-256-xts', key, tweak);
    out.push(c.update(data.subarray(i, i + UNIT)), c.final());
  }
  return Buffer.concat(out);
}

const keysFor = (master, salt, info) => ({
  xtsKey: hkdf(master, salt, `${info}|xts`, 64),
  macKey: hkdf(master, salt, `${info}|mac`, 64),
});

export function sealFile(master, info, plain) {
  const salt = randomBytes(SALT);
  const { xtsKey, macKey } = keysFor(master, salt, info);
  const padded = Buffer.alloc(Math.max(16, Math.ceil(plain.length / 16) * 16));
  Buffer.from(plain).copy(padded);
  const len = Buffer.alloc(LEN);
  len.writeBigUInt64BE(BigInt(plain.length));
  const head = Buffer.concat([Buffer.from(MAGIC), Buffer.from([1, ALG.XTS, KDF_HKDF_SHA512])]);
  const body = Buffer.concat([head, salt, len, xts(xtsKey, padded)]);
  return Buffer.concat([body, createHmac('sha512', macKey).update(body).digest()]);
}

export function openFile(master, info, sealed) {
  if (sealed.length < HEAD + SALT + LEN + 16 + MAC || !Buffer.from(sealed.subarray(0, 4)).equals(Buffer.from(MAGIC))) throw new Error('inf512: not an INF5 file');
  if (sealed[4] !== 1 || sealed[5] !== ALG.XTS || sealed[6] !== KDF_HKDF_SHA512) throw new Error('inf512: unsupported envelope');
  const salt = sealed.subarray(HEAD, HEAD + SALT);
  const { xtsKey, macKey } = keysFor(master, salt, info);
  const body = sealed.subarray(0, sealed.length - MAC);
  const mac = createHmac('sha512', macKey).update(body).digest();
  if (!timingSafeEqual(mac, sealed.subarray(sealed.length - MAC))) throw new Error('inf512: authentication failed');
  const len = Number(Buffer.from(body.subarray(HEAD + SALT, HEAD + SALT + LEN)).readBigUInt64BE());
  const ct = body.subarray(HEAD + SALT + LEN);
  if (ct.length % 16 || len > ct.length) throw new Error('inf512: corrupt file');
  return xts(xtsKey, ct, true).subarray(0, len);
}
