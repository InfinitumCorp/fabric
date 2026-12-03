import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { openStore } from '../server/store.js';
import { backupFromEnv, createBackup, seal, open } from '../server/backup.js';

// stands in for the fabric-store edge function
function fakeStore(gatewayKey) {
  const objects = new Map();
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    calls.push(init.method || 'GET');
    if (init.headers?.['x-fabric-key'] !== gatewayKey) return new Response('{}', { status: 401 });
    const name = u.searchParams.get('name');
    if ((init.method || 'GET') === 'GET') return objects.has(name) ? new Response(objects.get(name)) : new Response('{}', { status: 404 });
    objects.set(name, Buffer.from(init.body));
    return new Response('{"ok":true}');
  };
  return { objects, calls, fetchImpl };
}

test('backup: seal/open round trip, wrong name or key fails', () => {
  const key = randomBytes(32);
  const s = seal(key, Buffer.from('hello'), 'relay');
  assert.equal(open(key, s, 'relay').toString(), 'hello');
  assert.throws(() => open(key, s, 'other'));
  assert.throws(() => open(randomBytes(32), s, 'relay'));
  assert.ok(!s.includes(Buffer.from('hello')));
});

test('backup: env validation', () => {
  assert.equal(backupFromEnv({}), null);
  assert.throws(() => backupFromEnv({ FABRIC_SUPABASE_STORE: 'http://x.supabase.co/functions/v1/fabric-store' }), /https/);
  const ok = backupFromEnv({ FABRIC_SUPABASE_STORE: 'https://x.supabase.co/functions/v1/fabric-store', FABRIC_SUPABASE_KEY: 'k'.repeat(40), FABRIC_BACKUP_KEY: randomBytes(32).toString('base64url') });
  assert.equal(ok.name, 'relay');
  assert.throws(() => backupFromEnv({ FABRIC_SUPABASE_STORE: 'https://x/', FABRIC_SUPABASE_KEY: 'k'.repeat(40), FABRIC_BACKUP_KEY: 'short' }), /32 bytes/);
});

test('backup: push only when changed, restore on a fresh host', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-backup-'));
  const gatewayKey = 'g'.repeat(40);
  const key = randomBytes(32);
  const remote = fakeStore(gatewayKey);
  const cfg = { url: 'https://x.supabase.co/functions/v1/fabric-store', gatewayKey, key, name: 'relay', fetchImpl: remote.fetchImpl, log: () => {} };

  const a = createBackup(cfg);
  const fileA = path.join(dir, 'a.db');
  assert.equal(await a.restoreIfMissing(fileA), false); // nothing stored yet
  const storeA = openStore(fileA);
  storeA.db.exec('CREATE TABLE IF NOT EXISTS probe (v TEXT)');
  storeA.db.prepare('INSERT INTO probe (v) VALUES (?)').run('kept');
  assert.equal(await a.push(storeA), true);
  assert.equal(await a.push(storeA), false); // unchanged: no upload
  storeA.db.prepare('INSERT INTO probe (v) VALUES (?)').run('kept too');
  assert.equal(await a.push(storeA), true);
  storeA.close();
  assert.ok(!remote.objects.get('relay').includes(Buffer.from('kept too'))); // only ciphertext leaves

  const fileB = path.join(dir, 'b.db');
  const b = createBackup(cfg);
  assert.equal(await b.restoreIfMissing(fileB), true);
  assert.equal(await b.restoreIfMissing(fileB), false); // never overwrites a local file
  const storeB = openStore(fileB);
  assert.deepEqual(storeB.db.prepare('SELECT v FROM probe').all().map((r) => r.v), ['kept', 'kept too']);
  storeB.close();

  const bad = createBackup({ ...cfg, gatewayKey: 'x'.repeat(40) });
  await assert.rejects(bad.restoreIfMissing(path.join(dir, 'c.db')), /401/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('backup: 64-byte key writes the cascade (FBK2), tamper and wrong key fail', () => {
  const key = randomBytes(64);
  const s = seal(key, Buffer.from('cascade snapshot'), 'relay');
  assert.equal(s.subarray(0, 4).toString(), 'FBK2');
  assert.equal(open(key, s, 'relay').toString(), 'cascade snapshot');
  assert.ok(!s.includes(Buffer.from('cascade snapshot')));
  assert.throws(() => open(randomBytes(64), s, 'relay'));
  assert.throws(() => open(key, s, 'other'));
  for (let i = 4; i < s.length; i += 37) {
    const t = Buffer.from(s);
    t[i] ^= 0x01;
    assert.throws(() => open(key, t, 'relay'), `byte ${i} accepted after a flip`);
  }
  // nonce uniqueness: two seals of the same plaintext differ
  assert.notDeepEqual(seal(key, Buffer.from('x'), 'relay'), seal(key, Buffer.from('x'), 'relay'));
});

test('backup: FBK1 snapshots restore with the legacy key; FBK2 needs the 64-byte key', () => {
  const legacy = randomBytes(32);
  const old = seal(legacy, Buffer.from('old snapshot'), 'relay');
  assert.equal(old.subarray(0, 4).toString(), 'FBK1');
  assert.throws(() => open(randomBytes(64), old, 'relay'), /legacy/);
  assert.equal(open(randomBytes(64), old, 'relay', legacy).toString(), 'old snapshot');
  const newKey = randomBytes(64);
  assert.equal(open(newKey, seal(newKey, Buffer.from('a'), 'relay'), 'relay', randomBytes(32)).toString(), 'a');
});

test('backup: env accepts a 64-byte key and an optional legacy key, rejects bad sizes', () => {
  const base = { FABRIC_SUPABASE_STORE: 'https://x.supabase.co/functions/v1/fabric-store', FABRIC_SUPABASE_KEY: 'k'.repeat(40) };
  const cfg = backupFromEnv({ ...base, FABRIC_BACKUP_KEY: randomBytes(64).toString('base64url'), FABRIC_BACKUP_LEGACY_KEY: randomBytes(32).toString('base64url') });
  assert.equal(cfg.key.length, 64);
  assert.equal(cfg.legacyKey.length, 32);
  assert.throws(() => backupFromEnv({ ...base, FABRIC_BACKUP_KEY: randomBytes(48).toString('base64url') }), /64 bytes/);
  assert.throws(() => backupFromEnv({ ...base, FABRIC_BACKUP_KEY: randomBytes(64).toString('base64url'), FABRIC_BACKUP_LEGACY_KEY: 'abc' }), /32 bytes/);
});

test('backup: a legacy snapshot is restored, then the next upload is FBK2', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-backup-mig-'));
  const gatewayKey = 'g'.repeat(40);
  const legacy = randomBytes(32);
  const newKey = randomBytes(64);
  const remote = fakeStore(gatewayKey);
  // a snapshot written before the migration (FBK1, legacy key)
  const seed = path.join(dir, 'seed.db');
  const st0 = openStore(seed);
  st0.db.exec('CREATE TABLE IF NOT EXISTS probe (v TEXT)');
  st0.db.prepare('INSERT INTO probe (v) VALUES (?)').run('before');
  st0.close();
  remote.objects.set('relay', seal(legacy, fs.readFileSync(seed), 'relay'));
  const cfg = { url: 'https://x.supabase.co/functions/v1/fabric-store', gatewayKey, key: newKey, legacyKey: legacy, name: 'relay', fetchImpl: remote.fetchImpl, log: () => {} };
  const b = createBackup(cfg);
  const file = path.join(dir, 'migrated.db');
  assert.equal(await b.restoreIfMissing(file), true);
  const st = openStore(file);
  st.db.prepare('INSERT INTO probe (v) VALUES (?)').run('after');
  assert.equal(await b.push(st, { force: true }), true);
  st.close();
  assert.equal(remote.objects.get('relay').subarray(0, 4).toString(), 'FBK2');
  fs.rmSync(dir, { recursive: true, force: true });
});
