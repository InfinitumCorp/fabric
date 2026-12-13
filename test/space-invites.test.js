// An invite link lasts only as long as the person who made it may invite.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../server/store.js';
import { createSpaces } from '../server/spaces.js';
import { TIERS } from '../shared/tiers.js';

const gone = (e) => e.status === 404 && e.message === 'invite link expired or revoked';

function setup() {
  const store = openStore(null);
  const make = () => createSpaces({ store, secret: 's', entitlements: () => TIERS.free });
  const spaces = make().ops;
  const { space } = spaces.create('@ann.veil', { kind: 'group', visibility: 'private', name: 'Ann Group' });
  const sid = space.id;
  const { invite: byOwner } = spaces.invite_create('@ann.veil', { sid });
  spaces.join('@ben.veil', { invite: byOwner.code });
  spaces.role('@ann.veil', { sid, handle: '@ben.veil', role: 'admin' });
  const { invite: byAdmin } = spaces.invite_create('@ben.veil', { sid });
  return { store, make, spaces, sid, byOwner, byAdmin };
}

for (const [how, act] of [
  ['removed', ({ spaces, sid }) => spaces.remove('@ann.veil', { sid, handle: '@ben.veil' })],
  ['demoted', ({ spaces, sid }) => spaces.role('@ann.veil', { sid, handle: '@ben.veil', role: 'member' })],
  ['gone by choice', ({ spaces, sid }) => spaces.leave('@ben.veil', { sid })],
]) {
  test(`spaces: an admin's invite links are revoked once they are ${how}`, () => {
    const t = setup();
    act(t);
    assert.throws(() => t.spaces.resolve('@cat.veil', { invite: t.byAdmin.code }), gone);
    assert.throws(() => t.spaces.join('@cat.veil', { invite: t.byAdmin.code }), gone);
    const listed = t.spaces.invites('@ann.veil', { sid: t.sid }).invites;
    assert.equal(listed.find((i) => i.code === t.byAdmin.code).revoked, true);
    assert.equal(listed.find((i) => i.code === t.byOwner.code).revoked, false);
    t.spaces.join('@cat.veil', { invite: t.byOwner.code }); // the owner's link is untouched
  });
}

test('spaces: making someone an admin again does not revive their old links', () => {
  const t = setup();
  t.spaces.role('@ann.veil', { sid: t.sid, handle: '@ben.veil', role: 'member' });
  t.spaces.role('@ann.veil', { sid: t.sid, handle: '@ben.veil', role: 'admin' });
  assert.throws(() => t.spaces.join('@cat.veil', { invite: t.byAdmin.code }), gone);
});

test('spaces: links left behind by former admins are revoked when the relay starts', () => {
  const t = setup();
  // as an older relay left it: the admin demoted, their link still live
  t.store.db.prepare("UPDATE space_members SET role = 'member' WHERE sid = ? AND handle = '@ben.veil'").run(t.sid);
  const restarted = t.make().ops;
  assert.throws(() => restarted.join('@cat.veil', { invite: t.byAdmin.code }), gone);
  restarted.join('@cat.veil', { invite: t.byOwner.code });
});
