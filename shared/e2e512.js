// FabriC++ end-to-end sealing (fabric-e2e-512-v2).
//
// Key agreement is hybrid: ephemeral X448 plus ML-KEM-1024 (post-quantum). Both shared secrets
// go through HKDF-SHA-512 into a 512-bit message key, which splits into two independent 256-bit
// keys for the cascade (AES-256-GCM, then ChaCha20-Poly1305). The packet is signed with Ed448 so
// the recipient verifies the sender. Servers only ever see the packet, never a key.
//
// Packet layout:
//   magic "FE2E" (4) | version 0x01 (1) | ephX448 (56) | mlkem1024 ct (1568)
//   | sender Ed448 pub (57) | nonceA (12) | nonceB (12) | body (plaintext + 2 tags) | Ed448 sig (114)
//
// This module is stateless. Forward secrecy for 1:1 chats comes from the double ratchet in
// shared/ratchet.js; here each packet uses a fresh ephemeral key.

import {
  gcm, chacha20poly1305, hkdfSha512, sha512, randomBytes, concatBytes, ed448, x448, mlKem1024,
} from './noble.js';

export const SUITE = 'fabric-e2e-512-v2';
const MAGIC = Uint8Array.from([0x46, 0x45, 0x32, 0x45]); // "FE2E"
const VERSION = 0x01;
const X448_BYTES = 56;
const KEM_CT_BYTES = 1568;
const ED448_PUB_BYTES = 57;
const ED448_SIG_BYTES = 114;
const NONCE_BYTES = 12;
const HEADER_BYTES = MAGIC.length + 1 + X448_BYTES + KEM_CT_BYTES + ED448_PUB_BYTES + NONCE_BYTES * 2;
const enc = new TextEncoder();

/** A new identity: X448 (key agreement), ML-KEM-1024 (post-quantum) and Ed448 (signing). */
export function generateIdentity() {
  const x = x448.keygen();
  const k = mlKem1024.keygen();
  const s = ed448.keygen();
  return {
    x448: { secretKey: x.secretKey, publicKey: x.publicKey },
    mlkem: { secretKey: k.secretKey, publicKey: k.publicKey },
    ed448: { secretKey: s.secretKey, publicKey: s.publicKey },
  };
}

/** The public half only: what goes to the key directory. Never the secret keys. */
export function publicBundle(identity) {
  return {
    x448: identity.x448.publicKey,
    mlkem: identity.mlkem.publicKey,
    ed448: identity.ed448.publicKey,
  };
}

// Mix (ikm, salt, info) into 64 bytes and split into two 32-byte cascade keys.
function cascadeKeys(ikm, salt, info) {
  const okm = hkdfSha512(ikm, salt, enc.encode(info), 64);
  return { aesKey: okm.slice(0, 32), chachaKey: okm.slice(32, 64) };
}

function transcriptSalt(parts) {
  return sha512(concatBytes(...parts.map((p) => (typeof p === 'string' ? enc.encode(p) : p))));
}

/** Context bytes must be short and printable, like a conversation id or a mail thread id. */
function checkContext(context) {
  if (typeof context !== 'string' || !/^[ -~]{1,200}$/.test(context)) throw new Error('e2e: context must be 1-200 printable characters');
  return context;
}

/**
 * Seal `plaintext` to a recipient's public bundle, signed by the sender's identity.
 * `context` binds the packet to a conversation or mail thread (it is authenticated, not sent in clear
 * beyond what the caller already knows).
 */
export function sealPacket({ plaintext, sender, recipient, context }) {
  if (!(plaintext instanceof Uint8Array)) throw new TypeError('e2e: plaintext must be bytes');
  checkContext(context);
  const eph = x448.keygen();
  const ss1 = x448.getSharedSecret(eph.secretKey, recipient.x448);
  const { cipherText: kemCt, sharedSecret: ss2 } = mlKem1024.encapsulate(recipient.mlkem);
  const salt = transcriptSalt([eph.publicKey, kemCt, recipient.x448, recipient.mlkem, sender.ed448.publicKey]);
  const { aesKey, chachaKey } = cascadeKeys(concatBytes(ss1, ss2), salt, `FABRIC/e2e-512/message|${context}`);

  const nonceA = randomBytes(NONCE_BYTES);
  const nonceB = randomBytes(NONCE_BYTES);
  const header = concatBytes(MAGIC, Uint8Array.of(VERSION), eph.publicKey, kemCt, sender.ed448.publicKey, nonceA, nonceB);
  const ad = concatBytes(header, enc.encode(context));
  const inner = gcm(aesKey, nonceA, ad).encrypt(plaintext);
  const body = chacha20poly1305(chachaKey, nonceB, ad).encrypt(inner);
  const unsigned = concatBytes(header, body);
  const sig = ed448.sign(concatBytes(unsigned, enc.encode(context)), sender.ed448.secretKey);
  return concatBytes(unsigned, sig);
}

/**
 * Open a packet with the recipient's identity. `expectedSender` is the sender's Ed448 public key
 * from the key directory; the packet must come from that key. Throws on any failure.
 */
export function openPacket({ packet, recipient, expectedSender, context }) {
  checkContext(context);
  if (!(packet instanceof Uint8Array) || packet.length < HEADER_BYTES + 16 * 2 + ED448_SIG_BYTES) throw new Error('e2e: short packet');
  for (let i = 0; i < MAGIC.length; i++) if (packet[i] !== MAGIC[i]) throw new Error('e2e: not a fabric-e2e packet');
  if (packet[MAGIC.length] !== VERSION) throw new Error('e2e: unsupported version');

  let o = MAGIC.length + 1;
  const ephPub = packet.subarray(o, o += X448_BYTES);
  const kemCt = packet.subarray(o, o += KEM_CT_BYTES);
  const senderPub = packet.subarray(o, o += ED448_PUB_BYTES);
  const nonceA = packet.subarray(o, o += NONCE_BYTES);
  const nonceB = packet.subarray(o, o += NONCE_BYTES);
  const header = packet.subarray(0, HEADER_BYTES);
  const sig = packet.subarray(packet.length - ED448_SIG_BYTES);
  const unsigned = packet.subarray(0, packet.length - ED448_SIG_BYTES);
  const body = packet.subarray(HEADER_BYTES, packet.length - ED448_SIG_BYTES);

  if (expectedSender && !equalBytes(expectedSender, senderPub)) throw new Error('e2e: sender key does not match');
  if (!ed448.verify(sig, concatBytes(unsigned, enc.encode(context)), senderPub)) throw new Error('e2e: signature invalid');

  const ss1 = x448.getSharedSecret(recipient.x448.secretKey, ephPub);
  const ss2 = mlKem1024.decapsulate(kemCt, recipient.mlkem.secretKey);
  const salt = transcriptSalt([ephPub, kemCt, recipient.x448.publicKey, recipient.mlkem.publicKey, senderPub]);
  const { aesKey, chachaKey } = cascadeKeys(concatBytes(ss1, ss2), salt, `FABRIC/e2e-512/message|${context}`);
  const ad = concatBytes(header, enc.encode(context));
  try {
    const inner = chacha20poly1305(chachaKey, nonceB, ad).decrypt(body);
    return gcm(aesKey, nonceA, ad).decrypt(inner);
  } catch {
    throw new Error('e2e: authentication failed');
  }
}

function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

/**
 * Safety number for two identities: 12 groups of 5 digits, the same whichever side computes it.
 * Users compare it out of band to verify the keys.
 */
export function safetyNumber(a, b) {
  const [first, second] = [publicBundle(a), publicBundle(b)];
  const keyOf = (bundle) => concatBytes(bundle.x448, bundle.mlkem, bundle.ed448);
  const [lo, hi] = [keyOf(first), keyOf(second)];
  const ordered = equalBytes(lo, hi) || lexLess(lo, hi) ? [lo, hi] : [hi, lo];
  const digest = sha512(concatBytes(enc.encode('FABRIC/e2e-512/safety|'), ...ordered));
  const groups = [];
  for (let i = 0; i < 12; i++) {
    const n = ((digest[i * 4] << 24) >>> 0) + (digest[i * 4 + 1] << 16) + (digest[i * 4 + 2] << 8) + digest[i * 4 + 3];
    groups.push(String(n % 100000).padStart(5, '0'));
  }
  return groups.join(' ');
}

function lexLess(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] < b[i];
  return a.length < b.length;
}
