// Request bodies are decoded as a whole, so a UTF-8 character split across chunks survives.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { readBody, parseJson } from '../server/body.js';

test('readBody: multi-byte characters split across chunks; the cap counts bytes', async () => {
  const text = JSON.stringify({ text: 'Привет 👋 東京' });
  const bytes = Buffer.from(text);
  const chunks = [...bytes].map((b) => Buffer.from([b])); // one byte per chunk: every character is split
  assert.equal(await readBody(Readable.from(chunks), bytes.length), text);
  await assert.rejects(readBody(Readable.from(chunks), bytes.length - 1), (e) => e.status === 413);
  await assert.rejects(readBody(Readable.from(chunks), 4, () => new Error('custom')), /custom/);
  assert.equal(await readBody(Readable.from([]), 10), '');
});

test('parseJson: keys JavaScript calls on conversion are dropped, everything else is JSON.parse', () => {
  const v = parseJson('{"a": {"toString": 1, "valueOf": 2, "toJSON": 3, "b": [{"toString": "x"}]}, "toString": {}, "n": 1}');
  assert.deepEqual(v, { a: { b: [{}] }, n: 1 });
  assert.equal(String(v.a), '[object Object]', 'no longer throws');
  assert.ok(Number.isNaN(Number(v.a)));
  assert.equal([v.a.b[0]].join(), '[object Object]');
  assert.deepEqual(parseJson('{"__proto__": {"x": 1}}').x, undefined, 'no prototype pollution either (as JSON.parse)');
  assert.deepEqual(parseJson('[1, "two", null]'), [1, 'two', null]);
  assert.throws(() => parseJson('{bad'), SyntaxError);
  assert.throws(() => String(JSON.parse('{"toString": 1}')), TypeError, 'what plain JSON.parse leaves behind');
});
