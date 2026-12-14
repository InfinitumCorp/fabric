// The web client's files: revalidated with an ETag, gzipped for clients that take it.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createStatic, takesGzip } from '../server/static.js';
import { createRelay } from '../server/relay.js';

/** A request that leaves the body as the server sent it (fetch would unzip it). */
const get = (url, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
  http.request(url, { method, headers }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    res.on('error', reject);
  }).on('error', reject).end();
});

test('takesGzip: listed and not refused', () => {
  assert.equal(takesGzip('gzip, deflate, br'), true);
  assert.equal(takesGzip('br;q=1.0, GZIP;q=0.5'), true);
  assert.equal(takesGzip('gzip;q=0'), false);
  assert.equal(takesGzip('br, x-gzip-not'), false);
  assert.equal(takesGzip(undefined), false);
});

test('relay: client files are gzipped, revalidated by ETag, and keep the security headers', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-static-'));
  const relay = await createRelay({ port: 0, dataFile: path.join(dir, 'fabric.db'), log: () => {} });
  t.after(async () => { await relay.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${relay.port}/app.js`;
  const source = fs.readFileSync(new URL('../public/app.js', import.meta.url));

  const plain = await get(url);
  assert.equal(plain.status, 200);
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.equal(plain.headers['content-type'], 'text/javascript; charset=utf-8');
  assert.equal(plain.headers['cache-control'], 'no-cache');
  assert.equal(Number(plain.headers['content-length']), source.length);
  assert.deepEqual(plain.body, source);
  assert.match(plain.headers['content-security-policy'], /default-src 'self'/);

  const zipped = await get(url, { 'accept-encoding': 'gzip' });
  assert.equal(zipped.headers['content-encoding'], 'gzip');
  assert.equal(zipped.headers.vary, 'accept-encoding');
  assert.ok(zipped.body.length < source.length / 2);
  assert.deepEqual(gunzipSync(zipped.body), source);

  const again = await get(url, { 'if-none-match': plain.headers.etag, 'accept-encoding': 'gzip' });
  assert.equal(again.status, 304);
  assert.equal(again.body.length, 0);
  assert.equal((await get(url, { 'if-none-match': 'W/"something-else"' })).status, 200);

  const head = await get(url, {}, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal(Number(head.headers['content-length']), source.length);

  // the sign-in callback's address carries a one-time code, so nothing about it is stored
  const callback = await get(`http://127.0.0.1:${relay.port}/cid-callback.html?code=x&state=y`);
  assert.equal(callback.status, 200);
  assert.equal(callback.headers['cache-control'], 'no-store');
  assert.equal(callback.headers.etag, undefined);
});

test('a changed file gets a new ETag and the new bytes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-static-'));
  const file = path.join(dir, 'a.js');
  const serve = createStatic();
  const server = http.createServer((req, res) => { serve(req, res, file, 'text/javascript').catch(() => { res.writeHead(500); res.end(); }); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${server.address().port}/`;

  fs.writeFileSync(file, 'one');
  const first = await get(url, { 'accept-encoding': 'gzip' });
  assert.equal(String(first.body), 'one');
  assert.equal(first.headers['content-encoding'], undefined, 'too small to gzip');

  fs.writeFileSync(file, 'second');
  const second = await get(url, { 'if-none-match': first.headers.etag });
  assert.equal(second.status, 200);
  assert.equal(String(second.body), 'second');
  assert.notEqual(second.headers.etag, first.headers.etag);
});

test('relay: vendor scripts are gzipped and tagged too, and noble imports stay rewritten', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-static-'));
  const relay = await createRelay({ port: 0, dataFile: path.join(dir, 'fabric.db'), log: () => {} });
  t.after(async () => { await relay.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${relay.port}`;

  for (const p of ['/vendor/jsqr.js', '/vendor/noble/post-quantum/ml-kem.js']) {
    const plain = await get(base + p);
    assert.equal(plain.status, 200, p);
    assert.equal(plain.headers['cache-control'], 'max-age=3600', p);
    assert.equal(Number(plain.headers['content-length']), plain.body.length, p);

    const zipped = await get(base + p, { 'accept-encoding': 'gzip' });
    assert.equal(zipped.headers['content-encoding'], 'gzip', p);
    assert.deepEqual(gunzipSync(zipped.body), plain.body, p);

    const again = await get(base + p, { 'if-none-match': zipped.headers.etag });
    assert.equal(again.status, 304, p);
    assert.equal(again.headers['cache-control'], 'max-age=3600', p);
  }
  const noble = String((await get(`${base}/vendor/noble/post-quantum/ml-kem.js`)).body);
  assert.match(noble, /['"]\/vendor\/noble\/(hashes|curves)\//);
  assert.doesNotMatch(noble, /\b(from|import)\s*\(?\s*['"]@noble\//);
});
