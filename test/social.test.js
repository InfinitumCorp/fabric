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
