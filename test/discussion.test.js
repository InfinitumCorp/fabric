import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolsTitle, offersComments, openDiscussion } from '../public/discussion.js';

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
