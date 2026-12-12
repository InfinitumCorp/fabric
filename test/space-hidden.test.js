// A public channel whose owner is suspended (createSpaces({ hidden })) can't be found by its
// address, joined or previewed; members keep it, and nothing is deleted, so lifting restores it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../server/store.js';
import { createSpaces } from '../server/spaces.js';
import { TIERS } from '../shared/tiers.js';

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
