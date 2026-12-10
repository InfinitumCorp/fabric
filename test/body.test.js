// Request bodies are decoded as a whole, so a UTF-8 character split across chunks survives.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { readBody } from '../server/body.js';

test('readBody: multi-byte characters split across chunks; the cap counts bytes', async () => {
  const text = JSON.stringify({ text: 'Привет 👋 東京' });
  const bytes = Buffer.from(text);
  const chunks = [...bytes].map((b) => Buffer.from([b])); // one byte per chunk: every character is split
  assert.equal(await readBody(Readable.from(chunks), bytes.length), text);
  await assert.rejects(readBody(Readable.from(chunks), bytes.length - 1), (e) => e.status === 413);
  await assert.rejects(readBody(Readable.from(chunks), 4, () => new Error('custom')), /custom/);
  assert.equal(await readBody(Readable.from([]), 10), '');
});
