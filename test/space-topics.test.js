// Topics (forum threads) in large groups. Titles are sealed under the space key like posts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../server/store.js';
import { createSpaces } from '../server/spaces.js';
import { TIERS } from '../shared/tiers.js';

let ids = 0;
const pid = () => `top-${String(++ids).padStart(8, '0')}`;
const box = (e) => ({ e, iv: 'A'.repeat(16), ct: 'B'.repeat(40) });

function setup() {
  const store = openStore(null);
  const pushed = [];
  let t = 7_000_000;
  const ops = createSpaces({ store, secret: 's', now: () => (t += 1000), entitlements: () => TIERS.free, push: (to, m) => pushed.push({ to, m }) }).ops;
  const join = (sid, h, role = 'member') => store.db.prepare('INSERT INTO space_members (sid, handle, role, joined_at) VALUES (?, ?, ?, 1)').run(sid, h, role);
  const { space: g } = ops.create('@ana.veil', { kind: 'group', visibility: 'private', name: 'G' });
  join(g.id, '@bo.veil');
  return { store, ops, pushed, join, g };
}

test('space topics: only admins turn topics on, only in large groups', () => {
  const { store, ops, g } = setup();
  assert.equal(ops.get('@bo.veil', { sid: g.id }).space.forum, false);
  assert.throws(() => ops.topic_create('@bo.veil', { sid: g.id, title: box(0) }), /topics are off/);
  assert.throws(() => ops.edit('@bo.veil', { sid: g.id, forum: true }), (e) => e.status === 403);
  assert.equal(ops.edit('@ana.veil', { sid: g.id, forum: true }).space.forum, true);
  const { space: ch } = ops.create('@ana.veil', { kind: 'channel', visibility: 'private', name: 'C' });
  assert.throws(() => ops.edit('@ana.veil', { sid: ch.id, forum: true }), /large groups/);
  store.close();
});

test('space topics: members make topics, post into them, and read one topic at a time', () => {
  const { store, ops, pushed, g } = setup();
  ops.edit('@ana.veil', { sid: g.id, forum: true });
  const { topic } = ops.topic_create('@bo.veil', { sid: g.id, title: box(0) });
  assert.ok(Number.isInteger(topic.id));
  assert.deepEqual(topic.title, box(0));
  assert.equal(topic.by, '@bo.veil');
  assert.equal(pushed.at(-1).m.type, 'space_topic');
  assert.deepEqual(pushed.at(-1).to.sort(), ['@ana.veil', '@bo.veil']);
  // malformed titles and outsiders are refused
  assert.throws(() => ops.topic_create('@bo.veil', { sid: g.id, title: { text: 'plain' } }), (e) => e.status === 400);
  assert.throws(() => ops.topic_create('@cy.veil', { sid: g.id, title: box(0) }), (e) => e.status === 403);

  const inTopic = ops.post('@bo.veil', { sid: g.id, id: pid(), body: box(0), topic: topic.id }).post;
  const general = ops.post('@ana.veil', { sid: g.id, id: pid(), body: box(0) }).post;
  assert.equal(inTopic.topic, topic.id);
  assert.equal(general.topic, undefined);
  assert.deepEqual(ops.posts('@ana.veil', { sid: g.id, topic: topic.id }).posts.map((p) => p.seq), [inTopic.seq]);
  assert.deepEqual(ops.posts('@ana.veil', { sid: g.id, topic: 0 }).posts.map((p) => p.seq), [general.seq]);
  assert.equal(ops.posts('@ana.veil', { sid: g.id }).posts.length, 2);
  // paging inside a topic
  assert.deepEqual(ops.posts('@ana.veil', { sid: g.id, topic: topic.id, before: inTopic.seq }).posts, []);
  // a topic of another space, or one that doesn't exist, is refused
  assert.throws(() => ops.post('@bo.veil', { sid: g.id, id: pid(), body: box(0), topic: 99999 }), (e) => e.status === 404);
  assert.throws(() => ops.post('@bo.veil', { sid: g.id, id: pid(), body: box(0), topic: 'x' }), (e) => e.status === 400);

  const list = ops.topics('@bo.veil', { sid: g.id }).topics;
  assert.equal(list.length, 1);
  assert.equal(list[0].count, 1);
  assert.equal(list[0].lastSeq, inTopic.seq);
  store.close();
});

test('space topics: closing, renaming and deleting', () => {
  const { store, ops, join, g } = setup();
  join(g.id, '@cy.veil');
  ops.edit('@ana.veil', { sid: g.id, forum: true });
  const { topic } = ops.topic_create('@bo.veil', { sid: g.id, title: box(0) });
  const p = ops.post('@bo.veil', { sid: g.id, id: pid(), body: box(0), topic: topic.id }).post;
  // someone else's topic: a member can't change it; its maker and admins can
  assert.throws(() => ops.topic_edit('@cy.veil', { sid: g.id, id: topic.id, closed: true }), (e) => e.status === 403);
  assert.equal(ops.topic_edit('@bo.veil', { sid: g.id, id: topic.id, closed: true }).topic.closed, true);
  assert.throws(() => ops.post('@cy.veil', { sid: g.id, id: pid(), body: box(0), topic: topic.id }), /closed/);
  // admins still post in a closed topic
  ops.post('@ana.veil', { sid: g.id, id: pid(), body: box(0), topic: topic.id });
  const renamed = { e: 0, iv: 'C'.repeat(16), ct: 'D'.repeat(40) };
  assert.deepEqual(ops.topic_edit('@ana.veil', { sid: g.id, id: topic.id, title: renamed }).topic.title, renamed);
  // only admins delete; its posts go with it
  assert.throws(() => ops.topic_delete('@bo.veil', { sid: g.id, id: topic.id }), (e) => e.status === 403);
  ops.pin('@ana.veil', { sid: g.id, seq: p.seq, on: true });
  ops.topic_delete('@ana.veil', { sid: g.id, id: topic.id });
  assert.equal(ops.topics('@ana.veil', { sid: g.id }).topics.length, 0);
  assert.equal(ops.posts('@ana.veil', { sid: g.id }).posts.length, 0);
  assert.equal(ops.pins('@ana.veil', { sid: g.id }).posts.length, 0);
  store.close();
});

test('space topics: deleting the group removes its topics', () => {
  const { store, ops, g } = setup();
  ops.edit('@ana.veil', { sid: g.id, forum: true });
  ops.topic_create('@ana.veil', { sid: g.id, title: box(0) });
  ops.remove_space('@ana.veil', { sid: g.id });
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM space_topics').get().n, 0);
  store.close();
});
