// Unread counts for large groups and channels.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../server/store.js';
import { createSpaces } from '../server/spaces.js';
import { TIERS } from '../shared/tiers.js';

let ids = 0;
const pid = () => `unr-${String(++ids).padStart(8, '0')}`;

function setup() {
  const store = openStore(null);
  const pushed = [];
  let t = 9_000_000;
  const ops = createSpaces({ store, secret: 's', now: () => (t += 1000), entitlements: () => TIERS.free, push: (to, m) => pushed.push({ to, m }) }).ops;
  return { store, ops, pushed };
}
const unreadIn = (ops, h, sid) => ops.list(h).spaces.find((s) => s.id === sid).unread;

test('space unread: others\' posts count, mine don\'t; reading clears, never moves back', () => {
  const { store, ops, pushed } = setup();
  const { space: ch } = ops.create('@ana.veil', { kind: 'channel', visibility: 'public', name: 'News', handle: 'unreadnews' });
  const old = ops.post('@ana.veil', { sid: ch.id, id: pid(), body: { text: 'before you joined' } }).post;
  ops.join('@bo.veil', { handle: 'unreadnews' });
  assert.equal(unreadIn(ops, '@bo.veil', ch.id), 0); // a new subscriber starts caught up
  const a = ops.post('@ana.veil', { sid: ch.id, id: pid(), body: { text: 'one' } }).post;
  const b = ops.post('@ana.veil', { sid: ch.id, id: pid(), body: { text: 'two' } }).post;
  assert.equal(unreadIn(ops, '@bo.veil', ch.id), 2);
  assert.equal(unreadIn(ops, '@ana.veil', ch.id), 0); // the author's own posts
  assert.deepEqual(ops.read('@bo.veil', { sid: ch.id, seq: a.seq }), { sid: ch.id, unread: 1 });
  assert.deepEqual(pushed.at(-1), { to: ['@bo.veil'], m: { type: 'space_read', sid: ch.id, unread: 1 } });
  ops.read('@bo.veil', { sid: ch.id, seq: old.seq }); // older position: ignored
  assert.equal(unreadIn(ops, '@bo.veil', ch.id), 1);
  ops.read('@bo.veil', { sid: ch.id, seq: 1e12 }); // past the end: clamped to the last post
  assert.equal(unreadIn(ops, '@bo.veil', ch.id), 0);
  ops.post('@ana.veil', { sid: ch.id, id: pid(), body: { text: 'three' } });
  assert.equal(unreadIn(ops, '@bo.veil', ch.id), 1); // so later posts still count
  ops.delete_post('@ana.veil', { sid: ch.id, seq: ops.posts('@ana.veil', { sid: ch.id }).posts.at(-1).seq });
  assert.equal(unreadIn(ops, '@bo.veil', ch.id), 0); // deleted posts drop out
  assert.ok(b.seq > a.seq);
  assert.throws(() => ops.read('@cy.veil', { sid: ch.id, seq: 1 }), (e) => e.status === 403);
  store.close();
});

test('space unread: capped at 999', () => {
  const { store, ops } = setup();
  const { space: g } = ops.create('@ana.veil', { kind: 'channel', visibility: 'public', name: 'Busy', handle: 'busyunread' });
  ops.join('@bo.veil', { handle: 'busyunread' });
  const ins = store.db.prepare('INSERT INTO space_posts (sid, id, author, body, at) VALUES (?, ?, ?, ?, 1)');
  for (let i = 0; i < 1005; i++) ins.run(g.id, pid(), '@ana.veil', '{"text":"x"}');
  assert.equal(unreadIn(ops, '@bo.veil', g.id), 999);
  store.close();
});

test('space mute: per member, kept on the relay, told to my other devices', () => {
  const { store, ops, pushed } = setup();
  const { space: ch } = ops.create('@ana.veil', { kind: 'channel', visibility: 'public', name: 'Quiet', handle: 'quietone' });
  ops.join('@bo.veil', { handle: 'quietone' });
  const mine = (h) => ops.list(h).spaces.find((s) => s.id === ch.id);
  assert.equal(mine('@bo.veil').muted, undefined);
  assert.deepEqual(ops.mute('@bo.veil', { sid: ch.id, on: true }), { sid: ch.id, muted: true });
  assert.deepEqual(pushed.at(-1), { to: ['@bo.veil'], m: { type: 'space_muted', sid: ch.id, muted: true } });
  assert.equal(mine('@bo.veil').muted, true);
  assert.equal(mine('@ana.veil').muted, undefined); // only my own list
  ops.post('@ana.veil', { sid: ch.id, id: pid(), body: { text: 'still counted' } });
  assert.equal(mine('@bo.veil').unread, 1);
  ops.mute('@bo.veil', { sid: ch.id, on: false });
  assert.equal(mine('@bo.veil').muted, undefined);
  assert.throws(() => ops.mute('@cy.veil', { sid: ch.id, on: true }), (e) => e.status === 403);
  store.close();
});
