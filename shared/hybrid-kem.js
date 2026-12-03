// Hybrid key agreement for FabriC++ to FabriC++ end-to-end messages: X448 + ML-KEM-1024.
//
//   ephemeral X448 + ML-KEM-1024 encapsulation to the recipient's public keys
//   ikm   = X448 shared secret (56 bytes) || ML-KEM-1024 shared secret (32 bytes)
//   salt  = SHA-512 of the transcript (both public keys, the ephemeral key, the KEM ciphertext)
//   info  = label | context
//   key   = HKDF-SHA-512(ikm, salt, info, 64 bytes): a 512-bit message key
//
// Either primitive alone protects the key: an attacker must break X448 and ML-KEM-1024 together.
// The message itself is sealed with the fabric-enc-v2 cascade (shared/cascade-web.js) under that
// key. Signatures use Ed448 (RFC 8032) so a recipient can verify the sender.
// Vetted libraries only (@noble/curves, @noble/post-quantum, @noble/hashes); no hand-rolled crypto.

import { sealCascadeWeb, openCascadeWeb } from './cascade-web.js';

const inBrowser = typeof globalThis.document !== 'undefined' || typeof globalThis.WorkerGlobalScope !== 'undefined';
const load = (vendor, node) => import(inBrowser ? vendor : node);
const { x448 } = await load('/vendor/noble/curves/ed448.js', '@noble/curves/ed448.js');
const { ed448 } = await load('/vendor/noble/curves/ed448.js', '@noble/curves/ed448.js');
const { ml_kem1024 } = await load('/vendor/noble/post-quantum/ml-kem.js', '@noble/post-quantum/ml-kem.js');
const { hkdf } = await load('/vendor/noble/hashes/hkdf.js', '@noble/hashes/hkdf.js');
const { sha512 } = await load('/vendor/noble/hashes/sha2.js', '@noble/hashes/sha2.js');

const enc = new TextEncoder();
export const SUITE = 'X448+ML-KEM-1024';
export const LABEL = 'FABRIC/e2ee/v2/hybrid-x448-mlkem1024';
export const X448_BYTES = 56;
export const MLKEM1024_BYTES = 1568; // public key and ciphertext are both 1568 bytes
export const ED448_PUBLIC_BYTES = 57;
export const MESSAGE_KEY_BYTES = 64;

export class HybridKemError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

/** A recipient's public bundle: what other people may see. */
export function hybridKeygen() {
  const x = x448.utils.randomSecretKey();
  const k = ml_kem1024.keygen();
  return {
    secret: { x448: x, mlkem: k.secretKey },
    public: { x448: x448.getPublicKey(x), mlkem: k.publicKey },
  };
}

function checkPublic(pub) {
  if (!pub || !(pub.x448 instanceof Uint8Array) || pub.x448.length !== X448_BYTES) {
    throw new HybridKemError('bad_public', 'recipient X448 key has the wrong size');
  }
  if (!(pub.mlkem instanceof Uint8Array) || pub.mlkem.length !== MLKEM1024_BYTES) {
    throw new HybridKemError('bad_public', 'recipient ML-KEM-1024 key has the wrong size');
  }
}

function combine({ ssX, ssK, ephemeral, kem, recipient, context }) {
  const transcript = sha512(cat(ephemeral, kem, recipient.x448, recipient.mlkem));
  return hkdf(sha512, cat(ssX, ssK), transcript, enc.encode(`${LABEL}|${context}`), MESSAGE_KEY_BYTES);
}

/** Sender side. Returns the packet to send and the 512-bit message key. */
export function hybridEncapsulate(recipient, context) {
  checkPublic(recipient);
  const eph = x448.utils.randomSecretKey();
  const ephemeral = x448.getPublicKey(eph);
  const ssX = x448.getSharedSecret(eph, recipient.x448);
  const { cipherText: kem, sharedSecret: ssK } = ml_kem1024.encapsulate(recipient.mlkem);
  const key = combine({ ssX, ssK, ephemeral, kem, recipient, context });
  return { packet: { ephemeral, kem }, key };
}

/**
 * Recipient side. Never throws on a wrong recipient: ML-KEM returns an unrelated secret, so the
 * key is simply different and the cascade refuses to open (see sealMessage / openMessage).
 */
export function hybridDecapsulate(secret, packet, recipientPublic, context) {
  checkPublic(recipientPublic);
  if (!(packet?.ephemeral instanceof Uint8Array) || packet.ephemeral.length !== X448_BYTES) {
    throw new HybridKemError('bad_packet', 'ephemeral key has the wrong size');
  }
  if (!(packet.kem instanceof Uint8Array) || packet.kem.length !== MLKEM1024_BYTES) {
    throw new HybridKemError('bad_packet', 'KEM ciphertext has the wrong size');
  }
  const ssX = x448.getSharedSecret(secret.x448, packet.ephemeral);
  const ssK = ml_kem1024.decapsulate(packet.kem, secret.mlkem);
  return combine({ ssX, ssK, ephemeral: packet.ephemeral, kem: packet.kem, recipient: recipientPublic, context });
}

/** Seal one message (or media payload) under a message key. Returns the envelope string. */
export function sealMessage(key, context, plaintext) {
  return sealCascadeWeb(key, 'message', context, plaintext);
}

/** Open a sealed message. Throws with code auth_failed when the key or context is wrong. */
export function openMessage(key, context, envelope) {
  return openCascadeWeb(key, 'message', context, envelope);
}

const SIG_CONTEXT = enc.encode('FABRIC/e2ee/v2/sig');

/** Ed448 signing keys for a device. */
export function signingKeygen() {
  const secretKey = ed448.utils.randomSecretKey();
  return { secretKey, publicKey: ed448.getPublicKey(secretKey) };
}

/** Sign a message. The domain label keeps these signatures apart from any other use of the key. */
export function signMessage(secretKey, bytes) {
  return ed448.sign(bytes, secretKey, { context: SIG_CONTEXT });
}

/** True only when the signature was made by this public key over these exact bytes. */
export function verifyMessage(publicKey, signature, bytes) {
  try {
    return ed448.verify(signature, bytes, publicKey, { context: SIG_CONTEXT });
  } catch {
    return false;
  }
}
