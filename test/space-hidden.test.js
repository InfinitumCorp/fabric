// A public channel whose owner is suspended (createSpaces({ hidden })) can't be found by its
// address, joined or previewed; members keep it, and nothing is deleted, so lifting restores it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../server/store.js';
import { createSpaces } from '../server/spaces.js';
import { TIERS } from '../shared/tiers.js';
import { REACTIONS } from '../shared/spaces.js';

test('spaces: a suspended owner\'s public channel is hidden by address until lifted', () => {
  const store = openStore(null);
  const off = new Set();
  const svc = createSpaces({ store, secret: 's', entitlements: () => TIERS.free, hidden: (h) => off.has(h) });
  const spaces = svc.ops;
  const { space } = spaces.create('@ann.veil', { kind: 'channel', visibility: 'public', name: 'Ann Daily', handle: '+anndaily' });
  spaces.join('@ben.veil', { handle: '+anndaily' });
  assert.ok(svc.publicPreview('+anndaily'));

  off.add('@ann.veil');
  assert.throws(() => spaces.resolve('@cat.veil', { handle: '+anndaily' }), (e) => e.status === 404);
  assert.throws(() => spaces.join('@cat.veil', { handle: '+anndaily' }), (e) => e.status === 404);
  assert.equal(svc.publicPreview('+anndaily'), null);
  assert.ok(svc.isMember(space.id, '@ben.veil'), 'existing subscribers are not removed');
  assert.ok(svc.handleTaken(space.handle), 'the address stays reserved');
  assert.throws(() => spaces.create('@cat.veil', { kind: 'channel', visibility: 'public', name: 'X', handle: '+anndaily' }), (e) => e.status === 409);

  off.delete('@ann.veil');
  assert.equal(spaces.resolve('@cat.veil', { handle: '+anndaily' }).space.id, space.id);
  spaces.join('@cat.veil', { handle: '+anndaily' });
  assert.ok(svc.isMember(space.id, '@cat.veil'));
  assert.equal(svc.publicPreview('+anndaily').space.id, space.id);
});

test('spaces: invite links stop working while the space owner or the link maker is suspended', () => {
  const store = openStore(null);
  const off = new Set();
  const svc = createSpaces({ store, secret: 's', entitlements: () => TIERS.free, hidden: (h) => off.has(h) });
  const spaces = svc.ops;
  const { space } = spaces.create('@ann.veil', { kind: 'group', visibility: 'private', name: 'Ann Group' });
  const { invite: byOwner } = spaces.invite_create('@ann.veil', { sid: space.id });
  spaces.join('@ben.veil', { invite: byOwner.code });
  spaces.role('@ann.veil', { sid: space.id, handle: '@ben.veil', role: 'admin' });
  const { invite: byAdmin } = spaces.invite_create('@ben.veil', { sid: space.id });
  const gone = (e) => e.status === 404 && e.message === 'invite link expired or revoked';

  // owner suspended: every link into the space looks dead, with the same error as a revoked one
  off.add('@ann.veil');
  for (const code of [byOwner.code, byAdmin.code]) {
    assert.throws(() => spaces.resolve('@cat.veil', { invite: code }), gone);
    assert.throws(() => spaces.join('@cat.veil', { invite: code }), gone);
  }
  assert.ok(!svc.isMember(space.id, '@cat.veil'));
  off.delete('@ann.veil');

  // only the admin who made one link is suspended: that link is dead, the owner's still works
  off.add('@ben.veil');
  assert.throws(() => spaces.join('@cat.veil', { invite: byAdmin.code }), gone);
  assert.equal(spaces.resolve('@cat.veil', { invite: byOwner.code }).space.id, space.id);
  spaces.join('@cat.veil', { invite: byOwner.code });
  assert.ok(svc.isMember(space.id, '@cat.veil'));

  // lifting restores the link; nothing was deleted
  off.delete('@ben.veil');
  spaces.join('@dan.veil', { invite: byAdmin.code });
  assert.ok(svc.isMember(space.id, '@dan.veil'));
});

test('spaces: a suspended author\'s posts are left out of the feed and the preview until lifted', () => {
  const store = openStore(null);
  const off = new Set();
  const svc = createSpaces({ store, secret: 's', entitlements: () => TIERS.free, hidden: (h) => off.has(h) });
  const spaces = svc.ops;
  const box = () => ({ e: 0, iv: Buffer.alloc(12, 1).toString('base64'), ct: Buffer.alloc(32, 2).toString('base64') });
  let n = 0;
  const pid = () => `post-${String(++n).padStart(4, '0')}`;
  const { space: g } = spaces.create('@ann.veil', { kind: 'group', visibility: 'private', name: 'Ann Group' });
  const { invite } = spaces.invite_create('@ann.veil', { sid: g.id });
  spaces.join('@ben.veil', { invite: invite.code });
  spaces.join('@cat.veil', { invite: invite.code });
  spaces.post('@ann.veil', { sid: g.id, id: pid(), body: box() });
  // more than one page of the suspended member's posts, newest last
  for (let i = 0; i < 60; i += 1) spaces.post('@ben.veil', { sid: g.id, id: pid(), body: box() });
  spaces.post('@ann.veil', { sid: g.id, id: pid(), body: box() });

  off.add('@ben.veil');
  const feed = spaces.posts('@cat.veil', { sid: g.id, limit: 5 }).posts;
  assert.deepEqual(feed.map((p) => p.author), ['@ann.veil', '@ann.veil'], 'the page is refilled past the hidden posts');
  assert.ok(feed[0].seq < feed[1].seq, 'oldest first');
  assert.equal(spaces.posts('@cat.veil', { sid: g.id, before: feed[1].seq }).posts.length, 1);
  assert.equal(spaces.posts('@ben.veil', { sid: g.id, limit: 5 }).posts.length, 5, 'the author still sees their own posts');

  // a channel admin who is suspended: their posts drop out of the public preview too
  const { space: ch } = spaces.create('@ann.veil', { kind: 'channel', visibility: 'public', name: 'Ann Daily', handle: '+anndaily' });
  spaces.join('@ben.veil', { handle: '+anndaily' });
  spaces.role('@ann.veil', { sid: ch.id, handle: '@ben.veil', role: 'admin' });
  off.delete('@ben.veil');
  spaces.post('@ann.veil', { sid: ch.id, id: pid(), body: { text: 'from ann' } });
  spaces.post('@ben.veil', { sid: ch.id, id: pid(), body: { text: 'from ben' } });
  off.add('@ben.veil');
  assert.deepEqual(svc.publicPreview('+anndaily').posts.map((p) => p.body.text), ['from ann']);

  // lifting brings everything back; nothing was deleted
  off.delete('@ben.veil');
  assert.equal(spaces.posts('@cat.veil', { sid: g.id }).posts.length, 50);
  assert.deepEqual(svc.publicPreview('+anndaily').posts.map((p) => p.body.text), ['from ann', 'from ben']);
});

test('spaces: a suspended author\'s posts take no reactions or views and leave no unread marker', () => {
  const store = openStore(null);
  const off = new Set();
  let clock = 1_000_000;
  const svc = createSpaces({ store, secret: 's', entitlements: () => TIERS.free, hidden: (h) => off.has(h), now: () => (clock += 1000) });
  const spaces = svc.ops;
  const box = () => ({ e: 0, iv: Buffer.alloc(12, 1).toString('base64'), ct: Buffer.alloc(32, 2).toString('base64') });
  const { space: g } = spaces.create('@ann.veil', { kind: 'group', visibility: 'private', name: 'Ann Group' });
  const { invite } = spaces.invite_create('@ann.veil', { sid: g.id });
  spaces.join('@ben.veil', { invite: invite.code });
  spaces.join('@cat.veil', { invite: invite.code });
  const { post: first } = spaces.post('@ann.veil', { sid: g.id, id: 'post-0001', body: box() });
  const { post: bad } = spaces.post('@ben.veil', { sid: g.id, id: 'post-0002', body: box() });
  const seen = () => spaces.get('@cat.veil', { sid: g.id }).space;

  off.add('@ben.veil');
  assert.deepEqual([seen().lastSeq, seen().lastAt], [first.seq, first.at]);
  assert.equal(spaces.get('@ben.veil', { sid: g.id }).space.lastSeq, bad.seq, 'the author still sees their own');
  assert.throws(() => spaces.react('@cat.veil', { sid: g.id, seq: bad.seq, emoji: REACTIONS[0] }), (e) => e.status === 404);
  assert.deepEqual(spaces.view('@cat.veil', { sid: g.id, seqs: [first.seq, bad.seq] }).views, { [first.seq]: 1 });

  off.delete('@ben.veil');
  assert.deepEqual([seen().lastSeq, seen().lastAt], [bad.seq, bad.at]);
  assert.equal(spaces.react('@cat.veil', { sid: g.id, seq: bad.seq, emoji: REACTIONS[0] }).mine, REACTIONS[0]);
  assert.equal(spaces.view('@cat.veil', { sid: g.id, seqs: [bad.seq] }).views[bad.seq], 1);
});
