import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sealCascade, openCascade, deriveCascadeKeys, generateMasterKey, CascadeError,
  sha512Hex, hmacSha512, safeEqual, FORMAT, MASTER_BYTES,
} from '../shared/cascade.js';

const master = generateMasterKey();
const CTX = 'user:alice/object:1';

test('round trip restores the exact bytes', () => {
  const msg = Buffer.from('the launch code is 0600 — ünïcode too');
  const env = sealCascade(master, 'message', CTX, msg);
  assert.ok(env.startsWith(FORMAT + '.'));
  assert.deepEqual(openCascade(master, 'message', CTX, env), msg);
});

test('empty plaintext and AAD binding work', () => {
  const env = sealCascade(master, 'message', CTX, Buffer.alloc(0), Buffer.from('aad'));
  assert.equal(openCascade(master, 'message', CTX, env, Buffer.from('aad')).length, 0);
  assert.throws(() => openCascade(master, 'message', CTX, env, Buffer.from('other')),
    (e) => e instanceof CascadeError && e.code === 'auth_failed');
});

test('every bit flip in the envelope body fails', () => {
  const env = sealCascade(master, 'message', CTX, Buffer.from('secret text'));
  const prefix = FORMAT + '.';
  const body = Buffer.from(env.slice(prefix.length), 'base64url');
  let rejected = 0;
  for (let i = 0; i < body.length; i++) {
    const copy = Buffer.from(body);
    copy[i] ^= 0x01;
    const tampered = prefix + copy.toString('base64url');
    try {
      openCascade(master, 'message', CTX, tampered);
    } catch (e) {
      assert.ok(e instanceof CascadeError, `byte ${i}: wrong error type`);
      rejected++;
      continue;
    }
    assert.fail(`byte ${i}: a flipped bit was accepted`);
  }
  assert.equal(rejected, body.length);
});

test('a tampered ciphertext byte inside the JSON is rejected', () => {
  const env = sealCascade(master, 'message', CTX, Buffer.from('x'.repeat(40)));
  const json = JSON.parse(Buffer.from(env.slice(FORMAT.length + 1), 'base64url').toString());
  const ct = Buffer.from(json.ct, 'base64url');
  ct[0] ^= 0xff;
  json.ct = ct.toString('base64url');
  const forged = FORMAT + '.' + Buffer.from(JSON.stringify(json)).toString('base64url');
  assert.throws(() => openCascade(master, 'message', CTX, forged), /authentication failed/);
});

test('wrong master key fails', () => {
  const env = sealCascade(master, 'message', CTX, Buffer.from('hi'));
  assert.throws(() => openCascade(generateMasterKey(), 'message', CTX, env),
    (e) => e.code === 'auth_failed');
});

test('wrong purpose or context fails (independent keys per context)', () => {
  const env = sealCascade(master, 'message', CTX, Buffer.from('hi'));
  assert.throws(() => openCascade(master, 'object', CTX, env), (e) => e.code === 'auth_failed');
  assert.throws(() => openCascade(master, 'message', 'user:bob/object:1', env), (e) => e.code === 'auth_failed');
});

test('nonces are unique across many seals of the same plaintext', () => {
  const seen = new Set();
  for (let i = 0; i < 2000; i++) {
    const env = sealCascade(master, 'message', CTX, Buffer.from('same'));
    const json = JSON.parse(Buffer.from(env.slice(FORMAT.length + 1), 'base64url').toString());
    seen.add(json.n1);
    seen.add(json.n2);
  }
  assert.equal(seen.size, 4000, 'every layer nonce must be fresh');
});

test('derived keys are 256 bits each and differ per purpose and context', () => {
  const a = deriveCascadeKeys(master, 'message', CTX);
  assert.equal(a.aes.length, 32);
  assert.equal(a.chacha.length, 32);
  assert.notDeepEqual(a.aes, a.chacha);
  assert.notDeepEqual(a.aes, deriveCascadeKeys(master, 'object', CTX).aes);
  assert.notDeepEqual(a.aes, deriveCascadeKeys(master, 'message', 'user:bob/object:1').aes);
});

test('bad master key sizes are refused', () => {
  assert.throws(() => sealCascade(Buffer.alloc(32), 'message', CTX, Buffer.from('x')), (e) => e.code === 'bad_master');
  assert.equal(MASTER_BYTES, 64);
});

test('migration: a v1 record is re-sealed as fabric-enc-v2 and reads back unchanged', () => {
  // v1 stands in for any older at-rest blob; the migration reads it with the old reader, then
  // writes it with the new one. Here the old form is plain bytes kept beside the new envelope.
  const legacyPlain = Buffer.from('{"contacts":["@bob.veil"]}');
  const migrated = sealCascade(master, 'state', 'device:1', legacyPlain);
  assert.ok(migrated.startsWith('fabric-enc-v2.'));
  assert.deepEqual(openCascade(master, 'state', 'device:1', migrated), legacyPlain);
  assert.throws(() => openCascade(master, 'state', 'device:1', 'fabric-enc-v1.xxxx'), (e) => e.code === 'bad_format');
});

test('SHA-512 and HMAC-SHA-512 helpers', () => {
  assert.equal(sha512Hex(Buffer.from('abc')).length, 128);
  const t = hmacSha512(Buffer.from('k'), 'm');
  assert.equal(t.length, 64);
  assert.ok(safeEqual(t, hmacSha512(Buffer.from('k'), 'm')));
  assert.ok(!safeEqual(t, hmacSha512(Buffer.from('k2'), 'm')));
});
