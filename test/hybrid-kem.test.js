import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  hybridKeygen, hybridEncapsulate, hybridDecapsulate, sealMessage, openMessage,
  signingKeygen, signMessage, verifyMessage, MESSAGE_KEY_BYTES, X448_BYTES, MLKEM1024_BYTES,
} from '../shared/hybrid-kem.js';

const CTX = 'conv:alice|bob|v1';
const text = (s) => new TextEncoder().encode(s);

test('round trip: both ends derive the same 512-bit key and the message opens', async () => {
  const bob = hybridKeygen();
  const { packet, key } = hybridEncapsulate(bob.public, CTX);
  assert.equal(key.length, MESSAGE_KEY_BYTES);
  assert.equal(packet.ephemeral.length, X448_BYTES);
  assert.equal(packet.kem.length, MLKEM1024_BYTES);

  const bobKey = hybridDecapsulate(bob.secret, packet, bob.public, CTX);
  assert.deepEqual(Buffer.from(bobKey), Buffer.from(key));

  const env = await sealMessage(key, CTX, text('hello 512'));
  assert.equal(new TextDecoder().decode(await openMessage(bobKey, CTX, env)), 'hello 512');
});

test('the server-side copy is ciphertext only', async () => {
  const bob = hybridKeygen();
  const { key } = hybridEncapsulate(bob.public, CTX);
  const env = await sealMessage(key, CTX, text('the meeting is at noon'));
  assert.ok(!env.includes('meeting'));
  assert.ok(env.startsWith('fabric-enc-v2.'));
});

test('a wrong recipient cannot decrypt', async () => {
  const bob = hybridKeygen();
  const mallory = hybridKeygen();
  const { packet, key } = hybridEncapsulate(bob.public, CTX);
  const env = await sealMessage(key, CTX, text('for bob only'));
  const malloryKey = hybridDecapsulate(mallory.secret, packet, mallory.public, CTX);
  assert.notDeepEqual(Buffer.from(malloryKey), Buffer.from(key));
  await assert.rejects(openMessage(malloryKey, CTX, env), (e) => e.code === 'auth_failed');
});

test('tampering with the packet or the message fails', async () => {
  const bob = hybridKeygen();
  const { packet, key } = hybridEncapsulate(bob.public, CTX);
  const env = await sealMessage(key, CTX, text('tamper me'));

  for (const field of ['ephemeral', 'kem']) {
    const bad = { ...packet, [field]: Uint8Array.from(packet[field]) };
    bad[field][3] ^= 0x01;
    const k = hybridDecapsulate(bob.secret, bad, bob.public, CTX);
    await assert.rejects(openMessage(k, CTX, env), (e) => e.code === 'auth_failed', `${field} bit flip`);
  }

  const body = env.slice('fabric-enc-v2.'.length);
  const raw = Buffer.from(body, 'base64url');
  raw[raw.length >> 1] ^= 0x01;
  const flipped = 'fabric-enc-v2.' + raw.toString('base64url');
  await assert.rejects(openMessage(key, CTX, flipped));
});

test('the context is bound: another conversation cannot open the message', async () => {
  const bob = hybridKeygen();
  const { packet, key } = hybridEncapsulate(bob.public, CTX);
  const env = await sealMessage(key, CTX, text('bound'));
  const otherKey = hybridDecapsulate(bob.secret, packet, bob.public, 'conv:alice|carol|v1');
  assert.notDeepEqual(Buffer.from(otherKey), Buffer.from(key));
  await assert.rejects(openMessage(otherKey, 'conv:alice|carol|v1', env), (e) => e.code === 'auth_failed');
});

test('each encapsulation is fresh: no two packets or keys repeat', () => {
  const bob = hybridKeygen();
  const seen = new Set();
  for (let i = 0; i < 20; i++) {
    const { packet, key } = hybridEncapsulate(bob.public, CTX);
    seen.add(Buffer.from(packet.ephemeral).toString('hex'));
    seen.add(Buffer.from(key).toString('hex'));
  }
  assert.equal(seen.size, 40);
});

test('malformed public keys and packets are refused', () => {
  const bob = hybridKeygen();
  assert.throws(() => hybridEncapsulate({ x448: new Uint8Array(55), mlkem: bob.public.mlkem }, CTX), (e) => e.code === 'bad_public');
  const { packet } = hybridEncapsulate(bob.public, CTX);
  assert.throws(() => hybridDecapsulate(bob.secret, { ...packet, kem: packet.kem.slice(1) }, bob.public, CTX), (e) => e.code === 'bad_packet');
});

test('Ed448 signatures: the right key and bytes verify, anything else does not', () => {
  const alice = signingKeygen();
  const other = signingKeygen();
  const msg = text('from alice');
  const sig = signMessage(alice.secretKey, msg);
  assert.equal(verifyMessage(alice.publicKey, sig, msg), true);
  assert.equal(verifyMessage(alice.publicKey, sig, text('from mallory')), false);
  assert.equal(verifyMessage(other.publicKey, sig, msg), false);
  const bad = Uint8Array.from(sig);
  bad[0] ^= 1;
  assert.equal(verifyMessage(alice.publicKey, bad, msg), false);
});
