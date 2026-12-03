// In-app account deletion (App Store 5.1.1(v), Google Play account-deletion policy).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../server/store.js';
import { createSpaces } from '../server/spaces.js';
import { createEraser } from '../server/erase.js';
import { createRelay } from '../server/relay.js';
import { signIn } from './phone-helpers.js';
import { TIERS } from '../shared/tiers.js';

const count = (store, sql, ...a) => Number(store.db.prepare(sql).get(...a).n);

test('eraser: removes what the account keeps, owned spaces go, other memberships are left', () => {
  const store = openStore(null);
  const spaces = createSpaces({ store, secret: 's', entitlements: () => TIERS.free, push: () => {} });
  const eraser = createEraser({ store, spaces, now: () => 5_000 });
  const ops = spaces.ops;
  store.db.exec(`INSERT INTO accounts (handle, list, version) VALUES ('@ana.veil', '{}', 1), ('@bo.veil', '{}', 1);
    INSERT INTO spks (addr, spk) VALUES ('@ana.veil#d1', '{}'), ('@ana.veil#d2', '{}'), ('@ana.velvet#d1', '{}');
    INSERT INTO consent (handle, consent) VALUES ('@ana.veil', '{}'), ('@bo.veil', '{}');
    INSERT INTO cloud_backups (handle, blob, updated_at) VALUES ('@ana.veil', 'x', 1);`);
  const { space: mine } = ops.create('@ana.veil', { kind: 'channel', visibility: 'public', name: 'Mine', handle: 'anasown' });
  const { space: theirs } = ops.create('@bo.veil', { kind: 'group', visibility: 'private', name: 'Bo group' });
  const { invite } = ops.invite_create('@bo.veil', { sid: theirs.id });
  ops.join('@ana.veil', { invite: invite.code });
  void mine;
  assert.equal(eraser.blocker('@ana.veil'), null);
  const out = eraser.erase('@ana.veil');
  assert.equal(out.spaces, 1);
  assert.equal(count(store, "SELECT COUNT(*) AS n FROM accounts WHERE handle = '@ana.veil'"), 0);
  assert.equal(count(store, "SELECT COUNT(*) AS n FROM spks WHERE addr LIKE '@ana.veil#%'"), 0);
  assert.equal(count(store, "SELECT COUNT(*) AS n FROM spks WHERE addr = '@ana.velvet#d1'"), 1, 'another address is untouched');
  assert.equal(count(store, "SELECT COUNT(*) AS n FROM consent"), 1);
  assert.equal(count(store, "SELECT COUNT(*) AS n FROM cloud_backups"), 0);
  assert.equal(count(store, "SELECT COUNT(*) AS n FROM spaces WHERE owner = '@ana.veil'"), 0);
  assert.equal(count(store, "SELECT COUNT(*) AS n FROM space_members WHERE handle = '@ana.veil'"), 0);
  assert.equal(count(store, "SELECT COUNT(*) AS n FROM spaces WHERE id = ?", theirs.id), 1, "Bo's group stays");
  store.close();
});

test('eraser: a running paid plan blocks deletion until it is cancelled', () => {
  const store = openStore(null);
  const spaces = createSpaces({ store, secret: 's', entitlements: () => TIERS.free, push: () => {} });
  const eraser = createEraser({ store, spaces, now: () => 5_000 });
  store.db.exec(`CREATE TABLE IF NOT EXISTS plus_subs (handle TEXT PRIMARY KEY, tier TEXT NOT NULL, source TEXT NOT NULL, ref TEXT, sub_id TEXT,
    started_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, badge INTEGER NOT NULL DEFAULT 1);
    INSERT INTO plus_subs (handle, tier, source, sub_id, started_at, expires_at) VALUES ('@ana.veil', 'plus', 'stripe', 'sub_1', 1, 9000);`);
  assert.match(eraser.blocker('@ana.veil'), /Cancel your plan/);
  assert.equal(eraser.blocker('@bo.veil'), null);
  const late = createEraser({ store, spaces, now: () => 10_000 });
  assert.equal(late.blocker('@ana.veil'), null, 'an ended plan does not block');
  store.close();
});

test('relay: delete_account needs the confirmation, wipes the account and closes the devices', async (t) => {
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {} });
  t.after(() => relay.close());
  const ana = await signIn(relay.port, '@ana.veil');
  t.after(() => ana.ws.close());
  await assert.rejects(ana.ask({ type: 'delete_account' }, 'account_deleted'), /DELETE/);
  await assert.rejects(ana.ask({ type: 'delete_account', confirm: 'delete' }, 'account_deleted'), /DELETE/);
  const done = await ana.ask({ type: 'delete_account', confirm: 'DELETE' }, 'account_deleted');
  assert.equal(done.type, 'account_deleted');
  await new Promise((r) => setTimeout(r, 100));
  // the address is free again: a new account can take it
  const again = await signIn(relay.port, '@ana.veil');
  t.after(() => again.ws.close());
  assert.ok(again.deviceId);
});

test('cid: the sign-in screen names only the social providers the issuer has on (Google, Apple)', async () => {
  const { createCid } = await import('../server/cid.js');
  let calls = 0;
  let body = [{ id: 'google', label: 'Google' }, { id: 'github', label: 'GitHub' }, { id: 'apple', label: 'Apple' }];
  let t = 0;
  const fetchImpl = async (url) => {
    calls++;
    assert.equal(new URL(url).pathname, '/api/auth/providers');
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const cid = createCid({ issuer: 'https://id.example.test/realms/cumulus', clientId: 'fabric', redirectUri: 'https://fabric.example.test/cid-callback.html', secret: 's', mirrors: [], fetchImpl, now: () => t });
  assert.deepEqual(await cid.providers(), ['google', 'apple']);
  assert.deepEqual(await cid.providers(), ['google', 'apple']);
  assert.equal(calls, 1, 'kept for ten minutes');
  t += 11 * 60_000;
  body = [{ id: 'microsoft' }];
  assert.deepEqual(await cid.providers(), []);
  t += 11 * 60_000;
  const down = createCid({ issuer: 'https://id.example.test/realms/cumulus', clientId: 'fabric', redirectUri: 'https://fabric.example.test/cid-callback.html', secret: 's', mirrors: [], fetchImpl: async () => { throw new Error('offline'); } });
  assert.deepEqual(await down.providers(), [], 'an unreachable issuer offers nothing and does not throw');
});
