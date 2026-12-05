import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, createCipheriv, createHash } from 'node:crypto';
import * as I from '../shared/inf512.js';
import { sealSync, openSync, writeStateJson, readStateJson } from '../server/inf512-sync.js';
import { sealFile, openFile, xts } from '../server/inf512-xts.js';
import { seal as bSeal, open as bOpen } from '../server/backup.js';

const master = () => I.newMasterKey();
const info = I.infoFor('fabric', 'test', 'a');
const flip = (b, i) => { const c = Uint8Array.from(b); c[i] ^= 1; return c; };

test('GCM records: round trip, tamper, wrong key, wrong info, fresh nonce+salt', async () => {
  const m = master(), pt = new TextEncoder().encode('hello fabric');
  const s = await I.seal(m, info, pt);
  assert.ok(I.isEnvelope(s));
  assert.deepEqual(await I.open(m, info, s), pt);
  for (const i of [0, 5, 7, 40, s.length - 1]) await assert.rejects(I.open(m, info, flip(s, i)));
  await assert.rejects(I.open(master(), info, s));
  await assert.rejects(I.open(m, I.infoFor('fabric', 'other'), s));
  const s2 = await I.seal(m, info, pt);
  assert.notDeepEqual(s.subarray(7, 51), s2.subarray(7, 51)); // salt + nonce differ
});

test('master key must be exactly 64 bytes', async () => {
  await assert.rejects(I.seal(randomBytes(32), info, new Uint8Array(1)));
  await assert.rejects(I.masterFromB64('AAAA'));
  assert.equal((await I.masterFromB64(randomBytes(32).toString('base64url'))).length, 64);
});

test('sync twin is byte-compatible with the WebCrypto module', async () => {
  const m = master();
  const a = sealSync(m, info, Buffer.from('x'.repeat(100)));
  assert.equal(Buffer.from(await I.open(m, info, a)).toString(), 'x'.repeat(100));
  const b = await I.seal(m, info, new TextEncoder().encode('from web'));
  assert.equal(openSync(m, info, Buffer.from(b)).toString(), 'from web');
});

test('XTS: IEEE 1619 vector (AES-256-XTS, vector 10 prefix) and our unit tweak', () => {
  // IEEE 1619-2007 vector 10: key1 = 27182818..., key2 = 31415926..., sector 0xff, 512 bytes 00..ff,00..ff
  const key = Buffer.from('2718281828459045235360287471352662497757247093699959574966967627' + '3141592653589793238462643383279502884197169399375105820974944592', 'hex');
  const iv = Buffer.alloc(16); iv.writeUInt8(0xff, 0);
  const pt = Buffer.from(Array.from({ length: 512 }, (_, i) => i & 0xff));
  const c = createCipheriv('aes-256-xts', key, iv);
  const ct = Buffer.concat([c.update(pt), c.final()]);
  assert.equal(ct.subarray(0, 16).toString('hex'), '1c3b3a102f770386e4836c99e370cf9b');
  // our xts() at unit 0 must equal raw XTS with an all-zero tweak
  const z = createCipheriv('aes-256-xts', key, Buffer.alloc(16));
  assert.deepEqual(xts(key, pt.subarray(0, 64)), Buffer.concat([z.update(pt.subarray(0, 64)), z.final()]));
});

test('XTS files: round trip across units, tamper fails before decrypt, wrong key, equal halves rejected', () => {
  const m = master();
  for (const n of [0, 1, 15, 16, 4095, 4096, 4097, 20000]) {
    const pt = randomBytes(n);
    assert.deepEqual(openFile(m, info, sealFile(m, info, pt)), pt, `len ${n}`);
  }
  const s = sealFile(m, info, randomBytes(9000));
  for (const i of [3, 5, 8, 50, 100, 5000, s.length - 1]) assert.throws(() => openFile(m, info, Buffer.from(flip(s, i))), /authentication|not an INF5|unsupported/);
  assert.throws(() => openFile(master(), info, s), /authentication/);
  assert.throws(() => openFile(m, I.infoFor('fabric', 'other'), s), /authentication/);
  const half = randomBytes(32);
  assert.throws(() => xts(Buffer.concat([half, half]), Buffer.alloc(32)), /halves must differ/);
  assert.notDeepEqual(sealFile(m, info, Buffer.alloc(64)), sealFile(m, info, Buffer.alloc(64))); // fresh salt
});

test('XTS: identical plaintext units encrypt differently (tweak per unit)', () => {
  const m = master();
  const s = sealFile(m, info, Buffer.alloc(8192, 7));
  const ct = s.subarray(7 + 32 + 8, s.length - 64);
  assert.notDeepEqual(ct.subarray(0, 4096), ct.subarray(4096, 8192));
});

test('state files: plaintext migrates on next write, sealed file needs the key', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inf5-'));
  const f = path.join(dir, 's.json'), m = master();
  fs.writeFileSync(f, JSON.stringify({ a: 1 }));
  assert.deepEqual(readStateJson(f, m, info), { a: 1 }); // old plaintext still reads
  writeStateJson(f, { a: 2 }, m, info);
  assert.ok(I.isEnvelope(fs.readFileSync(f)));
  assert.ok(!fs.readFileSync(f).includes('"a"'));
  assert.deepEqual(readStateJson(f, m, info), { a: 2 });
  assert.throws(() => readStateJson(f, null, info), /FABRIC_MASTER_KEY/);
  assert.throws(() => readStateJson(f, master(), info), /authentication/);
  writeStateJson(f, { a: 3 }, null, info); // no key: behaves as before
  assert.deepEqual(readStateJson(f, null, info), { a: 3 });
  fs.rmSync(dir, { recursive: true });
});

test('backup snapshots: INF5 with 64- or 32-byte keys; legacy FBK1 still opens with its 32-byte key', async () => {
  const { createCipheriv: cc, randomBytes: rb } = await import('node:crypto');
  for (const n of [32, 64]) {
    const k = rb(n), s = bSeal(k, Buffer.from('db bytes'), 'relay');
    assert.ok(I.isEnvelope(s));
    assert.equal(bOpen(k, s, 'relay').toString(), 'db bytes');
    assert.throws(() => bOpen(k, s, 'other'));
  }
  const k = rb(32), iv = rb(12), c = cc('aes-256-gcm', k, iv);
  c.setAAD(Buffer.from('relay'));
  const body = Buffer.concat([c.update(Buffer.from('old')), c.final()]);
  const legacy = Buffer.concat([Buffer.from('FBK1'), iv, c.getAuthTag(), body]);
  assert.equal(bOpen(k, legacy, 'relay').toString(), 'old');
  assert.throws(() => bOpen(rb(64), legacy, 'relay'), /predates inf512/);
});

test('SHA-512 / HMAC-SHA-512 / HKDF known answers and constant-time compare', async () => {
  const d = await I.sha512(new TextEncoder().encode('abc'));
  assert.equal(Buffer.from(d).toString('hex'), createHash('sha512').update('abc').digest('hex'));
  assert.ok(Buffer.from(d).toString('hex').startsWith('ddaf35a193617aba')); // FIPS 180-4 "abc"
  // RFC 4231 test case 2: key "Jefe"
  const h = await I.hmac512(new TextEncoder().encode('Jefe'), new TextEncoder().encode('what do ya want for nothing?'));
  assert.ok(Buffer.from(h).toString('hex').startsWith('164b7a7bfcf819e2e395fbe73b56e0a3'));
  assert.ok(I.ctEqual(h, Uint8Array.from(h)) && !I.ctEqual(h, flip(h, 0)));
  const a = await I.hkdf512(master(), new Uint8Array(32), 'x', 32), b = await I.hkdf512(master(), new Uint8Array(32), 'x', 32);
  assert.notDeepEqual(a, b);
});

test('Scalvs state on disk is sealed under the master key and reloads', async () => {
  const { createScalvs } = await import('../server/scalvs.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inf5s-'));
  const f = path.join(dir, 'scalvs.json'), m = master();
  const a = await createScalvs({ master: m, stateFile: f, log: () => {} });
  const raw = fs.readFileSync(f);
  assert.ok(I.isEnvelope(raw));
  assert.ok(!raw.includes('privateJwk') && !raw.includes('"handle"'));
  const b = await createScalvs({ master: m, stateFile: f, log: () => {} });
  assert.equal(b.handle ?? true, a.handle ?? true);
  await assert.rejects(createScalvs({ master: master(), stateFile: f, log: () => {} }), /authentication/);
  fs.rmSync(dir, { recursive: true, force: true });
});
