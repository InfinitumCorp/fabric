// fabric-e2e-512-v2: hybrid X448 + ML-KEM-1024, HKDF-SHA-512, AES-256-GCM + ChaCha20-Poly1305, Ed448.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  generateIdentity, publicBundle, sealPacket, openPacket, safetyNumber,
} from '../shared/e2e512.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const CTX = 'chat:thread-1';

test('round trip: sealed by Ana, opened by Ben, verified against Ana directory key', () => {
  const ana = generateIdentity();
  const ben = generateIdentity();
  const packet = sealPacket({
    plaintext: enc.encode('hello, end to end'), sender: ana, recipient: publicBundle(ben), context: CTX,
  });
  const out = openPacket({ packet, recipient: ben, expectedSender: ana.ed448.publicKey, context: CTX });
  assert.equal(dec.decode(out), 'hello, end to end');
});

test('tampering fails: a flipped bit in the body, the header or the signature is rejected', () => {
  const ana = generateIdentity();
  const ben = generateIdentity();
  const packet = sealPacket({ plaintext: enc.encode('tamper'), sender: ana, recipient: publicBundle(ben), context: CTX });
  for (const i of [5, 60, 1600, 1700, 1750, packet.length - 1, packet.length - 60]) {
    const bad = packet.slice();
    bad[i] ^= 0x01;
    assert.throws(() => openPacket({ packet: bad, recipient: ben, expectedSender: ana.ed448.publicKey, context: CTX }), /e2e:/, `byte ${i}`);
  }
});

test('a wrong recipient cannot decrypt', () => {
  const ana = generateIdentity();
  const ben = generateIdentity();
  const eve = generateIdentity();
  const packet = sealPacket({ plaintext: enc.encode('for ben only'), sender: ana, recipient: publicBundle(ben), context: CTX });
  assert.throws(() => openPacket({ packet, recipient: eve, expectedSender: ana.ed448.publicKey, context: CTX }), /e2e: authentication failed/);
});

test('the signature must come from the expected sender and the bound context', () => {
  const ana = generateIdentity();
  const mallory = generateIdentity();
  const ben = generateIdentity();
  const packet = sealPacket({ plaintext: enc.encode('from ana'), sender: ana, recipient: publicBundle(ben), context: CTX });
  assert.throws(() => openPacket({ packet, recipient: ben, expectedSender: mallory.ed448.publicKey, context: CTX }), /sender key does not match/);
  assert.throws(() => openPacket({ packet, recipient: ben, expectedSender: ana.ed448.publicKey, context: 'chat:thread-2' }), /signature invalid/);
  // a forged packet re-signed by mallory is rejected against ana's key
  const forged = sealPacket({ plaintext: enc.encode('from mallory'), sender: mallory, recipient: publicBundle(ben), context: CTX });
  assert.throws(() => openPacket({ packet: forged, recipient: ben, expectedSender: ana.ed448.publicKey, context: CTX }), /sender key does not match/);
});

test('the server-side store holds only ciphertext: no plaintext or key bytes in the packet', () => {
  const ana = generateIdentity();
  const ben = generateIdentity();
  const secret = 'card 4111-1111 meet at dawn';
  const packet = sealPacket({ plaintext: enc.encode(secret), sender: ana, recipient: publicBundle(ben), context: CTX });
  const hex = Buffer.from(packet).toString('hex');
  assert.equal(hex.includes(Buffer.from(secret).toString('hex')), false);
  assert.equal(hex.includes(Buffer.from(ben.mlkem.secretKey.slice(0, 32)).toString('hex')), false);
  assert.equal(hex.includes(Buffer.from(ana.ed448.secretKey.slice(0, 32)).toString('hex')), false);
});

test('every packet uses fresh ephemeral keys: the same message twice differs', () => {
  const ana = generateIdentity();
  const ben = generateIdentity();
  const a = sealPacket({ plaintext: enc.encode('same'), sender: ana, recipient: publicBundle(ben), context: CTX });
  const b = sealPacket({ plaintext: enc.encode('same'), sender: ana, recipient: publicBundle(ben), context: CTX });
  assert.notDeepEqual(a, b);
});

test('key rotation: old packets open with the old identity, new packets need the new one', () => {
  const ana = generateIdentity();
  const benOld = generateIdentity();
  const oldPacket = sealPacket({ plaintext: enc.encode('before rotation'), sender: ana, recipient: publicBundle(benOld), context: CTX });
  const benNew = generateIdentity(); // Ben rotated his keys on a new device
  const newPacket = sealPacket({ plaintext: enc.encode('after rotation'), sender: ana, recipient: publicBundle(benNew), context: CTX });
  assert.equal(dec.decode(openPacket({ packet: oldPacket, recipient: benOld, expectedSender: ana.ed448.publicKey, context: CTX })), 'before rotation');
  assert.equal(dec.decode(openPacket({ packet: newPacket, recipient: benNew, expectedSender: ana.ed448.publicKey, context: CTX })), 'after rotation');
  assert.throws(() => openPacket({ packet: newPacket, recipient: benOld, expectedSender: ana.ed448.publicKey, context: CTX }));
  assert.throws(() => openPacket({ packet: oldPacket, recipient: benNew, expectedSender: ana.ed448.publicKey, context: CTX }));
});

test('safety number is symmetric, 12 groups of 5 digits, and changes when a key changes', () => {
  const ana = generateIdentity();
  const ben = generateIdentity();
  const n = safetyNumber(ana, ben);
  assert.equal(n, safetyNumber(ben, ana));
  assert.match(n, /^(\d{5} ){11}\d{5}$/);
  const benRotated = generateIdentity();
  assert.notEqual(n, safetyNumber(ana, benRotated));
});

test('a context must be printable and 1-200 characters', () => {
  const ana = generateIdentity();
  const ben = generateIdentity();
  assert.throws(() => sealPacket({ plaintext: enc.encode('x'), sender: ana, recipient: publicBundle(ben), context: '' }), /context/);
  assert.throws(() => sealPacket({ plaintext: enc.encode('x'), sender: ana, recipient: publicBundle(ben), context: 'a\nb' }), /context/);
});
