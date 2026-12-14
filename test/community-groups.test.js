// The linked-groups list in the announcement channel's tools (public/community-groups.js), run
// against the real space operations with a minimal stand-in for the DOM.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../server/store.js';
import { createSpaces } from '../server/spaces.js';
import { TIERS } from '../shared/tiers.js';
import { communityGroups } from '../public/community-groups.js';

class El {
  constructor(tag, cls = '', text = '') { this.tag = tag; this.cls = cls; this.own = text; this.children = []; this.parent = null; this.disabled = false; }
  append(...c) { for (const x of c) x.parent = this; this.children.push(...c); }
  remove() { this.parent.children = this.parent.children.filter((x) => x !== this); }
  get childElementCount() { return this.children.length; }
  get textContent() { return [this.own, ...this.children.map((c) => c.textContent)].filter(Boolean).join(' '); }
}
const el = (tag, cls, text) => new El(tag, cls, text);
const btn = (cls, text, onclick) => Object.assign(el('button', cls, text), { onclick });
const settle = () => new Promise((r) => setImmediate(r));

function setup() {
  const spaces = createSpaces({ store: openStore(null), secret: 's', entitlements: () => TIERS.free });
  const { ops } = spaces;
  const sid = ops.create('@ann.veil', { kind: 'channel', visibility: 'public', name: 'News', handle: '+news.veil' }).space.id;
  const group = ops.create('@ann.veil', { kind: 'group', visibility: 'private', name: 'Talk' }).space.id;
  const { community } = ops.community_create('@ann.veil', { name: 'Club', announce: sid });
  ops.community_link('@ann.veil', { id: community.id, sid: group });
  const request = async (msg) => spaces.ws('@ann.veil', msg);
  const toasts = [];
  const list = (over = {}) => communityGroups({ id: community.id, el, btn, request, toast: (t) => toasts.push(t), nameOf: () => 'Talk', ...over });
  return { ops, group, community, request, toasts, list };
}

test('community groups: listed by name and removed on request', async () => {
  const { ops, community, list } = setup();
  const ul = list();
  await settle();
  assert.equal(ul.textContent, 'Talk Remove');
  await ul.children[0].children[1].onclick();
  assert.deepEqual(ops.community_get('@ann.veil', { id: community.id }).community.groups, []);
  assert.equal(ul.textContent, 'No linked groups.');
});

test('community groups: a group without a known name shows its id', async () => {
  const { group, list } = setup();
  const ul = list({ nameOf: () => undefined });
  await settle();
  assert.equal(ul.textContent, `${group} Remove`);
});

test('community groups: a refused removal or load is reported', async () => {
  const { toasts, request, list } = setup();
  const ul = list({ request: async (msg) => { if (msg.type === 'space_community_unlink') throw new Error('not allowed'); return request(msg); } });
  await settle();
  const remove = ul.children[0].children[1];
  await remove.onclick();
  assert.deepEqual(toasts, ['not allowed']);
  assert.equal(remove.disabled, false);
  assert.equal(ul.textContent, 'Talk Remove');

  const failed = list({ request: async () => { throw new Error('unknown community'); } });
  await settle();
  assert.equal(failed.textContent, 'unknown community');
});
