// One loader for the vetted @noble libraries the crypto modules use (MIT, Paul Miller; see
// THIRD_PARTY_NOTICES.md). Node imports them from node_modules; the browser gets the same files
// from the relay under /vendor/noble/, so pages load no third-party script.
const inBrowser = typeof globalThis.document !== 'undefined' || typeof globalThis.WorkerGlobalScope !== 'undefined';
const root = inBrowser ? '/vendor/noble/' : '@noble/';

const [aes, chacha, hkdf, sha2, utils, edwards, kem] = await Promise.all([
  import(`${root}ciphers/aes.js`),
  import(`${root}ciphers/chacha.js`),
  import(`${root}hashes/hkdf.js`),
  import(`${root}hashes/sha2.js`),
  import(`${root}hashes/utils.js`),
  import(`${root}curves/ed448.js`),
  import(`${root}post-quantum/ml-kem.js`),
]);

export const gcm = aes.gcm; // AES-256-GCM
export const chacha20poly1305 = chacha.chacha20poly1305;
export const hkdfSha512 = (ikm, salt, info, length) => hkdf.hkdf(sha2.sha512, ikm, salt, info, length);
export const sha512 = sha2.sha512;
export const randomBytes = utils.randomBytes;
export const concatBytes = utils.concatBytes;
export const ed448 = edwards.ed448;
export const x448 = edwards.x448;
export const mlKem1024 = kem.ml_kem1024;
