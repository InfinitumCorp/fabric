import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createModelProxy, readUpTo } from '../server/models.js';
import { ASSISTANT_MODEL } from '../shared/models.js';

test('readUpTo stops pulling a body once it has enough', async () => {
  let pulled = 0;
  const body = Readable.from((function* () { for (let i = 0; i < 10_000; i++) { pulled++; yield Buffer.alloc(1024, 1); } })());
  const buf = await readUpTo(body, 2048);
  assert.equal(buf.length, 2048);
  assert.ok(pulled < 20, `pulled ${pulled} chunks for 2 KB`);
});

test('a range answer much larger than asked is not buffered whole', async (t) => {
  // first allowed model file, whatever the catalogue holds today
  const model = [ASSISTANT_MODEL, 'config.json'];
  const [id, file] = model;
  let pulled = 0;
  const fetchImpl = async () => ({
    status: 206, ok: true,
    headers: { get: (k) => (k === 'content-range' ? 'bytes 0-0/999999999' : null) },
    body: Readable.from((function* () { for (let i = 0; i < 50_000; i++) { pulled++; yield Buffer.alloc(1024, 7); } })()),
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'models-'));
  const proxy = createModelProxy({ source: 'https://example.invalid', dir, pins: null, fetchImpl });
  const server = http.createServer((req, res) => { proxy.handle(req, res, new URL(req.url, 'http://x'), '1.2.3.4'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const res = await fetch(`http://127.0.0.1:${server.address().port}/models/${id}/resolve/main/${file}`, { headers: { range: 'bytes=0-0' } });
  assert.equal(res.status, 206);
  assert.equal((await res.arrayBuffer()).byteLength, 1);
  assert.ok(pulled < 20, `pulled ${pulled} KB for a 1-byte range`);
});
