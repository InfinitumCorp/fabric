// server/social.js: reports carry a category and a short note only; last seen is stored only for
// people who chose "everyone", and choosing anything else removes what was stored.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../server/store.js';
import { createSocial } from '../server/social.js';

function setup() {
  const store = openStore(null);
  let t = 1_000;
  const social = createSocial({ store, now: () => t });
  return { store, social, tick: (ms) => { t += ms; } };
}

test('reports: valid ones are stored with a clipped note, bad ones refused', () => {
  const { store, social } = setup();
  const { id } = social.report('@me_1.veil', { handle: '@spammer.veil', category: 'spam', note: 'x'.repeat(900) });
  assert.match(id, /^[A-Za-z0-9_-]{16}$/);
  const row = store.db.prepare('SELECT reporter, target, category, note FROM reports WHERE id = ?').get(id);
  assert.equal(row.reporter, '@me_1.veil');
  assert.equal(row.target, '@spammer.veil');
  assert.equal(row.category, 'spam');
  assert.ok(row.note.length <= 500, 'note clipped');
  for (const bad of [{ handle: '@xx.veil', category: 'hate' }, { handle: 'not a handle', category: 'spam' }, {}]) {
    assert.throws(() => social.report('@me_1.veil', bad), (e) => e.status === 400);
  }
  assert.throws(() => social.report('@me_1.veil', { handle: '@me_1.veil', category: 'abuse' }), /yourself/);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM reports').get().n, 1);
});

test('presence: stored only for "everyone", removed when the choice narrows', () => {
  const { store, social, tick } = setup();
  assert.deepEqual(social.getPresence('@ana.veil'), { handle: '@ana.veil', visible: false });
  assert.deepEqual(social.setPresence('@ana.veil', { visibility: 'everyone', state: 'online' }), { visibility: 'everyone', public: true });
  assert.deepEqual(social.getPresence('@ana.veil'), { handle: '@ana.veil', visible: true, at: 1_000, state: 'online' });
  tick(5_000);
  social.setPresence('@ana.veil', { visibility: 'everyone', state: 'offline' });
  assert.deepEqual(social.getPresence('@ana.veil'), { handle: '@ana.veil', visible: true, at: 6_000, state: 'offline' });
  // anything not "offline" counts as online
  social.setPresence('@ana.veil', { visibility: 'everyone', state: 'weird' });
  assert.equal(social.getPresence('@ana.veil').state, 'online');
  for (const v of ['contacts', 'nobody', 'garbage', undefined]) {
    social.setPresence('@ana.veil', { visibility: 'everyone' });
    const r = social.setPresence('@ana.veil', { visibility: v });
    assert.equal(r.public, false, String(v));
    assert.equal(social.getPresence('@ana.veil').visible, false, String(v));
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM presence WHERE handle = ?').get('@ana.veil').n, 0, String(v));
  }
  // an unknown choice falls back to contacts, the private default
  assert.equal(social.setPresence('@bo.veil', { visibility: 'garbage' }).visibility, 'contacts');
});

test('reports: one row per reporter, target and category a day, and at most 50 a day', () => {
  const { store, social, tick } = setup();
  const a = social.report('@me_1.veil', { handle: '@spammer.veil', category: 'spam' });
  const b = social.report('@me_1.veil', { handle: '@spammer.veil', category: 'spam' });
  assert.equal(b.id, a.id, 'same report again is the same row');
  for (let i = 0; i < 49; i++) social.report('@me_1.veil', { handle: `@target_${i}.veil`, category: 'abuse' });
  assert.throws(() => social.report('@me_1.veil', { handle: '@one_more.veil', category: 'abuse' }), (e) => e.status === 429);
  assert.ok(social.report('@me_2.veil', { handle: '@one_more.veil', category: 'abuse' }).id, 'others are not affected');
  tick(24 * 3600_000 + 1);
  assert.ok(social.report('@me_1.veil', { handle: '@one_more.veil', category: 'abuse' }).id, 'the next day works again');
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM reports WHERE reporter = '@me_1.veil'").get().n, 51);
});

test('reports: the daily cap counts the last 24 hours up to now, not reports stamped ahead of a clock set back', () => {
  const { social, tick } = setup();
  tick(30 * 86_400_000); // the clock runs 30 days ahead...
  for (let i = 0; i < 50; i++) social.report('@me_1.veil', { handle: `@target_${i}.veil`, category: 'spam' });
  assert.throws(() => social.report('@me_1.veil', { handle: '@one_more.veil', category: 'spam' }), (e) => e.status === 429);
  tick(-29 * 86_400_000); // ...and is set back
  assert.match(social.report('@me_1.veil', { handle: '@one_more.veil', category: 'spam' }).id, /^[A-Za-z0-9_-]{16}$/);
});

test('report review: open queue newest first, resolve once, filters and limits', () => {
  const { social, tick } = setup();
  const a = social.report('@me_1.veil', { handle: '@spammer.veil', category: 'spam', note: 'ads' });
  tick(10);
  const b = social.report('@me_2.veil', { handle: '@spammer.veil', category: 'abuse' });
  tick(10);
  const c = social.report('@me_1.veil', { handle: '@other.veil', category: 'other' });
  let l = social.listReports();
  assert.equal(l.open, 3);
  assert.deepEqual(l.reports.map((r) => r.id), [c.id, b.id, a.id]);
  assert.deepEqual(l.reports[2], { id: a.id, at: 1_000, reporter: '@me_1.veil', target: '@spammer.veil', category: 'spam', note: 'ads', resolvedAt: null, resolution: null });
  assert.deepEqual(social.listReports({ target: '@spammer.veil' }).reports.map((r) => r.id), [b.id, a.id]);
  assert.deepEqual(social.listReports({ limit: 1 }).reports.map((r) => r.id), [c.id]);
  assert.deepEqual(social.listReports({ before: 1_020 }).reports.map((r) => r.id), [b.id, a.id]);
  assert.equal(social.listReports({ limit: 'junk' }).reports.length, 3);

  tick(5);
  assert.deepEqual(social.resolveReport(a.id, 'dismissed'), { id: a.id, resolvedAt: 1_025, resolution: 'dismissed' });
  tick(5);
  const again = social.resolveReport(a.id, 'actioned');
  assert.equal(again.resolution, 'dismissed', 'first outcome sticks');
  assert.equal(again.already, true);
  l = social.listReports();
  assert.equal(l.open, 2);
  assert.ok(!l.reports.some((r) => r.id === a.id), 'resolved ones leave the open queue');
  assert.equal(social.listReports({ all: true }).reports.find((r) => r.id === a.id).resolution, 'dismissed');

  for (const [id, res, status] of [['short', 'dismissed', 400], [a.id, 'banned', 400], [undefined, 'actioned', 400], ['A'.repeat(16), 'actioned', 404]]) {
    assert.throws(() => social.resolveReport(id, res), (e) => e.status === status, `${id} ${res}`);
  }
});

test('report review: once resolved, the same report again the same day is a new incident', () => {
  const { social } = setup();
  const a = social.report('@me_1.veil', { handle: '@spammer.veil', category: 'spam' });
  assert.equal(social.report('@me_1.veil', { handle: '@spammer.veil', category: 'spam' }).id, a.id);
  social.resolveReport(a.id, 'actioned');
  const b = social.report('@me_1.veil', { handle: '@spammer.veil', category: 'spam' });
  assert.notEqual(b.id, a.id);
  assert.equal(social.listReports().open, 1);
});

test('report review: an older reports table gains the review columns', () => {
  const store = openStore(null);
  store.db.exec('CREATE TABLE reports (id TEXT PRIMARY KEY, at INTEGER NOT NULL, reporter TEXT NOT NULL, target TEXT NOT NULL, category TEXT NOT NULL, note TEXT NOT NULL)');
  store.db.prepare('INSERT INTO reports VALUES (?, ?, ?, ?, ?, ?)').run('B'.repeat(16), 5, '@a_1.veil', '@b_1.veil', 'spam', '');
  const social = createSocial({ store, now: () => 9 });
  assert.equal(social.listReports().open, 1);
  assert.equal(social.resolveReport('B'.repeat(16), 'dismissed').resolvedAt, 9);
  createSocial({ store }); // opening again is harmless
});

test('suspensions: timed and indefinite terms, expiry, lift, report link closes the report', () => {
  const { store, social, tick } = setup();
  assert.equal(social.suspension('@spammer.veil'), null);
  const s = social.suspend('@spammer.veil', { reason: 'spam\nlinks', days: 1 });
  assert.equal(s.until, 1_000 + 24 * 3600_000);
  assert.equal(s.reason, 'spam links', 'control characters flattened');
  assert.equal(social.suspension('@spammer.veil').until, s.until);
  tick(24 * 3600_000);
  assert.equal(social.suspension('@spammer.veil'), null, 'the term ran out');
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM suspensions').get().n, 0, 'and the row is gone');

  const r = social.report('@me_1.veil', { handle: '@spammer.veil', category: 'abuse' });
  const other = social.report('@me_1.veil', { handle: '@other.veil', category: 'spam' });
  assert.throws(() => social.suspend('@spammer.veil', { report: other.id }), /another account/);
  assert.throws(() => social.suspend('@spammer.veil', { report: 'Z'.repeat(16) }), (e) => e.status === 404);
  assert.throws(() => social.suspend('@spammer.veil', { report: 'nope' }), (e) => e.status === 400);
  for (const days of [0, -1, 'x', 99_999]) assert.throws(() => social.suspend('@spammer.veil', { days }), (e) => e.status === 400);
  assert.throws(() => social.suspend('', {}), (e) => e.status === 400);
  const forever = social.suspend('@spammer.veil', { report: r.id, reason: 'x'.repeat(500) });
  assert.equal(forever.until, null);
  assert.equal(forever.reason.length, 200);
  const closed = social.listReports({ all: true, target: '@spammer.veil' }).reports[0];
  assert.equal(closed.resolution, 'actioned');
  tick(10 * 365 * 24 * 3600_000);
  assert.ok(social.suspension('@spammer.veil'), 'no days: until lifted');
  assert.deepEqual(social.listSuspensions().suspensions.map((x) => x.handle), ['@spammer.veil']);
  assert.deepEqual(social.unsuspend('@spammer.veil'), { handle: '@spammer.veil', lifted: true });
  assert.deepEqual(social.unsuspend('@spammer.veil'), { handle: '@spammer.veil', lifted: false });
  assert.equal(social.suspension('@spammer.veil'), null);
});

test('last seen: "online" lasts only while the heartbeat does, so a dropped connection does not stay online', () => {
  const { store, social, tick } = setup();
  social.setPresence('@gone_1.veil', { visibility: 'everyone', state: 'online' });
  tick(2 * 60_000); // a late heartbeat is still within the allowance
  assert.equal(social.getPresence('@gone_1.veil').state, 'online');
  tick(60_000); // three minutes of silence: closed, asleep or out of signal
  assert.deepEqual(social.getPresence('@gone_1.veil'), { handle: '@gone_1.veil', visible: true, at: 1_000, state: 'offline' }, 'last seen is the last heartbeat');
  social.setPresence('@gone_1.veil', { visibility: 'everyone', state: 'online' });
  assert.equal(social.getPresence('@gone_1.veil').state, 'online', 'back again');
  store.close?.();
});
