import test from 'node:test';
import assert from 'node:assert/strict';
import { contactNumber, contactNumbers, chunks, CONTACT_MATCH_MAX } from '../shared/parity.js';

test('contact numbers: international forms as written', () => {
  assert.equal(contactNumber('+1 (555) 123-4567', '+1'), '+15551234567');
  assert.equal(contactNumber('0044 7700 900123', '+1'), '+447700900123');
  assert.equal(contactNumber('011 44 7700 900123', '+1'), '+447700900123');
  assert.equal(contactNumber('+44 (0) 7700 900123', '+1'), '+447700900123');
});

test('contact numbers: national forms take the default country', () => {
  assert.equal(contactNumber('555-123-4567', '+1'), '+15551234567');
  assert.equal(contactNumber('1 555 123 4567', '+1'), '+15551234567');
  assert.equal(contactNumber('07700 900123', '+44'), '+447700900123');
  assert.equal(contactNumber('8 (916) 123-45-67', '+7'), '+79161234567');
  assert.equal(contactNumber('916 123 45 67', '+7'), '+79161234567');
});

test('contact numbers: short codes, junk and bad defaults are dropped', () => {
  assert.equal(contactNumber('911', '+1'), null);
  assert.equal(contactNumber('*123#', '+1'), null);
  assert.equal(contactNumber('', '+1'), null);
  assert.equal(contactNumber('555 123 4567', 'nope'), null);
  assert.equal(contactNumber('+0 555 123 4567', '+1'), null);
});

test('contact book: deduplicated, names kept on the device side only, capped', () => {
  const book = [
    { name: ['Ana'], tel: ['+1 555 123 4567', '(555) 123-4567'] },
    { name: ['Ana again'], tel: ['555.123.4567'] },
    { name: 'Boris\u0007', tel: '8 916 123 45 67' },
    { name: [], tel: ['911'] },
    null,
    { tel: 'not a number' },
  ];
  // under +1 a national number must have 10 digits, so Boris's Russian one isn't guessed at
  assert.deepEqual(contactNumbers(book, '+1'), [{ number: '+15551234567', name: 'Ana' }]);
  // under +7 the national (555) 123-4567 is read as a Russian number: a second, separate candidate
  assert.deepEqual(contactNumbers(book, '+7'), [
    { number: '+15551234567', name: 'Ana' }, { number: '+75551234567', name: 'Ana' }, { number: '+79161234567', name: 'Boris' },
  ]);
  const many = Array.from({ length: 500 }, (_, i) => ({ name: `P${i}`, tel: `+1555${String(1000000 + i)}` }));
  assert.equal(contactNumbers(many, '+1').length, CONTACT_MATCH_MAX);
  assert.equal(CONTACT_MATCH_MAX, 200); // the relay's daily lookup allowance
});

test('lookups go out in batches the relay accepts', () => {
  assert.deepEqual(chunks([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunks([], 50), []);
  assert.equal(chunks(Array.from({ length: 200 }), 50).length, 4);
});
