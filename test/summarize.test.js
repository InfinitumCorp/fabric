import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize } from '../shared/summarize.js';

test('summarize ignores messages whose text is not a string', () => {
  const out = summarize([{ from: 'a', text: 42 }, null, { from: 'b' }, { from: 'c', text: 'Deploy the relay tonight' }], { me: 'x' });
  assert.equal(out[0], '1 message.');
  assert.ok(out.some((l) => l.startsWith('c: Deploy')));
});

test('summarize clips long messages without splitting an emoji', () => {
  const text = 'a'.repeat(136) + '😀😀😀😀😀';
  const out = summarize([{ from: 'a', text }], { me: 'x' });
  const line = out.find((l) => l.startsWith('a: '));
  assert.ok(line.endsWith('…'));
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(line), 'no lone high surrogate');
  assert.ok(!/(?<![\ud800-\udbff])[\udc00-\udfff]/.test(line), 'no lone low surrogate');
});

test('summarize reports an empty thread', () => {
  assert.deepEqual(summarize([{ from: 'a', text: '  ' }]), ['No messages to summarize yet.']);
});
