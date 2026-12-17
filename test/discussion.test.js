import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolsTitle, offersComments, openDiscussion, groupPicker } from '../public/discussion.js';

function run({ joined = [], after = joined }) {
  const calls = [];
  let mine = joined;
  return openDiscussion({
    sid: 'g1',
    isMember: (sid) => mine.includes(sid),
    refresh: async () => { calls.push('refresh'); mine = after; },
    open: async (sid) => { calls.push(`open ${sid}`); },
    toast: (m) => calls.push(m),
  }).then(() => calls);
}

test('comments open for a member of the group', async () => {
  assert.deepEqual(await run({ joined: ['g1'] }), ['open g1']);
});

test('comments open for someone who joined since the list was loaded', async () => {
  assert.deepEqual(await run({ after: ['g1'] }), ['refresh', 'open g1']);
});

test('a reader outside the group is told why, and the channel stays on screen', async () => {
  const calls = await run({});
  assert.equal(calls.length, 2);
  assert.match(calls[1], /private group.*invite/);
});

test('a group is offered comments only to clear an old link', () => {
  assert.equal(offersComments({ kind: 'channel' }), true);
  assert.equal(offersComments({ kind: 'group' }), false);
  assert.equal(offersComments({ kind: 'group', discussion: 'g2' }), true);
  assert.equal(toolsTitle('group'), 'Group tools');
  assert.equal(toolsTitle('channel'), 'Channel tools');
});

const el = (tag, cls, text = '') => ({ tag, cls, text, value: '', children: [], append(c) { this.children.push(c); } });
const choices = (select) => select.children.map((o) => [o.value, o.text]);
const group = (id, role, name = 'Talk') => ({ id, role, name, kind: 'group', members: 2 });

test('group picker: offers only the large groups this account manages, by name', () => {
  const select = groupPicker({ el, none: 'No comments', spaces: [group('g1', 'owner'), group('g2', 'admin', 'Club'), group('g3', 'member'), { id: 'c1', role: 'owner', kind: 'channel', name: 'News' }] });
  assert.equal(select.tag, 'select');
  assert.equal(select.value, '');
  assert.deepEqual(choices(select), [['', 'No comments'], ['g1', 'Talk'], ['g2', 'Club']]);
});

test('group picker: groups with the same name can be told apart', () => {
  const labels = choices(groupPicker({ el, none: 'None', spaces: [group('gaaaa1111', 'owner'), group('gbbbb2222', 'owner')] })).slice(1).map((c) => c[1]);
  assert.deepEqual(labels, ['Talk (2 members, 1111)', 'Talk (2 members, 2222)']);
});

test('group picker: the linked group stays selected even if this account does not manage it', () => {
  const joined = groupPicker({ el, none: 'None', current: 'g3', spaces: [group('g3', 'member', 'Readers')] });
  assert.equal(joined.value, 'g3');
  assert.deepEqual(choices(joined), [['', 'None'], ['g3', 'Readers']]);
  const outside = groupPicker({ el, none: 'None', current: 'g9', spaces: [] });
  assert.equal(outside.value, 'g9');
  assert.equal(outside.children.length, 2);
});
