import test from 'node:test';
import assert from 'node:assert/strict';
import { Buckets } from '../server/limits.js';

test('Buckets: burst, retry-after seconds, and refill', () => {
  let now = 1_000_000;
  const b = new Buckets(3, 1, { now: () => now });
  assert.equal(b.take('k'), 0);
  assert.equal(b.take('k', 2), 0);
  assert.equal(b.take('k'), 1, 'empty bucket: one second until a token');
  assert.equal(b.take('k', 3), 3, 'cost above what is available waits for the shortfall');
  now += 1500;
  assert.equal(b.take('k'), 0, 'refilled one token');
  assert.equal(b.take('k'), 1);
  now += 3_600_000;
  assert.equal(b.take('k', 3), 0, 'refill is capped at capacity');
  assert.equal(b.take('k'), 1);
});

test('Buckets: keys are independent', () => {
  const b = new Buckets(1, 0.001, { now: () => 0 });
  assert.equal(b.take('a'), 0);
  assert.ok(b.take('a') > 0);
  assert.equal(b.take('b'), 0);
});

test('Buckets: sweep drops only fully refilled buckets', () => {
  let now = 0;
  const b = new Buckets(2, 1, { now: () => now });
  b.take('full'); b.take('drained', 2);
  now += 1000; // full: 2/2 again; drained: 1/2
  b.sweep();
  assert.equal(b.map.has('full'), false);
  assert.equal(b.map.has('drained'), true);
  now += 1000;
  b.sweep();
  assert.equal(b.map.size, 0);
});

test('Buckets: a clock stepped backwards neither refills nor drains the bucket', () => {
  let now = 10_000;
  const b = new Buckets(2, 1, { now: () => now });
  assert.equal(b.take('k', 2), 0);
  now -= 5000; // NTP step back
  assert.equal(b.take('k'), 1, 'no refill from a negative interval');
  assert.equal(b.map.get('k').tokens, 0, 'tokens are not driven negative');
  now += 5000 + 1000; // one second past the original take
  assert.equal(b.take('k'), 0);
});
