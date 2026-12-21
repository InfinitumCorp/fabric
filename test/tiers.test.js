import test from 'node:test';
import assert from 'node:assert/strict';
import { TIERS, TIER_IDS, MAX_UPLOAD_BYTES, tierOf, compareRows } from '../shared/tiers.js';

test('tierOf returns known tiers and falls back to free', () => {
  assert.equal(tierOf('plus'), TIERS.plus);
  assert.equal(tierOf('free'), TIERS.free);
  for (const v of ['constructor', '__proto__', 'toString', 'PLUS', '', null, undefined, 5, {}]) {
    assert.equal(tierOf(v), TIERS.free, String(v));
  }
});

test('tier table is consistent', () => {
  assert.deepEqual(TIER_IDS, ['free', 'plus']);
  for (const id of TIER_IDS) assert.equal(TIERS[id].id, id);
  assert.equal(MAX_UPLOAD_BYTES, TIERS.plus.uploadBytes);
  assert.ok(TIERS.plus.storageBytes > TIERS.free.storageBytes);
});

test('compareRows formats values and honours a custom byte formatter', () => {
  const rows = compareRows();
  assert.ok(rows.every((r) => r.length === 3));
  assert.deepEqual(rows[0], ['Post size in large groups and channels', '1 MB', '8 MB']);
  assert.deepEqual(rows[1].slice(1), ['1 GB', '20 GB']);
  assert.deepEqual(rows[3].slice(1), ['1,000', '20,000']);
  assert.deepEqual(compareRows((n) => `${n}B`)[0].slice(1), ['1048576B', '8388608B']);
});
