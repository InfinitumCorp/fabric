// A deleted post is gone for everyone: it takes no more views.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../server/store.js';
import { createSpaces } from '../server/spaces.js';
import { TIERS } from '../shared/tiers.js';

test('spaces: a deleted post counts no views and reports none, while the others still do', () => {
  const store = openStore(null);
  const spaces = createSpaces({ store, secret: 's', entitlements: () => TIERS.free }).ops;
  const sid = spaces.create('@ann.veil', { kind: 'channel', visibility: 'public', name: 'News', handle: '+news.veil' }).space.id;
  const { invite } = spaces.invite_create('@ann.veil', { sid });
  spaces.join('@ben.veil', { invite: invite.code });
  const say = (id) => spaces.post('@ann.veil', { sid, id, body: { text: id } }).post.seq;
  const gone = say('post-gone-000001');
  const kept = say('post-kept-000001');
  spaces.delete_post('@ann.veil', { sid, seq: gone });

  assert.deepEqual(spaces.view('@ben.veil', { sid, seqs: [gone, kept] }).views, { [kept]: 1 });
  assert.equal(store.db.prepare('SELECT views FROM space_posts WHERE seq = ?').get(gone).views, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM space_views WHERE seq = ?').get(gone).n, 0);
});
