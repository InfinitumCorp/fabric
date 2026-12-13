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
