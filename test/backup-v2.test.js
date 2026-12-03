import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { seal, open, backupFromEnv } from '../server/backup.js';

const BASE_ENV = {
  FABRIC_SUPABASE_STORE: 'https://x.supabase.co/functions/v1/fabric-store',
  FABRIC_SUPABASE_KEY: 'k'.repeat(40),
};

test('backup v2: FBK2 round trip under a 64-byte key (fabric-enc-v2 cascade)', () => {
  const key = randomBytes(64);
  const plain = Buffer.from('relay snapshot bytes');
  const sealed = seal(key, plain, 'relay');
  assert.equal(sealed.subarray(0, 4).toString(), 'FBK2');
  assert.ok(!sealed.includes(plain));
  assert.deepEqual(open(key, sealed, 'relay'), plain);
});

test('backup v2: a bit flip anywhere in the sealed snapshot fails', () => {
  const key = randomBytes(64);
  const sealed = seal(key, Buffer.from('tamper me'), 'relay');
  for (const i of [5, 20, 40, sealed.length - 1]) {
    const bad = Buffer.from(sealed);
    bad[i] ^= 0x01;
    assert.throws(() => open(key, bad, 'relay'), /authentication failed|not a fabric-enc-v2/);
  }
});

test('backup v2: wrong key, wrong snapshot name and a 32-byte key fail', () => {
  const key = randomBytes(64);
  const sealed = seal(key, Buffer.from('x'), 'relay');
  assert.throws(() => open(randomBytes(64), sealed, 'relay'));
  assert.throws(() => open(key, sealed, 'other'));
  assert.throws(() => open(randomBytes(32), sealed, 'relay'), /64-byte/);
});

test('backup v2: nonces are unique across many seals', () => {
  const key = randomBytes(64);
  const seen = new Set();
  for (let i = 0; i < 2000; i++) {
    const s = seal(key, Buffer.from('same'), 'relay');
    seen.add(s.subarray(4, 16).toString('hex'));
  }
  assert.equal(seen.size, 2000);
});

test('backup v2 migration: a legacy FBK1 snapshot restores under the 64-byte key config and re-seals as FBK2', () => {
  const legacy = randomBytes(32);
  const master = randomBytes(64);
  const old = seal(legacy, Buffer.from('old db'), 'relay');
  assert.equal(old.subarray(0, 4).toString(), 'FBK1');
  // a host upgraded to a 64-byte key reads the legacy snapshot with FABRIC_BACKUP_LEGACY_KEY
  assert.deepEqual(open(master, old, 'relay', legacy), Buffer.from('old db'));
  assert.throws(() => open(master, old, 'relay'), /FABRIC_BACKUP_LEGACY_KEY/);
  // and the next upload is FBK2
  assert.equal(seal(master, Buffer.from('old db'), 'relay').subarray(0, 4).toString(), 'FBK2');
});

test('backup v2 env: 64-byte key accepted; legacy 32-byte key still accepted; legacy key must be 32 bytes', () => {
  const v2 = backupFromEnv({ ...BASE_ENV, FABRIC_BACKUP_KEY: randomBytes(64).toString('base64url') });
  assert.equal(v2.key.length, 64);
  assert.equal(v2.legacyKey, null);
  const legacy = backupFromEnv({ ...BASE_ENV, FABRIC_BACKUP_KEY: randomBytes(32).toString('base64url') });
  assert.equal(legacy.key.length, 32);
  const migrating = backupFromEnv({
    ...BASE_ENV,
    FABRIC_BACKUP_KEY: randomBytes(64).toString('base64url'),
    FABRIC_BACKUP_LEGACY_KEY: randomBytes(32).toString('base64url'),
  });
  assert.equal(migrating.legacyKey.length, 32);
  assert.throws(() => backupFromEnv({ ...BASE_ENV, FABRIC_BACKUP_KEY: randomBytes(64).toString('base64url'), FABRIC_BACKUP_LEGACY_KEY: randomBytes(16).toString('base64url') }), /32 bytes/);
  assert.throws(() => backupFromEnv({ ...BASE_ENV, FABRIC_BACKUP_KEY: randomBytes(48).toString('base64url') }), /64 bytes/);
});
