// Pinned posts in large groups and channels.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../server/store.js';
import { createSpaces } from '../server/spaces.js';
import { TIERS } from '../shared/tiers.js';

let ids = 0;
const pid = () => `pin-${String(++ids).padStart(8, '0')}`;
const box = (e) => ({ e, iv: 'A'.repeat(16), ct: 'B'.repeat(40) });

function setup() {
  const store = openStore(null);
  const pushed = [];
  let t = 5_000_000;
  const ops = createSpaces({ store, secret: 's', now: () => (t += 1000), entitlements: () => TIERS.free, push: (to, m) => pushed.push({ to, m }) }).ops;
  const join = (sid, h, role = 'member') => store.db.prepare('INSERT INTO space_members (sid, handle, role, joined_at) VALUES (?, ?, ?, 1)').run(sid, h, role);
  return { store, ops, pushed, join };
}

test('space pins: admins pin and unpin for everyone; members only read them', () => {
  const { store, ops, pushed, join } = setup();
  const { space: g } = ops.create('@ana.veil', { kind: 'group', visibility: 'private', name: 'G' });
  join(g.id, '@bo.veil');
  const a = ops.post('@bo.veil', { sid: g.id, id: pid(), body: box(0) }).post;
  const b = ops.post('@ana.veil', { sid: g.id, id: pid(), body: box(0) }).post;
  assert.throws(() => ops.pin('@bo.veil', { sid: g.id, seq: a.seq, on: true }), (e) => e.status === 403);
  assert.throws(() => ops.pin('@cy.veil', { sid: g.id, seq: a.seq, on: true }), (e) => e.status === 403);
  ops.pin('@ana.veil', { sid: g.id, seq: a.seq, on: true });
  ops.pin('@ana.veil', { sid: g.id, seq: b.seq, on: true });
  const ev = pushed.at(-1);
  assert.deepEqual(ev.m, { type: 'space_pinned', sid: g.id, seq: b.seq, pinned: true });
  assert.deepEqual(ev.to.sort(), ['@ana.veil', '@bo.veil']);
  // newest pin first, readable by members, carried on the post too
  const pins = ops.pins('@bo.veil', { sid: g.id }).posts;
  assert.deepEqual(pins.map((p) => p.seq), [b.seq, a.seq]);
  assert.ok(ops.posts('@bo.veil', { sid: g.id }).posts.every((p) => p.pinned === true));
  ops.pin('@ana.veil', { sid: g.id, seq: a.seq, on: false });
  assert.deepEqual(ops.pins('@bo.veil', { sid: g.id }).posts.map((p) => p.seq), [b.seq]);
  assert.equal(ops.posts('@bo.veil', { sid: g.id }).posts.find((p) => p.seq === a.seq).pinned, undefined);
  assert.throws(() => ops.pins('@cy.veil', { sid: g.id }), (e) => e.status === 403);
  store.close();
});

test('space pins: deleted posts drop out; unknown or foreign posts are refused; capped', () => {
  const { store, ops } = setup();
  const { space: ch } = ops.create('@ana.veil', { kind: 'channel', visibility: 'public', name: 'C', handle: 'pinned' });
  const { space: other } = ops.create('@ana.veil', { kind: 'channel', visibility: 'public', name: 'D', handle: 'pinnedtoo' });
  const p = ops.post('@ana.veil', { sid: ch.id, id: pid(), body: { text: 'x' } }).post;
  assert.throws(() => ops.pin('@ana.veil', { sid: other.id, seq: p.seq, on: true }), (e) => e.status === 404);
  assert.throws(() => ops.pin('@ana.veil', { sid: ch.id, seq: 424242, on: true }), (e) => e.status === 404);
  ops.pin('@ana.veil', { sid: ch.id, seq: p.seq, on: true });
  ops.delete_post('@ana.veil', { sid: ch.id, seq: p.seq });
  assert.equal(ops.pins('@ana.veil', { sid: ch.id }).posts.length, 0);
  for (let i = 0; i < 50; i++) ops.pin('@ana.veil', { sid: ch.id, seq: ops.post('@ana.veil', { sid: ch.id, id: pid(), body: { text: `p${i}` } }).post.seq, on: true });
  const extra = ops.post('@ana.veil', { sid: ch.id, id: pid(), body: { text: 'one too many' } }).post;
  assert.throws(() => ops.pin('@ana.veil', { sid: ch.id, seq: extra.seq, on: true }), /at most 50 pinned/);
  assert.equal(ops.pins('@ana.veil', { sid: ch.id }).posts.length, 50);
  store.close();
});
