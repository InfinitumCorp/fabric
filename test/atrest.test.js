// inf512-v1 at rest: the master key never silently encrypts (no master = yesterday's behaviour),
// envelopes authenticate (tamper fails loudly instead of looking like legacy data), file vaults
// cover Scalvs and bot state, and the relay's own copies of backups and phone history seal too.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { masterFromEnv, resetAtRestMaster, sealText, openText, fileVault } from '../server/atrest.js';
import { openStore } from '../server/store.js';
import { migratePlainPhone } from '../server/phone.js';
import { sealToDevices, isPhoneBox } from '../shared/sealbox.js';
import { generateSigningKey } from '../shared/crypto.js';
import { signDeviceList, newDeviceId } from '../shared/devices.js';
import { generateUserIdentity } from '../shared/crypto.js';
import { createScalvs } from '../server/scalvs.js';
import { createBots } from '../server/bots.js';

const ENV_KEY = 'INF512_MASTER_KEY';
const KEY_HEX = randomBytes(64).toString('hex');
const KEY_BYTES = () => new Uint8Array(Buffer.from(KEY_HEX, 'hex'));
const ENVELOPE_PREFIX = 'SU5G'; // base64 of the frozen INF5 magic

const setMaster = () => { process.env[ENV_KEY] = KEY_HEX; resetAtRestMaster(); };
const clearMaster = () => { delete process.env[ENV_KEY]; resetAtRestMaster(); };
after(clearMaster);

const tmpDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));

test('the master key comes from the environment: hex or base64, always 64 bytes', () => {
  assert.equal(masterFromEnv({}), null);
  assert.equal(masterFromEnv({ [ENV_KEY]: ` ${KEY_HEX} ` }).length, 64, 'hex, trimmed');
  assert.equal(masterFromEnv({ [ENV_KEY]: Buffer.from(randomBytes(64)).toString('base64') }).length, 64, 'base64');
});
test('a short key is refused, never truncated', () => {
  assert.throws(() => masterFromEnv({ [ENV_KEY]: randomBytes(32).toString('hex') }), /64 bytes/);
  assert.throws(() => masterFromEnv({ [ENV_KEY]: 'not-base64-@all!' }), /64 bytes|base64/i);
});

test('envelopes round-trip and bind purpose and record id', (t) => {
  setMaster();
  t.after(clearMaster);
  const sealed = sealText('unit-test', 'row-1', 'hello world');
  assert.ok(sealed.startsWith(ENVELOPE_PREFIX));
  assert.ok(!sealed.includes('hello'), 'ciphertext on disk');
  assert.equal(openText('unit-test', 'row-1', sealed), 'hello world');

  assert.throws(() => openText('unit-test', 'row-2', sealed), /authentication failed/i, 'another record id does not open it');
  assert.throws(() => openText('other-purpose', 'row-1', sealed), /authentication failed/i, 'another purpose does not either');

  const bytes = Buffer.from(sealed, 'base64');
  bytes[bytes.length - 3] ^= 0x40;
  assert.throws(() => openText('unit-test', 'row-1', bytes.toString('base64')), /authentication failed/i, 'a flipped byte fails authentication');

  assert.equal(openText('unit-test', 'row-1', 'plain legacy text'), null, 'non-envelope input reads as legacy plaintext');
  assert.equal(openText('unit-test', 'row-1', ''), null);
  assert.throws(() => sealText('unit-test', 'has|pipe', 'x'), /\|/);
});

test('without a master everything stays exactly as before', () => {
  clearMaster();
  assert.equal(sealText('unit-test', 'r', 'secret'), null);
  const dir = tmpDir('fabric-plain');
  const f = path.join(dir, 'state.json');
  const vault = fileVault(f, { purpose: 'fv' });
  vault.save({ n: 1 });
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { n: 1 }, 'plaintext JSON on disk');
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), vault.load());
  fs.rmSync(dir, { recursive: true, force: true });
});

test('fileVault: seal, load, migrate legacy plaintext, rotate keys, refuse tampering', (t) => {
  setMaster();
  t.after(clearMaster);
  const dir = tmpDir('fabric-vault');
  const f = path.join(dir, 'state.json');

  const vault = fileVault(f, { purpose: 'fv' });
  vault.save({ sessions: [1, 2, 3], note: 'ratchet state' });
  let raw = fs.readFileSync(f, 'utf8');
  assert.ok(raw.startsWith(ENVELOPE_PREFIX), 'sealed on disk');
  assert.ok(!raw.includes('ratchet'), 'nothing readable');
  assert.deepEqual(vault.load(), { sessions: [1, 2, 3], note: 'ratchet state' });

  const legacy = fileVault(path.join(dir, 'old.json'), { purpose: 'fv' });
  fs.writeFileSync(path.join(dir, 'old.json'), '{"v":1,"keys":"here"}', { mode: 0o600 });
  assert.deepEqual(legacy.load(), { v: 1, keys: 'here' }, 'plaintext from before encryption loads');
  assert.equal(legacy.reseal(), true, 'and migrates in place');
  raw = fs.readFileSync(path.join(dir, 'old.json'), 'utf8');
  assert.ok(raw.startsWith(ENVELOPE_PREFIX));
  assert.deepEqual(legacy.load(), { v: 1, keys: 'here' });

  const rotation = fileVault(path.join(dir, 'rot.json'), { purpose: 'fv' });
  rotation.save({ secret: 42 });
  process.env[ENV_KEY] = randomBytes(64).toString('hex');
  resetAtRestMaster();
  assert.equal(rotation.reseal(), false, 'neither the new master nor plaintext opens the old envelope untouched');
  assert.equal(rotation.reseal(KEY_BYTES()), true, 'the previous master rotates the file forward');
  assert.deepEqual(rotation.load(), { secret: 42 }, 'readable under the new master');
  raw = fs.readFileSync(path.join(dir, 'rot.json'), 'utf8');
  assert.ok(raw.startsWith(ENVELOPE_PREFIX));
  bytesFlip(path.join(dir, 'rot.json'));
  assert.throws(() => rotation.load(), /authentication failed/i, 'tampered file refuses to open');

  fs.rmSync(dir, { recursive: true, force: true });
});
const bytesFlip = (f) => {
  const buf = Buffer.from(fs.readFileSync(f, 'utf8'), 'base64');
  buf[buf.length - 5] ^= 0x11;
  fs.writeFileSync(f, buf.toString('base64'));
};

test('cloud backups: sealed at rest, legacy rows still restore', (t) => {
  setMaster();
  t.after(clearMaster);
  const dir = tmpDir('fabric-backup-rest');
  const store = openStore(path.join(dir, 'fabric.db'));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  store.putBackup('@ana.veil', JSON.stringify({ history: [], recovery: 'never-here' }));
  const raw = store.db.prepare("SELECT blob FROM cloud_backups WHERE handle = '@ana.veil'").get().blob;
  assert.ok(raw.startsWith(ENVELOPE_PREFIX), 'sealed in the table');
  assert.ok(!raw.includes('recovery'));
  assert.deepEqual(JSON.parse(store.getBackup('@ana.veil')), { history: [], recovery: 'never-here' });

  store.db.prepare("UPDATE cloud_backups SET blob = ? WHERE handle = '@ana.veil'").run('{"written-before":true}');
  assert.deepEqual(JSON.parse(store.getBackup('@ana.veil')), { 'written-before': true }, 'legacy plaintext restores');

  store.db.prepare("UPDATE cloud_backups SET blob = ? WHERE handle = '@ana.veil'").run(Buffer.from(Buffer.from(raw, 'base64').map((b, i) => (i === 30 ? b ^ 0x22 : b))).toString('base64'));
  assert.throws(() => store.getBackup('@ana.veil'), /failed authentication/, 'tampered rows are never mistaken for legacy data');
});

test('phone history: sealed at rest, voicemail audio too, legacy rows keep working', async (t) => {
  setMaster();
  t.after(clearMaster);
  const dir = tmpDir('fabric-phone-rest');
  const store = openStore(path.join(dir, 'fabric.db'));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const seq = store.beginPhoneEvent('@ana.veil', { at: 500, via: '+15550001000' });
  store.finishPhoneEvent('@ana.veil', seq, { kind: 'sms', dir: 'in', peer: '+15557654321', text: 'lunch tomorrow?' });
  const ev = store.phoneEvent('@ana.veil', seq);
  assert.equal(ev.via, '+15550001000');
  assert.equal(ev.box.text, 'lunch tomorrow?');
  const rawEv = store.db.prepare('SELECT event FROM phone_log WHERE seq = ?').get(seq).event;
  assert.ok(rawEv.startsWith(ENVELOPE_PREFIX), 'event sealed in the table');
  assert.ok(!rawEv.includes('lunch'));

  store.putPhoneAudio('@ana.veil', seq, { mime: 'audio/mpeg', audio: 'AQIDBAUG' });
  assert.deepEqual(store.phoneAudio('@ana.veil', seq), { mime: 'audio/mpeg', audio: 'AQIDBAUG' });
  const rawAu = store.db.prepare('SELECT box FROM phone_audio WHERE seq = ?').get(seq).box;
  assert.ok(rawAu.startsWith(ENVELOPE_PREFIX), 'audio sealed in the table');
  assert.ok(!rawAu.includes('AQID'));

  // a row written before encryption was switched on still shows up in the log
  store.db.prepare('INSERT INTO phone_log (handle, at, event, call_sid) VALUES (?, ?, ?, ?)')
    .run('@ana.veil', 400, JSON.stringify({ kind: 'call', dir: 'out', missed: true }), null);
  const log = store.phoneLog('@ana.veil');
  assert.equal(log.length, 2);
  assert.equal(log[0].box.text, 'lunch tomorrow?', 'oldest first');
  assert.equal(log[1].at, 400, 'legacy row is the newest');
});

test('startup migration leaves sealed-at-rest rows alone (it never destroys what it cannot parse)', async (t) => {
  setMaster();
  t.after(clearMaster);
  const dir = tmpDir('fabric-migrate-rest');
  const store = openStore(path.join(dir, 'fabric.db'));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const acct = await generateSigningKey();
  const dev = { id: newDeviceId(), keys: await generateUserIdentity() };
  const list = await signDeviceList(acct.privateJwk, {
    handle: '@ana.veil', version: 1, account: acct.publicJwk,
    devices: [{ id: dev.id, name: 'test', dh: dev.keys.dh.publicJwk, sig: dev.keys.sig.publicJwk, addedAt: 1 }],
  });
  store.putList('@ana.veil', list);

  const seq = store.beginPhoneEvent('@ana.veil', { at: 700 });
  const devices = [{ id: dev.id, dh: dev.keys.dh.publicJwk }];
  const box = await sealToDevices({ payload: { kind: 'sms', dir: 'in', peer: '+15550002000', text: 'kept' }, handle: '@ana.veil', seq, devices });
  store.finishPhoneEvent('@ana.veil', seq, box);
  assert.equal(isPhoneBox(box), true);

  assert.equal(await migratePlainPhone(store), 0, 'nothing to do for already-sealed rows');
  const ev = store.phoneEvent('@ana.veil', seq);
  assert.deepEqual(ev.box, box, 'and the row survives the restart intact');
});

test("scalvs.json becomes an envelope when a master is configured", async (t) => {
  setMaster();
  t.after(clearMaster);
  const dir = tmpDir('fabric-scalvs-rest');
  const stateFile = path.join(dir, 'scalvs.json');
  const scalvs = await createScalvs({ stateFile });
  t.after(() => { try { scalvs.stop(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });

  const raw = fs.readFileSync(stateFile, 'utf8');
  assert.ok(raw.startsWith(ENVELOPE_PREFIX), 'identity and ratchet state are sealed on disk');
  assert.ok(!raw.includes('scalvs.veil'));
  assert.deepEqual(fileVault(stateFile, { purpose: 'scalvs-state' }).load().handle, '@scalvs.veil', 'and loads back identically');
});

test('bot state files become envelopes, and a restarted hub reads its registry back', async (t) => {
  setMaster();
  t.after(clearMaster);
  const dir = tmpDir('fabric-bots-rest');
  const hub = await createBots({ stateDir: dir, isTaken: () => false });
  t.after(() => { try { hub.stop(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });

  await hub.create('@owner.veil', '@restbot.veil', 'Rest Bot');
  const idxRaw = fs.readFileSync(path.join(dir, 'index.json'), 'utf8');
  assert.ok(idxRaw.startsWith(ENVELOPE_PREFIX), 'registry sealed on disk');
  assert.ok(!idxRaw.includes('@owner.veil'));
  const devRaw = fs.readFileSync(path.join(dir, 'restbot.veil.json'), 'utf8');
  assert.ok(devRaw.startsWith(ENVELOPE_PREFIX), 'device state sealed on disk');

  const reopened = await createBots({ stateDir: dir, isTaken: () => false });
  t.after(() => { try { reopened.stop(); } catch {} });
  const again = await reopened.create('@second.veil', '@secondbot.veil', 'Second');
  assert.ok(again.token, 'the reopened hub knows its registry, including retired and taken names');
  await assert.rejects(() => reopened.create('@third.veil', '@restbot.veil', 'Taken'), /taken/i, '@restbot.veil is still held');
});
