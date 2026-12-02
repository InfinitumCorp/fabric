// Large groups: who may post (all members, or admins only) and restricting one member for a time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../server/store.js';
import { createSpaces } from '../server/spaces.js';
import { TIERS } from '../shared/tiers.js';
import { RESTRICT_FOREVER } from '../shared/spaces.js';

let ids = 0;
const pid = () => `rst-${String(++ids).padStart(8, '0')}`;
const sealed = { e: 0, iv: 'AAAAAAAAAAAAAAAAAAAAAA==', ct: 'AAAA' };

function setup() {
  const store = openStore(null);
  const pushed = [];
  const clock = { t: 50_000_000 };
  const ops = createSpaces({ store, secret: 's', now: () => clock.t, entitlements: () => TIERS.free, push: (to, m) => pushed.push({ to, m }) }).ops;
  const { space: g } = ops.create('@ana.veil', { kind: 'group', visibility: 'private', name: 'Club' });
  for (const h of ['@bo.veil', '@cy.veil', '@di.veil']) {
    const { invite } = ops.invite_create('@ana.veil', { sid: g.id });
    ops.join(h, { invite: invite.code });
  }
  ops.role('@ana.veil', { sid: g.id, handle: '@cy.veil', role: 'admin' });
  return { store, ops, pushed, g, clock };
}
const post = (ops, h, sid) => ops.post(h, { sid, id: pid(), body: sealed });
const forbidden = (e) => e.status === 403;

test('restrict: a member stops posting until the time passes; admins and others go on', () => {
  const { store, ops, pushed, g, clock } = setup();
  post(ops, '@bo.veil', g.id);
  const r = ops.restrict('@cy.veil', { sid: g.id, handle: '@bo.veil', seconds: 3600 });
  assert.equal(r.restrictedUntil, clock.t + 3_600_000);
  assert.deepEqual(pushed.at(-1), { to: ['@bo.veil'], m: { type: 'space_restricted', sid: g.id, until: clock.t + 3_600_000 } });
  assert.throws(() => post(ops, '@bo.veil', g.id), forbidden);
  post(ops, '@di.veil', g.id);
  post(ops, '@cy.veil', g.id);
  // they still read, and see until when
  assert.ok(ops.posts('@bo.veil', { sid: g.id }).posts.length >= 3);
  assert.equal(ops.list('@bo.veil').spaces.find((s) => s.id === g.id).restrictedUntil, clock.t + 3_600_000);
  assert.equal(ops.list('@di.veil').spaces.find((s) => s.id === g.id).restrictedUntil, undefined);
  clock.t += 3_600_001;
  post(ops, '@bo.veil', g.id);
  assert.equal(ops.list('@bo.veil').spaces.find((s) => s.id === g.id).restrictedUntil, undefined);
  store.close();
});

test('restrict: forever until lifted; only admins see who is restricted', () => {
  const { store, ops, g, clock } = setup();
  ops.restrict('@ana.veil', { sid: g.id, handle: '@di.veil', seconds: 'forever' });
  clock.t += 400 * 86_400_000;
  assert.throws(() => post(ops, '@di.veil', g.id), forbidden);
  const asAdmin = ops.members('@cy.veil', { sid: g.id }).members.find((m) => m.handle === '@di.veil');
  assert.equal(asAdmin.restrictedUntil, RESTRICT_FOREVER);
  const asMember = ops.members('@bo.veil', { sid: g.id }).members.find((m) => m.handle === '@di.veil');
  assert.equal(asMember.restrictedUntil, undefined);
  assert.equal(ops.restrict('@cy.veil', { sid: g.id, handle: '@di.veil', seconds: 0 }).restrictedUntil, 0);
  post(ops, '@di.veil', g.id);
  store.close();
});

test('restrict: who may restrict whom, and bad lengths', () => {
  const { store, ops, g } = setup();
  assert.throws(() => ops.restrict('@bo.veil', { sid: g.id, handle: '@di.veil', seconds: 3600 }), forbidden); // a member
  assert.throws(() => ops.restrict('@cy.veil', { sid: g.id, handle: '@ana.veil', seconds: 3600 }), forbidden); // the owner
  assert.throws(() => ops.restrict('@cy.veil', { sid: g.id, handle: '@cy.veil', seconds: 3600 }), forbidden); // an admin, by an admin
  assert.throws(() => ops.restrict('@ana.veil', { sid: g.id, handle: '@cy.veil', seconds: 3600 }), /member first/);
  assert.throws(() => ops.restrict('@ana.veil', { sid: g.id, handle: '@zed.veil', seconds: 3600 }), /not a member/);
  for (const seconds of [59, 367 * 86_400, 1.5, -5, '3600', null, undefined, {}]) {
    assert.throws(() => ops.restrict('@ana.veil', { sid: g.id, handle: '@bo.veil', seconds }), /seconds/, String(seconds));
  }
  const { space: ch } = ops.create('@ana.veil', { kind: 'channel', visibility: 'public', name: 'News', handle: 'rstnews' });
  ops.join('@bo.veil', { handle: 'rstnews' });
  assert.throws(() => ops.restrict('@ana.veil', { sid: ch.id, handle: '@bo.veil', seconds: 3600 }), /large groups/);
  store.close();
});

test('restrict: a restricted member can\'t start a topic either', () => {
  const { store, ops, g } = setup();
  ops.edit('@ana.veil', { sid: g.id, forum: true });
  ops.restrict('@ana.veil', { sid: g.id, handle: '@bo.veil', seconds: 86_400 });
  assert.throws(() => ops.topic_create('@bo.veil', { sid: g.id, title: sealed }), forbidden);
  ops.topic_create('@di.veil', { sid: g.id, title: sealed });
  store.close();
});

test('who may post: admins only, then everyone again; told to every member', () => {
  const { store, ops, pushed, g } = setup();
  assert.equal(ops.list('@bo.veil').spaces.find((s) => s.id === g.id).membersPost, true);
  ops.edit('@cy.veil', { sid: g.id, membersPost: false });
  assert.deepEqual(pushed.at(-1).m, { type: 'space_members_post', sid: g.id, membersPost: false });
  assert.equal(pushed.at(-1).to.length, 4);
  assert.equal(ops.list('@bo.veil').spaces.find((s) => s.id === g.id).membersPost, false);
  assert.throws(() => post(ops, '@bo.veil', g.id), /only admins/);
  post(ops, '@cy.veil', g.id);
  post(ops, '@ana.veil', g.id);
  assert.throws(() => ops.edit('@bo.veil', { sid: g.id, membersPost: true }), forbidden);
  ops.edit('@ana.veil', { sid: g.id, name: 'Club 2' }); // other edits keep it
  assert.equal(ops.list('@bo.veil').spaces.find((s) => s.id === g.id).membersPost, false);
  ops.edit('@ana.veil', { sid: g.id, membersPost: true });
  post(ops, '@bo.veil', g.id);
  const { space: ch } = ops.create('@ana.veil', { kind: 'channel', visibility: 'public', name: 'News', handle: 'rstnews2' });
  assert.equal(ch.membersPost, undefined);
  assert.throws(() => ops.edit('@ana.veil', { sid: ch.id, membersPost: false }), /large groups/);
  store.close();
});
