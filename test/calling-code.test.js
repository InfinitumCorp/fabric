import test from 'node:test';
import assert from 'node:assert/strict';
import { callingCode, CALLING_CODE_RE } from '../shared/calling-code.js';

test('callingCode resolves 1-, 2- and 3-digit codes', () => {
  assert.equal(callingCode('+14155550123'), '+1');
  assert.equal(callingCode('+79161234567'), '+7');
  assert.equal(callingCode('+447700900123'), '+44');
  assert.equal(callingCode('+81312345678'), '+81');
  assert.equal(callingCode('+353871234567'), '+353');
  assert.equal(callingCode('+971501234567'), '+971');
});

test('callingCode rejects non-E.164 input', () => {
  for (const v of ['447700900123', '+0447700900', '+44 7700 900123', '+12345', '+1234567890123456', '', null, undefined, 42]) {
    assert.equal(callingCode(v), null, String(v));
  }
});

test('callingCode accepts the 7- and 15-digit boundaries', () => {
  assert.equal(callingCode('+1234567'), '+1');
  assert.equal(callingCode('+123456789012345'), '+1');
  assert.equal(callingCode('+1234567890123456'), null);
});

test('CALLING_CODE_RE matches only bare codes', () => {
  for (const ok of ['+1', '+44', '+353']) assert.ok(CALLING_CODE_RE.test(ok), ok);
  for (const bad of ['+0', '+1234', '44', '+', '+4 4']) assert.ok(!CALLING_CODE_RE.test(bad), bad);
});
