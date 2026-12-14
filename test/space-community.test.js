// A channel announces at most one community: a second one would strand the first and its groups.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../server/store.js';
import { createSpaces } from '../server/spaces.js';
import { TIERS } from '../shared/tiers.js';

test('spaces: a channel that already has a community refuses a second one', () => {
  const store = openStore(null);
  const spaces = createSpaces({ store, secret: 's', entitlements: () => TIERS.free }).ops;
  const sid = spaces.create('@ann.veil', { kind: 'channel', visibility: 'public', name: 'News', handle: '+news.veil' }).space.id;
  const group = spaces.create('@ann.veil', { kind: 'group', visibility: 'private', name: 'Talk' }).space.id;
  const { community } = spaces.community_create('@ann.veil', { name: 'Club', announce: sid });
  spaces.community_link('@ann.veil', { id: community.id, sid: group });

  assert.throws(() => spaces.community_create('@ann.veil', { name: 'Other', announce: sid }), (e) => /already has a community/.test(e.message));
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM communities').get().n, 1);
  assert.equal(store.db.prepare('SELECT community FROM spaces WHERE id = ?').get(sid).community, community.id);
  assert.deepEqual(spaces.community_get('@ann.veil', { id: community.id }).community.groups, [group]);
});

test('spaces: a linked group can be taken out of a community by either side', () => {
  const store = openStore(null);
  const spaces = createSpaces({ store, secret: 's', entitlements: () => TIERS.free }).ops;
  const sid = spaces.create('@ann.veil', { kind: 'channel', visibility: 'public', name: 'News', handle: '+news.veil' }).space.id;
  const group = spaces.create('@bob.veil', { kind: 'group', visibility: 'private', name: 'Talk' }).space.id;
  const join = (space, owner, who) => spaces.join(who, { invite: spaces.invite_create(owner, { sid: space }).invite.code });
  const { community } = spaces.community_create('@ann.veil', { name: 'Club', announce: sid });
  // linking takes both: bob runs the group and is made an admin of the announcement channel
  join(sid, '@ann.veil', '@bob.veil');
  spaces.role('@ann.veil', { sid, handle: '@bob.veil', role: 'admin' });
  const link = () => spaces.community_link('@bob.veil', { id: community.id, sid: group });
  const linked = () => spaces.community_get('@ann.veil', { id: community.id }).community.groups;
  const unlink = (who) => spaces.community_unlink(who, { id: community.id, sid: group });

  // neither a plain member of the group or the channel, nor a stranger, can unlink
  link();
  join(sid, '@ann.veil', '@cat.veil');
  join(group, '@bob.veil', '@cat.veil');
  assert.throws(() => unlink('@cat.veil'), (e) => e.status === 403);
  assert.throws(() => unlink('@eve.veil'), (e) => e.status === 403);
  assert.deepEqual(linked(), [group]);

  // the community's admin, who is not in the group
  assert.deepEqual(unlink('@ann.veil'), { unlinked: true });
  assert.deepEqual(linked(), []);
  assert.deepEqual(unlink('@ann.veil'), { unlinked: true }, 'unlinking twice is harmless');

  // the group's owner, who no longer has a role in the community
  link();
  spaces.role('@ann.veil', { sid, handle: '@bob.veil', role: 'member' });
  assert.deepEqual(unlink('@bob.veil'), { unlinked: true });
  assert.deepEqual(linked(), []);
  assert.throws(() => spaces.community_unlink('@ann.veil', { id: 'cnothinghere', sid: group }), (e) => e.status === 404);
});
