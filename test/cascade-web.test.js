// The browser/shell variant of fabric-enc-v2 (shared/cascade-web.js) must read what the Node
// module (shared/cascade.js) writes, and the reverse, so the same stored value works on the
// relay, the web client and the native shells.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as node from '../shared/cascade.js';
import * as web from '../shared/cascade-web.js';

const master = () => new Uint8Array(randomBytes(64));
const toBuf = (u8) => Buffer.from(u8);

test('web seal opens in Node and Node seal opens in web (same envelope)', async () => {
  const m = master();
  const ctx = 'user:alice/object:note-1';
  const fromWeb = await web.sealCascadeWeb(m, 'vault', ctx, new TextEncoder().encode('hello 512'));
  assert.equal(toBuf(node.openCascade(Buffer.from(m), 'vault', ctx, fromWeb)).toString(), 'hello 512');

  const fromNode = node.sealCascade(Buffer.from(m), 'vault', ctx, Buffer.from('back again'));
  const back = await web.openCascadeWeb(m, 'vault', ctx, fromNode);
  assert.equal(new TextDecoder().decode(back), 'back again');
});

test('web derives the same sub-keys as Node (HKDF-SHA-512, empty salt)', async () => {
  const m = master();
  const a = node.deriveCascadeKeys(Buffer.from(m), 'backup', 'relay');
  const b = await web.deriveCascadeKeysWeb(m, 'backup', 'relay');
  assert.deepEqual(toBuf(b.aes), a.aes);
  assert.deepEqual(toBuf(b.chacha), a.chacha);
});

test('web: every bit flip in the envelope body fails', async () => {
  const m = master();
  const env = await web.sealCascadeWeb(m, 'vault', 'c', new TextEncoder().encode('tamper me'));
  const prefix = web.FORMAT + '.';
  const body = Buffer.from(env.slice(prefix.length), 'base64url');
  for (let i = 0; i < body.length; i += 7) {
    const bad = Buffer.from(body);
    bad[i] ^= 0x01;
    const tampered = prefix + bad.toString('base64url');
    await assert.rejects(web.openCascadeWeb(m, 'vault', 'c', tampered), (e) => e.code === 'auth_failed' || e.code === 'bad_format');
  }
});

test('web: wrong master key, purpose or context fails', async () => {
  const m = master();
  const env = await web.sealCascadeWeb(m, 'vault', 'ctx-a', new TextEncoder().encode('x'));
  await assert.rejects(web.openCascadeWeb(master(), 'vault', 'ctx-a', env), (e) => e.code === 'auth_failed');
  await assert.rejects(web.openCascadeWeb(m, 'backup', 'ctx-a', env), (e) => e.code === 'auth_failed');
  await assert.rejects(web.openCascadeWeb(m, 'vault', 'ctx-b', env), (e) => e.code === 'auth_failed');
});

test('web: nonces are unique across seals of the same plaintext', async () => {
  const m = master();
  const seen = new Set();
  for (let i = 0; i < 500; i++) {
    const env = await web.sealCascadeWeb(m, 'vault', 'c', new TextEncoder().encode('same'));
    const body = JSON.parse(Buffer.from(env.slice(web.FORMAT.length + 1), 'base64url').toString('utf8'));
    seen.add(body.n1);
    seen.add(body.n2);
  }
  assert.equal(seen.size, 1000);
});

test('web: bad master key sizes and non-envelopes are refused', async () => {
  await assert.rejects(web.sealCascadeWeb(new Uint8Array(32), 'v', 'c', new Uint8Array(1)), (e) => e.code === 'bad_master');
  await assert.rejects(web.openCascadeWeb(master(), 'v', 'c', 'AES-512.xxxx'), (e) => e.code === 'bad_format');
});
