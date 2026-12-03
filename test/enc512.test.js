// fabric-enc-v2 (512-bit key material, AES-256-GCM + ChaCha20-Poly1305 cascade, HKDF-SHA-512).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FORMAT_ID, MASTER_KEY_BYTES, generateMasterKey, deriveCascadeKeys, labelFor,
  seal, open, openAny, migrateToV2, isEncV2, toText, fromText,
} from '../shared/enc512.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const label = labelFor({ scope: 'user', id: 'u-1', object: 'msg-42', purpose: 'message' });

test('a 512-bit master key is 64 random bytes and the format id is fabric-enc-v2', () => {
  const k = generateMasterKey();
  assert.equal(k.length, MASTER_KEY_BYTES);
  assert.equal(MASTER_KEY_BYTES * 8, 512);
  assert.equal(FORMAT_ID, 'fabric-enc-v2');
  assert.notDeepEqual(generateMasterKey(), k);
});

test('round trip for empty, small and large payloads', () => {
  const master = generateMasterKey();
  for (const size of [0, 1, 15, 16, 17, 4096, 1 << 20]) {
    const pt = new Uint8Array(size).map((_, i) => (i * 31) & 0xff);
    const env = seal(master, label, pt);
    assert.equal(isEncV2(env), true);
    assert.deepEqual(open(master, label, env), pt);
  }
});

test('the envelope carries neither the plaintext nor the key material', () => {
  const master = generateMasterKey();
  const pt = enc.encode('the launch is on Tuesday, do not share');
  const env = seal(master, label, pt);
  const hex = Buffer.from(env).toString('hex');
  assert.equal(hex.includes(Buffer.from(pt).toString('hex')), false);
  assert.equal(hex.includes(Buffer.from(master).toString('hex').slice(0, 32)), false);
});

test('a single flipped bit anywhere in the envelope fails authentication', () => {
  const master = generateMasterKey();
  const env = seal(master, label, enc.encode('tamper-evident'));
  // every byte position, including the magic, nonces and both tags
  for (let i = 0; i < env.length; i += 1) {
    const bad = env.slice();
    bad[i] ^= 0x01;
    assert.throws(() => open(master, label, bad), /fabric-enc-v2|authentication/, `byte ${i}`);
  }
});

test('a wrong master key fails and a wrong label fails', () => {
  const master = generateMasterKey();
  const env = seal(master, label, enc.encode('secret'));
  assert.throws(() => open(generateMasterKey(), label, env), /authentication failed/);
  const otherLabel = labelFor({ scope: 'user', id: 'u-1', object: 'msg-43', purpose: 'message' });
  assert.throws(() => open(master, otherLabel, env), /authentication failed/);
});

test('caller AAD is bound: a different AAD does not open the envelope', () => {
  const master = generateMasterKey();
  const env = seal(master, label, enc.encode('row'), enc.encode('row-7'));
  assert.deepEqual(open(master, label, env, enc.encode('row-7')), enc.encode('row'));
  assert.throws(() => open(master, label, env, enc.encode('row-8')), /authentication failed/);
  assert.throws(() => open(master, label, env), /authentication failed/);
});

test('the two cascade keys are distinct 256-bit keys derived per label', () => {
  const master = generateMasterKey();
  const a = deriveCascadeKeys(master, label);
  const b = deriveCascadeKeys(master, labelFor({ scope: 'org', id: 'o-9', purpose: 'backup' }));
  assert.equal(a.aesKey.length, 32);
  assert.equal(a.chachaKey.length, 32);
  assert.notDeepEqual(a.aesKey, a.chachaKey);
  assert.notDeepEqual(a.aesKey, b.aesKey);
  assert.deepEqual(deriveCascadeKeys(master, label).aesKey, a.aesKey); // deterministic
});

test('nonces are fresh on every seal: 20,000 envelopes of one plaintext share no nonce', () => {
  const master = generateMasterKey();
  const pt = enc.encode('same plaintext');
  const seen = new Set();
  for (let i = 0; i < 20000; i += 1) {
    const env = seal(master, label, pt);
    const nonces = Buffer.from(env.subarray(4, 28)).toString('hex');
    assert.equal(seen.has(nonces), false, `nonce repeated at ${i}`);
    seen.add(nonces);
  }
  assert.equal(seen.size, 20000);
});

test('text form round-trips through base64url', () => {
  const master = generateMasterKey();
  const env = seal(master, label, enc.encode('json-safe'));
  const text = toText(env);
  assert.match(text, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(open(master, label, fromText(text)), enc.encode('json-safe'));
});

test('migration: a legacy value is re-sealed as v2 on write, and v2 is left alone', () => {
  const master = generateMasterKey();
  // a legacy value: plaintext XOR'd with a fixed byte, standing in for an old format
  const legacy = Uint8Array.from(enc.encode('old record'), (b) => b ^ 0x5a);
  const readLegacy = (bytes) => Uint8Array.from(bytes, (b) => b ^ 0x5a);

  assert.equal(isEncV2(legacy), false);
  const upgraded = migrateToV2(master, label, legacy, readLegacy);
  assert.equal(isEncV2(upgraded), true);
  assert.equal(dec.decode(open(master, label, upgraded)), 'old record');

  // already v2: nothing is rewritten
  assert.equal(migrateToV2(master, label, upgraded, readLegacy), null);

  const r = openAny(master, label, legacy, readLegacy);
  assert.equal(r.upgraded, true);
  assert.equal(dec.decode(r.plaintext), 'old record');
  assert.equal(openAny(master, label, upgraded, readLegacy).upgraded, false);
});

test('a malformed or short input is rejected before any key work', () => {
  const master = generateMasterKey();
  assert.throws(() => open(master, label, new Uint8Array(10)), /not a fabric-enc-v2 envelope/);
  assert.throws(() => open(master, label, enc.encode('FE2\x02xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')), /not a fabric-enc-v2 envelope/);
  assert.throws(() => seal(new Uint8Array(32), label, enc.encode('x')), /64 bytes/);
});
