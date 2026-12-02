// Editing posts in large groups and channels, and paging back through older posts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../server/store.js';
import { createSpaces } from '../server/spaces.js';
import { TIERS } from '../shared/tiers.js';

const box = (e, n = 40) => ({ e, iv: 'A'.repeat(16), ct: 'B'.repeat(n) });
let ids = 0;
const pid = () => `post-${String(++ids).padStart(8, '0')}`;

function setup({ storageBytes, clock } = {}) {
  const store = openStore(null);
  const pushed = [];
  let t = 1_000_000;
  const svc = createSpaces({
    store, secret: 's', now: clock || (() => (t += 1000)),
    entitlements: () => ({ ...TIERS.free, ...(storageBytes ? { storageBytes } : {}) }),
    push: (to, m) => pushed.push({ to, m }),
  });
  return { store, ops: svc.ops, pushed };
}

test('space posts: the author edits their own post; everyone is told; it shows as edited', () => {
  const { store, ops, pushed } = setup();
  const { space: ch } = ops.create('@ana.veil', { kind: 'channel', visibility: 'public', name: 'News', handle: 'newsdesk' });
  const { post } = ops.post('@ana.veil', { sid: ch.id, id: pid(), body: { text: 'Relase notes' } });
  assert.equal(post.edited, undefined);
  const r = ops.edit_post('@ana.veil', { sid: ch.id, seq: post.seq, body: { text: 'Release notes' } });
  assert.equal(r.post.body.text, 'Release notes');
  assert.ok(r.post.edited > post.at);
  const ev = pushed.at(-1);
  assert.deepEqual(ev.to, ['@ana.veil']);
  const out = typeof ev.m === 'function' ? ev.m('@ana.veil') : ev.m;
  assert.equal(out.type, 'space_edited');
  assert.equal(out.post.body.text, 'Release notes');
  assert.equal(ops.posts('@ana.veil', { sid: ch.id }).posts[0].body.text, 'Release notes');
  assert.ok(ops.posts('@ana.veil', { sid: ch.id }).posts[0].edited);
  store.close();
});

test('space posts: only the author edits; admins may delete but not put words in someone\'s mouth', () => {
  const { store, ops } = setup();
  const { space: g } = ops.create('@ana.veil', { kind: 'group', visibility: 'private', name: 'G' });
  store.db.prepare("INSERT INTO space_members (sid, handle, role, joined_at) VALUES (?, '@bo.veil', 'member', 1)").run(g.id);
  const { post } = ops.post('@bo.veil', { sid: g.id, id: pid(), body: box(0) });
  assert.throws(() => ops.edit_post('@ana.veil', { sid: g.id, seq: post.seq, body: box(0) }), (e) => e.status === 403);
  assert.throws(() => ops.edit_post('@cy.veil', { sid: g.id, seq: post.seq, body: box(0) }), (e) => e.status === 403);
  // malformed, stale key and unknown posts are refused
  assert.throws(() => ops.edit_post('@bo.veil', { sid: g.id, seq: post.seq, body: { text: 'plain' } }), /malformed/);
  store.db.prepare('UPDATE spaces SET epoch = 1 WHERE id = ?').run(g.id);
  assert.throws(() => ops.edit_post('@bo.veil', { sid: g.id, seq: post.seq, body: box(0) }), (e) => e.status === 409);
  ops.edit_post('@bo.veil', { sid: g.id, seq: post.seq, body: box(1) });
  assert.throws(() => ops.edit_post('@bo.veil', { sid: g.id, seq: 99999, body: box(1) }), (e) => e.status === 404);
  ops.delete_post('@bo.veil', { sid: g.id, seq: post.seq });
  assert.throws(() => ops.edit_post('@bo.veil', { sid: g.id, seq: post.seq, body: box(1) }), (e) => e.status === 404);
  // a post can't be edited through another space's id
  const { space: other } = ops.create('@bo.veil', { kind: 'group', visibility: 'private', name: 'H' });
  const p2 = ops.post('@bo.veil', { sid: g.id, id: pid(), body: box(1) }).post;
  assert.throws(() => ops.edit_post('@bo.veil', { sid: other.id, seq: p2.seq, body: box(0) }), (e) => e.status === 404);
  store.close();
});

test('space posts: an edit counts against storage by its new size', () => {
  const one = Buffer.byteLength(JSON.stringify(box(0, 1000)));
  const { store, ops } = setup({ storageBytes: one * 2 + 10 });
  const { space: g } = ops.create('@ana.veil', { kind: 'group', visibility: 'private', name: 'G' });
  const a = ops.post('@ana.veil', { sid: g.id, id: pid(), body: box(0, 1000) }).post;
  ops.post('@ana.veil', { sid: g.id, id: pid(), body: box(0, 1000) });
  assert.throws(() => ops.edit_post('@ana.veil', { sid: g.id, seq: a.seq, body: box(0, 2000) }), (e) => e.status === 413 && /storage full/.test(e.message));
  ops.edit_post('@ana.veil', { sid: g.id, seq: a.seq, body: box(0, 400) }); // smaller is fine
  ops.post('@ana.veil', { sid: g.id, id: pid(), body: box(0, 400) }); // and frees room
  store.close();
});

test('space posts: edits are only allowed for two days', () => {
  let t = 1_000_000;
  const { store, ops } = setup({ clock: () => t });
  const { space: ch } = ops.create('@ana.veil', { kind: 'channel', visibility: 'public', name: 'N', handle: 'oldnews' });
  const { post } = ops.post('@ana.veil', { sid: ch.id, id: pid(), body: { text: 'x' } });
  t += 2 * 86_400_000 + 1;
  assert.throws(() => ops.edit_post('@ana.veil', { sid: ch.id, seq: post.seq, body: { text: 'y' } }), /too old to edit/);
  store.close();
});

test('space posts: paging back with before returns the next older page, oldest first', () => {
  const { store, ops } = setup();
  const { space: ch } = ops.create('@ana.veil', { kind: 'channel', visibility: 'public', name: 'N', handle: 'pager' });
  const seqs = [];
  for (let i = 0; i < 120; i++) seqs.push(ops.post('@ana.veil', { sid: ch.id, id: pid(), body: { text: `p${i}` } }).post.seq);
  const first = ops.posts('@ana.veil', { sid: ch.id }).posts;
  assert.equal(first.length, 50);
  assert.equal(first.at(-1).body.text, 'p119');
  const older = ops.posts('@ana.veil', { sid: ch.id, before: first[0].seq }).posts;
  assert.equal(older.length, 50);
  assert.equal(older.at(-1).seq, first[0].seq - 1);
  const last = ops.posts('@ana.veil', { sid: ch.id, before: older[0].seq }).posts;
  assert.equal(last.length, 20);
  assert.equal(last[0].body.text, 'p0');
  assert.equal(ops.posts('@ana.veil', { sid: ch.id, before: last[0].seq }).posts.length, 0);
  store.close();
});
