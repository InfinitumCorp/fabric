// RegExp#test stringifies its argument, so a one-element array passed id checks and was kept as an
// array (a planted group could then never be updated or left). Every id must be a string.
import test from 'node:test';
import assert from 'node:assert/strict';
import { callbackOf } from '../shared/bots.js';
import { groupOf } from '../shared/chat.js';
import { parseCallSignal } from '../shared/callproto.js';
import { isPhoneBox } from '../shared/sealbox.js';

test('ids given as one-element arrays are refused', () => {
  assert.equal(callbackOf({ kind: 'bot_cb', qid: ['abcdefgh'], target: 'abcdefgh12', data: 'x' }), null);
  assert.equal(callbackOf({ kind: 'bot_cb', qid: 'abcdefgh', target: ['abcdefgh12'], data: 'x' }), null);
  assert.deepEqual(callbackOf({ kind: 'bot_cb', qid: 'abcdefgh', target: 'abcdefgh12', data: 'x' }), { qid: 'abcdefgh', target: 'abcdefgh12', data: 'x' });
  assert.equal(groupOf({ group: { id: ['abcdefghijkl'], members: ['@aa.veil', '@bb.veil'] } }), null);
  assert.equal(groupOf({ group: { id: 'abcdefghijkl', members: ['@aa.veil', '@bb.veil'] } }).id, 'abcdefghijkl');
  assert.throws(() => parseCallSignal({ kind: 'call', op: 'hangup', id: ['abcdefgh'] }), /bad call id/);
  assert.equal(parseCallSignal({ kind: 'call', op: 'hangup', id: 'abcdefgh' }).id, 'abcdefgh');
  assert.throws(() => parseCallSignal({ kind: 'call', op: 'roster', id: 'abcdefgh', sfu: ['abcdefghabcdefgh'], members: [] }), /bad room/);
  assert.throws(() => parseCallSignal({ kind: 'call', op: 'key', id: 'abcdefgh', key: ['A'.repeat(43)] }), /bad media key/);
  assert.equal(isPhoneBox({ v: 1, ek: null, iv: 'x', ct: 'x', wraps: [{ id: ['aaaaaaaaaaaaaaaa'], iv: 'x', ct: 'x' }] }), false);
});
