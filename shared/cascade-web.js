// fabric-enc-v2 for the browser and the React Native / WebView shells: the same envelope and
// derivation as shared/cascade.js (Node), so a value sealed in one place opens in the other.
//
//   inner layer  AES-256-GCM through WebCrypto (SubtleCrypto)
//   outer layer  ChaCha20-Poly1305 from @noble/ciphers (vetted, MIT; WebCrypto has no ChaCha20)
//   sub-keys     HKDF-SHA-512 through WebCrypto, label "fabric-enc-v2|purpose|context"
//
// This is NOT a new cipher and there is no "AES-512". See shared/cascade.js for the design.

export const FORMAT = 'fabric-enc-v2';
const MASTER_BYTES = 64; // 512 bits
const PREFIX = FORMAT + '.';

const inBrowser = typeof globalThis.document !== 'undefined' || typeof globalThis.WorkerGlobalScope !== 'undefined';
const spec = inBrowser ? '/vendor/noble/ciphers/chacha.js' : '@noble/ciphers/chacha.js';
const { chacha20poly1305 } = await import(spec);

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export class CascadeWebError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const rand = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));

function assertMaster(master) {
  if (!(master instanceof Uint8Array) || master.length !== MASTER_BYTES) {
    throw new CascadeWebError('bad_master', `master key must be ${MASTER_BYTES} bytes (512 bits)`);
  }
}

function assertContext(context) {
  if (typeof context !== 'string' || context.length === 0 || context.length > 512) {
    throw new CascadeWebError('bad_context', 'context must be a non-empty string up to 512 characters');
  }
}

/** Two independent 256-bit keys for one purpose and context, via HKDF-SHA-512. */
export async function deriveCascadeKeysWeb(master, purpose, context) {
  assertMaster(master);
  assertContext(context);
  const base = await subtle.importKey('raw', master, 'HKDF', false, ['deriveBits']);
  const info = enc.encode(`${FORMAT}|${purpose}|${context}`);
  const okm = new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-512', salt: new Uint8Array(0), info }, base, 512));
  return { aes: okm.subarray(0, 32), chacha: okm.subarray(32, 64) };
}

/** Encrypt bytes under the cascade. Returns the same envelope string as shared/cascade.js. */
export async function sealCascadeWeb(master, purpose, context, plaintext, aad = new Uint8Array(0)) {
  const data = typeof plaintext === 'string' ? enc.encode(plaintext) : plaintext;
  const keys = await deriveCascadeKeysWeb(master, purpose, context);
  const fullAad = concat(enc.encode(`${FORMAT}|${purpose}|${context}|`), aad);

  const n1 = rand(NONCE_BYTES);
  const aesKey = await subtle.importKey('raw', keys.aes, 'AES-GCM', false, ['encrypt', 'decrypt']);
  const innerCt = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: n1, additionalData: fullAad, tagLength: 128 }, aesKey, data));

  const n2 = rand(NONCE_BYTES);
  const outerCt = chacha20poly1305(keys.chacha, n2, fullAad).encrypt(innerCt);

  const body = { v: 2, n1: b64u(n1), n2: b64u(n2), ct: b64u(outerCt) };
  return PREFIX + b64u(enc.encode(JSON.stringify(body)));
}

/** Decrypt an envelope. Throws CascadeWebError on any tamper, wrong key or wrong context. */
export async function openCascadeWeb(master, purpose, context, envelope, aad = new Uint8Array(0)) {
  const { n1, n2, ct } = parseEnvelope(envelope);
  const keys = await deriveCascadeKeysWeb(master, purpose, context);
  const fullAad = concat(enc.encode(`${FORMAT}|${purpose}|${context}|`), aad);
  try {
    const innerCt = chacha20poly1305(keys.chacha, n2, fullAad).decrypt(ct);
    const aesKey = await subtle.importKey('raw', keys.aes, 'AES-GCM', false, ['decrypt']);
    return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: n1, additionalData: fullAad, tagLength: 128 }, aesKey, innerCt));
  } catch {
    throw new CascadeWebError('auth_failed', 'authentication failed: wrong key, context or the data was changed');
  }
}

function parseEnvelope(envelope) {
  const body = parseBody(envelope);
  const n1 = unb64u(body.n1);
  const n2 = unb64u(body.n2);
  const ct = unb64u(body.ct);
  if (n1.length !== NONCE_BYTES || n2.length !== NONCE_BYTES || ct.length < 2 * TAG_BYTES) {
    throw new CascadeWebError('bad_format', 'envelope fields have the wrong size');
  }
  return { n1, n2, ct };
}

function parseBody(envelope) {
  if (typeof envelope !== 'string' || !envelope.startsWith(PREFIX)) {
    throw new CascadeWebError('bad_format', `not a ${FORMAT} envelope`);
  }
  try {
    const body = JSON.parse(new TextDecoder().decode(unb64u(envelope.slice(PREFIX.length))));
    if (!body || typeof body !== 'object' || body.v !== 2
      || typeof body.n1 !== 'string' || typeof body.n2 !== 'string' || typeof body.ct !== 'string') {
      throw new Error('shape');
    }
    return body;
  } catch {
    throw new CascadeWebError('bad_format', 'envelope body is not a valid fabric-enc-v2 body');
  }
}

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function b64u(bytes) {
  let s = '';
  for (const x of bytes) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function unb64u(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) {
    throw new CascadeWebError('bad_format', 'envelope is not base64url');
  }
  const s = text.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
