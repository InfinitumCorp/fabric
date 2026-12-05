// Synchronous, byte-compatible twin of shared/inf512.js seal/open (AES-256-GCM, HKDF-SHA-512),
// for the server's state files, which are written synchronously. Plus the plaintext-to-INF5 migration.
import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes, hkdfSync } from 'node:crypto';
import { MAGIC, ALG, KDF_HKDF_SHA512, checkMaster, isEnvelope } from '../shared/inf512.js';

const HEAD = 7, SALT = 32, NONCE = 12;
const head = () => Buffer.concat([Buffer.from(MAGIC), Buffer.from([1, ALG.GCM, KDF_HKDF_SHA512])]);
const subkey = (master, salt, info) => Buffer.from(hkdfSync('sha512', checkMaster(master), salt, info, 32));

export function sealSync(master, info, plain) {
  const salt = randomBytes(SALT), nonce = randomBytes(NONCE), h = head();
  const c = createCipheriv('aes-256-gcm', subkey(master, salt, info), nonce);
  c.setAAD(Buffer.concat([h, Buffer.from(info)]));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([h, salt, nonce, ct, c.getAuthTag()]);
}

export function openSync(master, info, sealed) {
  if (!isEnvelope(sealed)) throw new Error('inf512: not an INF5 envelope');
  if (sealed[4] !== 1 || sealed[5] !== ALG.GCM || sealed[6] !== KDF_HKDF_SHA512) throw new Error('inf512: unsupported envelope');
  const salt = sealed.subarray(HEAD, HEAD + SALT), nonce = sealed.subarray(HEAD + SALT, HEAD + SALT + NONCE);
  const d = createDecipheriv('aes-256-gcm', subkey(master, salt, info), nonce);
  d.setAAD(Buffer.concat([sealed.subarray(0, HEAD), Buffer.from(info)]));
  d.setAuthTag(sealed.subarray(sealed.length - 16));
  try { return Buffer.concat([d.update(sealed.subarray(HEAD + SALT + NONCE, sealed.length - 16)), d.final()]); }
  catch { throw new Error('inf512: authentication failed'); }
}

/** Atomic write of a JSON state file: sealed when `master` is set, plaintext (as before) when not. */
export function writeStateJson(file, obj, master, info) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  const text = Buffer.from(JSON.stringify(obj));
  fs.writeFileSync(tmp, master ? sealSync(master, info, text) : text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * Reads a state file. INF5 files need the key (a missing key or a wrong one throws: never guess).
 * Plaintext files from before inf512 are read as-is; the next write seals them (migration, no data lost).
 */
export function readStateJson(file, master, info) {
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file);
  if (isEnvelope(raw)) {
    if (!master) throw new Error(`inf512: ${path.basename(file)} is encrypted; set FABRIC_MASTER_KEY`);
    return JSON.parse(openSync(master, info, raw).toString('utf8'));
  }
  return JSON.parse(raw.toString('utf8'));
}
