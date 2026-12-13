// A join request is used up once the person is in, however they got in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../server/store.js';
import { createSpaces } from '../server/spaces.js';
import { TIERS } from '../shared/tiers.js';

function setup() {
  const store = openStore(null);
  const make = () => createSpaces({ store, secret: 's', entitlements: () => TIERS.free });
  const spaces = make().ops;
  const { space } = spaces.create('@ann.veil', { kind: 'group', visibility: 'private', name: 'Ann Group' });
  const sid = space.id;
  const { invite } = spaces.invite_create('@ann.veil', { sid });
  spaces.edit('@ann.veil', { sid, requests: true });
  assert.equal(spaces.join('@ben.veil', { invite: invite.code }).requested, true);
  const pending = () => spaces.requests('@ann.veil', { sid }).requests.map((r) => r.handle);
  const accept = () => spaces.request_decide('@ann.veil', { sid, handle: '@ben.veil', accept: true });
  return { store, make, spaces, sid, invite, pending, accept };
}

test('spaces: joining after approval is turned off clears the old request, so leaving stays final', () => {
  const t = setup();
  t.spaces.edit('@ann.veil', { sid: t.sid, requests: false });
  t.spaces.join('@ben.veil', { invite: t.invite.code });
  assert.deepEqual(t.pending(), []);
  t.spaces.leave('@ben.veil', { sid: t.sid });
  t.spaces.edit('@ann.veil', { sid: t.sid, requests: true });
  assert.throws(t.accept, (e) => e.status === 404 && e.message === 'no such request');
  assert.throws(() => t.spaces.get('@ben.veil', { sid: t.sid }), /not a member/);
});

test('spaces: requests left behind by people already in are cleared when the relay starts', () => {
  const t = setup();
  t.spaces.join('@cat.veil', { invite: t.invite.code }); // still waiting: must survive
  // as an older relay left it: a member whose request was never cleared
  t.store.db.prepare("INSERT INTO space_members (sid, handle, role, joined_at) VALUES (?, '@ben.veil', 'member', 1)").run(t.sid);
  t.make();
  assert.deepEqual(t.pending(), ['@cat.veil']);
});
