// public/e2ee-worker.js run in Node with a stand-in worker global: key messages apply in order,
// a bad key costs only its own message, and a frame that can't be encrypted is dropped without
// ending the outgoing stream.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { importMediaKey, encryptFrame } from '../shared/frame-crypto.js';

async function loadWorker(t) {
  const src = (await readFile(new URL('../public/e2ee-worker.js', import.meta.url), 'utf8'))
    .replace("'/shared/frame-crypto.js'", `'${new URL('../shared/frame-crypto.js', import.meta.url).href}'`);
  const dir = await mkdtemp(join(tmpdir(), 'e2ee-worker-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'worker.mjs');
  await writeFile(file, src);
  const self = { postMessage() {} };
  globalThis.self = self;
  const realInterval = globalThis.setInterval;
  globalThis.setInterval = (fn, ms) => realInterval(fn, ms).unref();
  try { await import(pathToFileURL(file).href); } finally { globalThis.setInterval = realInterval; }
  return self;
}

const settle = () => new Promise((r) => setTimeout(r, 50));

/** Runs frames through the worker's pipe for one direction and returns what came out. */
async function run(self, opts, frames) {
  const out = [];
  const readable = new ReadableStream({ start(c) { for (const f of frames) c.enqueue(f); c.close(); } });
  const done = new Promise((resolve) => {
    const writable = new WritableStream({ write(f) { out.push(f); }, close: resolve, abort: resolve });
    self.onmessage({ data: { type: 'stream', readable, writable, ...opts } });
  });
  await Promise.race([done, settle().then(settle)]);
  return out;
}

test('a drop-peer sent right after a recv-key is not undone by the slower key import', async (t) => {
  const self = await loadWorker(t);
  const raw = randomBytes(32);
  const key = await importMediaKey(raw);
  const peer = '@ana.veil#0123456789abcdef';
  self.onmessage({ data: { type: 'recv-key', peer, kid: 1, key: raw } });
  self.onmessage({ data: { type: 'drop-peer', peer } });
  await settle();
  const enc = await encryptFrame(key, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer, 1, 1);
  const out = await run(self, { dir: 'recv', kind: 'audio', peer }, [{ data: enc, type: undefined }]);
  assert.equal(out.length, 0, 'the dropped peer key must not decrypt frames');
});

test('a bad key is refused alone; the stream keeps going and frames are never sent in the clear', async (t) => {
  const self = await loadWorker(t);
  const failures = [];
  const onRej = (e) => failures.push(e);
  process.on('unhandledRejection', onRej);
  t.after(() => process.off('unhandledRejection', onRej));
  self.onmessage({ data: { type: 'send-key', kid: 1, key: new Uint8Array(3) } }); // wrong length
  await settle();
  assert.deepEqual(failures, [], 'no unhandled rejection from a bad key');
  const out = await run(self, { dir: 'send', kind: 'audio', peer: 'x' }, [{ data: new Uint8Array([9, 9, 9]).buffer, type: undefined }]);
  assert.equal(out.length, 0, 'no key: dropped, not sent in the clear');
  // a good key afterwards still works
  self.onmessage({ data: { type: 'send-key', kid: 2, key: randomBytes(32) } });
  await settle();
  const sent = await run(self, { dir: 'send', kind: 'audio', peer: 'x' }, [{ data: new Uint8Array([1, 2, 3]).buffer, type: undefined }]);
  assert.equal(sent.length, 1);
  assert.notDeepEqual(new Uint8Array(sent[0].data), new Uint8Array([1, 2, 3]));
});
