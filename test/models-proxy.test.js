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

test('a cache write error (full disk) fails that download, not the relay', async (t) => {
  const [id, file] = [ASSISTANT_MODEL, 'config.json'];
  const fetchImpl = async () => ({
    status: 200, ok: true,
    headers: { get: (k) => (k === 'content-length' ? '4096' : null) },
    body: Readable.from((function* () { for (let i = 0; i < 4; i++) yield Buffer.alloc(1024, 7); })()),
  });
  const realCreate = fs.createWriteStream;
  fs.createWriteStream = (p) => {
    const w = realCreate(p);
    const full = () => Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    w._write = (chunk, enc, cb) => cb(full());
    w._writev = (chunks, cb) => cb(full());
    return w;
  };
  const crashes = [];
  const onUncaught = (e) => crashes.push(e);
  process.on('uncaughtException', onUncaught);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'models-'));
  const logs = [];
  const proxy = createModelProxy({ source: 'https://example.invalid', dir, pins: null, fetchImpl, log: (m) => logs.push(m) });
  const server = http.createServer((req, res) => { proxy.handle(req, res, new URL(req.url, 'http://x'), '1.2.3.4'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { fs.createWriteStream = realCreate; process.off('uncaughtException', onUncaught); server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const res = await fetch(`http://127.0.0.1:${server.address().port}/models/${id}/resolve/main/${file}`).catch(() => null);
  if (res) await res.arrayBuffer().catch(() => {});
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(crashes.map((e) => e.message), []);
  assert.ok(!fs.existsSync(path.join(dir, id, file)), 'nothing cached');
  assert.ok(logs.some((m) => /ENOSPC/.test(m)), logs.join('\n'));
});

test('uncached downloads are capped across all addresses', async (t) => {
  const [id, file] = [ASSISTANT_MODEL, 'config.json'];
  const release = [];
  const fetchImpl = () => new Promise((resolve) => release.push(() => resolve({ status: 404, ok: false, headers: { get: () => null }, body: null })));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'models-'));
  const proxy = createModelProxy({ source: 'https://example.invalid', dir, pins: null, fetchImpl });
  let n = 0;
  const server = http.createServer((req, res) => { proxy.handle(req, res, new URL(req.url, 'http://x'), `10.0.0.${++n}`); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${server.address().port}/models/${id}/resolve/main/${file}`;
  const first = Array.from({ length: 12 }, () => fetch(url));
  while (release.length < 12) await new Promise((r) => setTimeout(r, 10));
  assert.equal((await fetch(url)).status, 503, 'the 13th address waits');
  release.forEach((go) => go());
  assert.deepEqual((await Promise.all(first)).map((r) => r.status), Array(12).fill(404));
  const again = fetch(url); // the slots are free again
  while (release.length < 13) await new Promise((r) => setTimeout(r, 10));
  release[12]();
  assert.equal((await again).status, 404);
});

test('an encoded answer from the source is refused and not cached, even with pins off', async (t) => {
  const [id, file] = [ASSISTANT_MODEL, 'config.json'];
  const fetchImpl = async () => ({
    status: 200, ok: true,
    headers: { get: (k) => (k === 'content-encoding' ? 'gzip' : null) },
    body: Readable.from([Buffer.from([0x1f, 0x8b, 8, 0, 0, 0])]),
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'models-'));
  const proxy = createModelProxy({ source: 'https://example.invalid', dir, pins: null, fetchImpl });
  const server = http.createServer((req, res) => { proxy.handle(req, res, new URL(req.url, 'http://x'), '1.2.3.4'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const res = await fetch(`http://127.0.0.1:${server.address().port}/models/${id}/resolve/main/${file}`);
  await res.arrayBuffer();
  assert.equal(res.status, 502);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!fs.existsSync(path.join(dir, id, file)), 'nothing cached');
});
