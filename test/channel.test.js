import test from 'node:test';
import assert from 'node:assert/strict';
import { generateIdentity } from '../shared/crypto.js';
import { linkChannelKey, sealJson, openJson, newRecoveryKey, parseRecoveryKey, sealBackup, openBackup } from '../shared/channel.js';

test('link channel key is symmetric and bound to the pair', async () => {
  const a = await generateIdentity(), b = await generateIdentity(), c = await generateIdentity();
  const ka = await linkChannelKey(a.privateJwk, a.publicJwk, b.publicJwk);
  const kb = await linkChannelKey(b.privateJwk, b.publicJwk, a.publicJwk);
  const box = await sealJson(ka, 'lbl', { n: 1 });
  assert.deepEqual(await openJson(kb, 'lbl', box), { n: 1 });
  const kc = await linkChannelKey(c.privateJwk, c.publicJwk, a.publicJwk);
  await assert.rejects(openJson(kc, 'lbl', box));
});

test('sealJson: label is authenticated, ciphertext tamper rejected, IVs fresh', async () => {
  const a = await generateIdentity(), b = await generateIdentity();
  const k = await linkChannelKey(a.privateJwk, a.publicJwk, b.publicJwk);
  const b1 = await sealJson(k, 'x', { v: 'é' }), b2 = await sealJson(k, 'x', { v: 'é' });
  assert.notEqual(b1.iv, b2.iv);
  assert.notEqual(b1.ct, b2.ct);
  await assert.rejects(openJson(k, 'y', b1), 'wrong label');
  const t = { ...b1, ct: b1.ct.slice(0, -4) + (b1.ct.endsWith('AAAA') ? 'BBBB' : 'AAAA') };
  await assert.rejects(openJson(k, 'x', t));
});

test('recovery key: format, round-trip, and look-alike normalisation', () => {
  const rk = newRecoveryKey();
  assert.match(rk, /^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/);
  const bytes = parseRecoveryKey(rk);
  assert.equal(bytes.length, 20);
  const zeros = '0000-0000-0000-0000-0000-0000-0000-0000';
  assert.deepEqual(parseRecoveryKey(zeros), new Uint8Array(20));
  assert.deepEqual(parseRecoveryKey('O'.repeat(32)), new Uint8Array(20), 'O reads as 0');
  assert.deepEqual(parseRecoveryKey('1111'.repeat(8)), parseRecoveryKey('IlIL'.repeat(8)), 'I and L read as 1');
  assert.throws(() => parseRecoveryKey('U'.repeat(32)), /32 letters/, 'U is not in the alphabet');
  assert.throws(() => parseRecoveryKey(rk + 'A'), /32 letters/);
});

test('backup: salted per file, and handle/format checks', async () => {
  const rk = newRecoveryKey();
  const f1 = await sealBackup(rk, { handle: '@a.veil', d: 1 }), f2 = await sealBackup(rk, { handle: '@a.veil', d: 1 });
  assert.notEqual(f1.salt, f2.salt);
  assert.equal(f1.handle, '@a.veil');
  assert.deepEqual(await openBackup(rk, f1), { handle: '@a.veil', d: 1 });
  await assert.rejects(openBackup(rk, { ...f1, v: 2 }), /not a FABRIC backup/);
  await assert.rejects(openBackup(rk, null), /not a FABRIC backup/);
  await assert.rejects(openBackup(rk, { ...f1, salt: f2.salt }), /Wrong recovery key/);
});
