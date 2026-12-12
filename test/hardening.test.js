import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import WebSocket from 'ws';
import { createRelay } from '../server/relay.js';
import { openStore } from '../server/store.js';
import { Buckets, defaultLimits } from '../server/limits.js';
import { generateUserIdentity, generateSigningKey, ownershipProof } from '../shared/crypto.js';
import { SessionManager, emptyStore } from '../shared/session.js';
import { signDeviceList, newDeviceId, deviceAddr } from '../shared/devices.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-test-'));
const quiet = { log: () => {} };

function client(port, { origin } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, origin ? { origin } : {});
  const inbox = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    const i = waiters.findIndex((w) => w.pred(m));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(m); else inbox.push(m);
  });
  const next = (pred, ms = 3000) => {
    const i = inbox.findIndex(pred);
    if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      waiters.push({ pred, resolve });
      setTimeout(() => reject(new Error('timeout waiting for message')), ms);
    });
  };
  const none = async (pred, ms = 300) => {
    await new Promise((r) => setTimeout(r, ms));
    return !inbox.some(pred);
  };
  let ref = 0;
  const send = (o) => ws.send(JSON.stringify(o));
  const ask = async (o, type) => {
    const r = String(++ref);
    send({ ...o, ref: r });
    const m = await next((x) => x.ref === r && (x.type === type || x.type === 'error'));
    if (m.type === 'error') throw Object.assign(new Error(m.error), { msg: m });
    return m;
  };
  const opened = new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('unexpected-response', (_, res) => reject(Object.assign(new Error('rejected'), { status: res.statusCode }))); ws.once('error', () => {}); });
  return { ws, next, none, send, ask, opened, inbox, close: () => ws.close() };
}

async function account(handle) {
  const acct = await generateSigningKey();
  const dev = { id: newDeviceId(), keys: await generateUserIdentity() };
  const list = await signDeviceList(acct.privateJwk, {
    handle, version: 1, account: acct.publicJwk,
    devices: [{ id: dev.id, name: 'Dev', dh: dev.keys.dh.publicJwk, sig: dev.keys.sig.publicJwk, addedAt: 1 }],
  });
  return { handle, acct, dev, list, addr: deviceAddr(handle, dev.id) };
}

/** Register a device; optionally upload prekeys. Returns { c, sm }. */
async function signIn(port, a, { prekeys = true, store = a.store ??= emptyStore() } = {}) {
  const c = client(port);
  const hello = await c.next((m) => m.type === 'hello');
  c.send({ type: 'register', handle: a.handle, deviceId: a.dev.id, list: a.list, proof: await ownershipProof(a.dev.keys.dh.privateJwk, hello.relayKey, hello.nonce) });
  const res = await c.next((m) => m.type === 'registered' || m.type === 'error');
  assert.equal(res.type, 'registered', res.error);
  const sm = new SessionManager({
    handle: a.handle, deviceId: a.dev.id, identity: a.dev.keys, store,
    fetchBundle: async (addr) => (await c.ask({ type: 'bundle', addr }, 'bundle')).bundle,
  });
  const count = await c.next((m) => m.type === 'prekey_count');
  if (prekeys) {
    const up = await sm.maintainPreKeys(count.hasSpk ? count.count : 0, { forceSpk: !count.hasSpk });
    if (up) { c.send({ type: 'upload_prekeys', ...up }); await c.next((m) => m.type === 'prekey_count'); }
  }
  return { c, sm };
}

const pub = (a) => ({ dh: a.dev.keys.dh.publicJwk, sig: a.dev.keys.sig.publicJwk });

test('store: caps the bytes waiting for one device, and migrates older databases', async () => {
  const file = path.join(tmp(), 'fabric.db');
  let s = openStore(file);
  const env = (id, n) => ({ id, ct: 'x'.repeat(n) });
  const one = Buffer.byteLength(JSON.stringify(env('a1', 1000)));
  assert.equal(s.enqueue('@b.veil#1', env('a1', 1000), 100, { maxBytes: one * 2 }), 'queued');
  assert.equal(s.enqueue('@b.veil#1', env('a2', 1000), 100, { maxBytes: one * 2 }), 'queued');
  assert.equal(s.queueBytes('@b.veil#1'), one * 2);
  assert.equal(s.enqueue('@b.veil#1', env('a3', 1000), 100, { maxBytes: one * 2 }), 'full', 'over the byte cap');
  assert.equal(s.enqueue('@b.veil#1', env('a1', 1000), 100, { maxBytes: one * 2 }), 'duplicate', 'a resend still gets its ack when full');
  assert.equal(s.enqueue('@c.veil#1', env('a3', 1000), 100, { maxBytes: one * 2 }), 'queued', 'the cap is per device');
  s.ack('@b.veil#1', 'a1');
  assert.equal(s.enqueue('@b.veil#1', env('a3', 1000), 100, { maxBytes: one * 2 }), 'queued', 'room again after an ack');
  s.close();

  // a database from before the size column: the column is added and filled in on open
  const { DatabaseSync } = await import('node:sqlite');
  const old = path.join(tmp(), 'old.db');
  const db = new DatabaseSync(old);
  db.exec(`CREATE TABLE queue (seq INTEGER PRIMARY KEY AUTOINCREMENT, addr TEXT NOT NULL, id TEXT NOT NULL,
    envelope TEXT NOT NULL, queued_at INTEGER NOT NULL, UNIQUE (addr, id));`);
  db.prepare('INSERT INTO queue (addr, id, envelope, queued_at) VALUES (?, ?, ?, ?)').run('@b.veil#1', 'o1', JSON.stringify(env('o1', 500)), 1);
  db.close();
  s = openStore(old);
  assert.equal(s.queueBytes('@b.veil#1'), Buffer.byteLength(JSON.stringify(env('o1', 500))));
  assert.deepEqual(s.queued('@b.veil#1').map((e) => e.id), ['o1']);
  s.close();
});

test('store: committed to disk, survives reopen, dedupes and caps queues', () => {
  const file = path.join(tmp(), 'fabric.db');
  let s = openStore(file);
  const env = (id) => ({ id, from: '@a.veil', to: '@b.veil', ct: 'x' });
  assert.equal(s.enqueue('@b.veil#1', env('m1'), 2), 'queued');
  assert.equal(s.enqueue('@b.veil#1', env('m1'), 2), 'duplicate', 'a resend is stored once');
  assert.equal(s.enqueue('@b.veil#1', env('m2'), 2), 'queued');
  assert.equal(s.enqueue('@b.veil#1', env('m3'), 2), 'full');
  s.appendLedger({ kind: 'consent', handle: '@a.veil', consent: { usage: true } });
  s.close();

  s = openStore(file); // as after a crash or restart
  assert.deepEqual(s.queued('@b.veil#1').map((e) => e.id), ['m1', 'm2']);
  assert.equal(s.ack('@b.veil#1', 'm1'), 1);
  assert.deepEqual(s.queued('@b.veil#1').map((e) => e.id), ['m2']);
  assert.ok(s.verifyLedger());
  assert.equal(s.receipts('@a.veil').length, 1);

  assert.equal(s.expireQueues(Date.now() + 1), 1, 'old envelopes expire');
  assert.equal(s.queueCount('@b.veil#1'), 0);

  // a failed transaction leaves nothing behind
  assert.throws(() => s.tx(() => { s.setConsent('@c.veil', { usage: true }); throw new Error('boom'); }));
  assert.equal(s.getConsent('@c.veil'), null);
  s.close();
});

test('store: revenue-share counters are capped per day', () => {
  const s = openStore(null);
  const day1 = Date.UTC(2026, 10, 5, 12);
  assert.equal(s.bump('@a.veil', 'research', 2, 3, day1), 2);
  assert.equal(s.bump('@a.veil', 'research', 5, 3, day1), 1, 'only up to the cap');
  assert.equal(s.bump('@a.veil', 'research', 1, 3, day1), 0);
  assert.equal(s.bump('@a.veil', 'research', 1, 3, day1 + 86400_000), 1, 'next day counts again');
  assert.deepEqual(s.counters('@a.veil'), { research: 4 });
  s.close();
});

test('store: imports the old JSON state once, ledger intact', async () => {
  const dir = tmp();
  const legacy = path.join(dir, 'state-v3.json');
  const a = await account('@old.veil');
  const s0 = openStore(null);
  const e0 = s0.appendLedger({ kind: 'consent', handle: a.handle, consent: { usage: true } });
  fs.writeFileSync(legacy, JSON.stringify({
    directory: { [a.handle]: { account: a.acct.publicJwk, list: a.list } },
    prekeys: {}, queues: { [a.addr]: [{ id: 'q1', from: '@x.veil', ct: 'c' }] },
    consent: { [a.handle]: { usage: true } }, counters: { [a.handle]: { usage: 7 } }, balances: { [a.handle]: 3 },
    ledger: [(() => { const { hash, ...b } = e0; return { ...b, hash }; })()],
  }));
  const s = openStore(path.join(dir, 'fabric.db'), { importJson: legacy });
  assert.deepEqual(s.getList(a.handle), a.list);
  assert.equal(s.queueCount(a.addr), 1);
  assert.deepEqual(s.counters(a.handle), { usage: 7 });
  assert.equal(s.balance(a.handle), 3);
  assert.ok(s.verifyLedger(), 'same hashes after import');
  assert.ok(!fs.existsSync(legacy) && fs.existsSync(legacy + '.imported'));
  s.close(); s0.close();
});

test('delivery: stored until the device acknowledges it, across reconnects and restarts', async () => {
  const dataFile = path.join(tmp(), 'fabric.db');
  let relay = await createRelay({ port: 0, dataFile, ...quiet });
  const alice = await account('@alice.veil');
  const bob = await account('@bob.veil');
  const b1 = await signIn(relay.port, bob);
  const a1 = await signIn(relay.port, alice);

  const env = await a1.sm.encrypt(bob.addr, { kind: 'text', text: 'keep me' });
  a1.c.send({ type: 'send', envelope: env });
  assert.equal((await a1.c.next((m) => m.type === 'ack')).queued, false, 'delivered live');
  await b1.c.next((m) => m.type === 'deliver');
  // bob's socket dies before he saved and acknowledged it
  b1.c.ws.terminate();
  await new Promise((r) => setTimeout(r, 100));

  // the relay restarts too
  a1.c.close();
  await relay.close();
  relay = await createRelay({ port: 0, dataFile, ...quiet });

  const b2 = await signIn(relay.port, bob, { prekeys: false });
  const { envelope } = await b2.c.next((m) => m.type === 'deliver');
  assert.equal((await b2.sm.decrypt(envelope, pub(alice))).text, 'keep me');
  b2.c.send({ type: 'got', id: envelope.id });
  await new Promise((r) => setTimeout(r, 100));
  b2.c.close();

  const b3 = await signIn(relay.port, bob, { prekeys: false });
  assert.ok(await b3.c.none((m) => m.type === 'deliver'), 'not delivered again after the ack');
  b3.c.close();
  await relay.close();
});

test('limits: a clock stepped back does not drain a bucket', () => {
  let now = 1_000_000;
  const b = new Buckets(5, 1, { now: () => now });
  assert.equal(b.take('k'), 0);
  now -= 3_600_000; // clock set back an hour
  assert.equal(b.take('k'), 0, 'still has tokens after the clock moved back');
  for (let i = 0; i < 3; i++) assert.equal(b.take('k'), 0);
  assert.ok(b.take('k') > 0, 'burst cap still holds');
  now += 1000;
  assert.equal(b.take('k'), 0, 'refills from the new clock');
});

test('abuse limits', async (t) => {
  const limits = defaultLimits();
  limits.send = new Buckets(3, 0.001);
  limits.opkTarget = new Buckets(3, 0.001);
  const relay = await createRelay({ port: 0, dataFile: null, limits, ...quiet });
  t.after(() => relay.close());
  const target = await account('@target.veil');
  const t1 = await signIn(relay.port, target);
  const opksAtStart = relay.store.opkCount(target.addr);

  await t.test('one requester cannot drain one-time prekeys', async () => {
    const m = await account('@mallory.veil');
    const mc = await signIn(relay.port, m);
    const got = [];
    for (let i = 0; i < 6; i++) got.push((await mc.c.ask({ type: 'bundle', addr: target.addr }, 'bundle')).bundle.opk);
    assert.equal(got.filter(Boolean).length, 2, 'two per pair, then bundles without one');
    assert.ok(got.every((b, i) => (i < 2 ? b : b === null)));
    mc.c.close();
  });

  await t.test('many requesters together are capped per target', async () => {
    let handed = 0;
    for (let i = 0; i < 3; i++) {
      const s = await account(`@sybil${i}.veil`);
      const sc = await signIn(relay.port, s, { prekeys: false });
      if ((await sc.c.ask({ type: 'bundle', addr: target.addr }, 'bundle')).bundle.opk) handed++;
      sc.c.close();
    }
    assert.equal(handed, 1, 'target budget of 3 was already 2/3 used');
    assert.equal(relay.store.opkCount(target.addr), opksAtStart - 3);
  });

  const p = await account('@peer.veil');
  const pc = await signIn(relay.port, p);

  await t.test('a bundle without a one-time prekey still sets up a working session', async () => {
    const env = await pc.sm.encrypt(target.addr, { kind: 'text', text: 'no opk needed' });
    assert.equal(env.header.pre.opkId ?? null, null);
    assert.equal((await t1.sm.decrypt(env, pub(p))).text, 'no opk needed');
  });

  await t.test('sending is rate limited per device', async () => {
      const errs = [];
      for (let i = 0; i < 5; i++) {
        const e = await pc.sm.encrypt(target.addr, { kind: 'text', text: String(i) });
        pc.c.send({ type: 'send', envelope: e });
        const m = await pc.c.next((x) => (x.type === 'ack' || x.type === 'error') && (x.id === e.id || x.ref === e.id));
        if (m.type === 'error') errs.push(m);
      }
      assert.equal(errs.length, 2, 'bucket of 3: three go through, the rest are refused');
      assert.equal(errs[0].error, 'rate limited');
      assert.ok(errs[0].retryAfter > 0);
      assert.equal(errs[0].toDevice, target.dev.id, 'the client can mark that copy failed');
  });
  pc.c.close();

  await t.test('garbage does not take the relay down', async () => {
    const c = client(relay.port);
    await c.next((m) => m.type === 'hello');
    const junk = ['nope', '[]', 'null', '{"type":"register","list":{"payload":null}}', '{"type":"register","handle":"@x.veil","deviceId":"0123456789abcdef","list":{"payload":{"v":3,"handle":"@x.veil","account":{},"devices":[]}}}', '{"type":"bundle"}', '{"type":"send"}', '{"type":"lookup","handle":{"a":1}}', '{"type":"mailbox_send","to":{},"payload":1}'];
    for (const j of junk) c.ws.send(j);
    const replies = [];
    for (let i = 0; i < junk.length; i++) replies.push((await c.next((m) => m.type === 'error')).error);
    assert.ok(!replies.includes('internal error'), `typed input is rejected cleanly: ${replies}`);
    assert.equal((await fetch(`http://127.0.0.1:${relay.port}/api/health`)).status, 200);
    c.close();
  });
  t1.c.close();
});

test('operator endpoints and metadata', async (t) => {
  const operatorToken = 'op-' + 'x'.repeat(40);
  const relay = await createRelay({ port: 0, dataFile: null, operatorToken, ...quiet });
  t.after(() => relay.close());
  const base = `http://127.0.0.1:${relay.port}`;
  const a = await account('@earner.veil');
  const ac = await signIn(relay.port, a, { prekeys: false });
  ac.c.send({ type: 'consent', consent: { research: true } });
  await ac.c.next((m) => m.type === 'account');
  ac.c.send({ type: 'feature', feature: 'summary' });

  await t.test('settlement needs the operator token, even from localhost', async () => {
    const post = (headers = {}, body = '{"revenue":100}') => fetch(`${base}/api/economy/settle`, { method: 'POST', headers, body });
    assert.equal((await post()).status, 403);
    assert.equal((await post({ authorization: 'Bearer wrong' })).status, 403);
    const ok = await post({ authorization: `Bearer ${operatorToken}` });
    assert.equal(ok.status, 200);
    assert.deepEqual((await ok.json()).allocations, { [a.handle]: 7000 });
    assert.equal((await post({ authorization: `Bearer ${operatorToken}` }, '{bad')).status, 400);
    assert.equal((await post({ authorization: `Bearer ${operatorToken}` }, 'x'.repeat(20_000))).status, 413);
    for (const body of ['null', '[1]', '42']) {
      assert.equal((await post({ authorization: `Bearer ${operatorToken}` }, body)).status, 400, `${body} is not an object`);
      const g = await fetch(`${base}/api/plus/grants`, { method: 'POST', headers: { authorization: `Bearer ${operatorToken}` }, body });
      assert.equal(g.status, 400, `grants: ${body}`);
    }
  });

  await t.test('public endpoints show totals, not who earns what', async () => {
    const preview = await (await fetch(`${base}/api/economy/preview?revenue=100`)).json();
    assert.equal(preview.poolCents, 7000);
    assert.equal(preview.allocations, undefined);
    const ledger = await (await fetch(`${base}/api/ledger`)).json();
    assert.equal(ledger.valid, true);
    assert.equal(ledger.length, 2);
    assert.equal(ledger.entries, undefined, 'consent receipts name users');
    const op = await (await fetch(`${base}/api/ledger`, { headers: { authorization: `Bearer ${operatorToken}` } })).json();
    assert.equal(op.entries.length, 2);
  });

  await t.test('a user sees their own allocation over their socket', async () => {
    const p = await ac.c.ask({ type: 'preview', revenue: 100 }, 'preview');
    assert.equal(p.mineCents, 7000);
    assert.equal(p.allocations, undefined);
  });
  ac.c.close();
});

test('without a token, forwarded requests are never treated as local', async (t) => {
  const relay = await createRelay({ port: 0, dataFile: null, operatorToken: null, ...quiet });
  t.after(() => relay.close());
  const post = (headers) => fetch(`http://127.0.0.1:${relay.port}/api/economy/settle`, { method: 'POST', headers, body: '{"revenue":1}' });
  assert.equal((await post({ 'x-forwarded-for': '203.0.113.9' })).status, 403);
  assert.equal((await post({})).status, 200);
});

test('without a token, another website cannot act as the operator through a local browser', async (t) => {
  const relay = await createRelay({ port: 0, dataFile: null, operatorToken: null, ...quiet });
  t.after(() => relay.close());
  // http.request, not fetch: fetch does not let a caller set Host
  const settle = (headers) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: relay.port, path: '/api/economy/settle', method: 'POST', headers }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end('{"revenue":1}');
  });
  const host = `localhost:${relay.port}`;
  // CSRF: a "simple" cross-site POST needs no preflight
  assert.equal(await settle({ host, origin: 'https://evil.example', 'content-type': 'text/plain' }), 403);
  assert.equal(await settle({ host, origin: 'null' }), 403);
  assert.equal(await settle({ host, origin: 'http://localhost:1' }), 403);
  assert.equal(await settle({ host, 'sec-fetch-site': 'cross-site' }), 403);
  assert.equal(await settle({ host, 'sec-fetch-site': 'same-site' }), 403);
  // DNS rebinding: a foreign name that resolves to 127.0.0.1 is same-origin to the browser
  assert.equal(await settle({ host: `evil.example:${relay.port}`, origin: `http://evil.example:${relay.port}` }), 403);
  assert.equal(await settle({ host: 'localhost.evil.example' }), 403);
  // the machine itself: scripts, and the relay's own pages
  assert.equal(await settle({ host }), 200);
  assert.equal(await settle({ host: `[::1]:${relay.port}` }), 200);
  assert.equal(await settle({ host, origin: `http://${host}`, 'sec-fetch-site': 'same-origin' }), 200);
});

test('websocket origin check and connection limits', async (t) => {
  const limits = defaultLimits();
  limits.connectIp = new Buckets(3, 0.001); // the rejected origin never takes a token
  const relay = await createRelay({ port: 0, dataFile: null, limits, ...quiet });
  t.after(() => relay.close());
  const evil = client(relay.port, { origin: 'https://evil.example' });
  await assert.rejects(evil.opened, (e) => e.status === 403);
  const same = client(relay.port, { origin: `http://127.0.0.1:${relay.port}` });
  await same.opened;
  const extra = [client(relay.port), client(relay.port)];
  await Promise.all(extra.map((c) => c.opened));
  const over = client(relay.port);
  await assert.rejects(over.opened, (e) => e.status === 429);
  for (const c of [same, ...extra]) c.close();
});

test('rate-limited HTTP API', async (t) => {
  const limits = defaultLimits();
  limits.httpIp = new Buckets(3, 0.001);
  const relay = await createRelay({ port: 0, dataFile: null, limits, ...quiet });
  t.after(() => relay.close());
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await fetch(`http://127.0.0.1:${relay.port}/api/health`)).status);
  assert.deepEqual(codes, [200, 200, 200, 429, 429]);
  assert.equal((await fetch(`http://127.0.0.1:${relay.port}/`)).status, 200, 'static files are not limited');
});

let hasOpenssl = true;
try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch { hasOpenssl = false; }

test('TLS with HSTS', { skip: !hasOpenssl && 'openssl not installed' }, async (t) => {
  const dir = tmp();
  const cert = path.join(dir, 'cert.pem');
  const key = path.join(dir, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  const relay = await createRelay({ port: 0, dataFile: null, tls: { cert: fs.readFileSync(cert), key: fs.readFileSync(key) }, ...quiet });
  t.after(() => relay.close());
  const res = await new Promise((resolve, reject) => {
    https.get({ host: '127.0.0.1', port: relay.port, path: '/api/health', ca: fs.readFileSync(cert), servername: 'localhost' }, resolve).on('error', reject);
  });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['strict-transport-security'], /max-age=31536000/);
  res.resume();
  assert.ok(relay.url.startsWith('https://'));
});

test('relay: a malformed WebSocket frame closes that socket and leaves the relay up', async (t) => {
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {} });
  t.after(() => relay.close());
  const url = `ws://127.0.0.1:${relay.port}/ws`;
  const headers = { origin: `http://127.0.0.1:${relay.port}` };
  const bad = new WebSocket(url, { headers });
  await new Promise((r, j) => { bad.once('open', r); bad.once('error', j); });
  // a masked text frame (FIN, opcode 1) whose one byte is not UTF-8: the relay's parser rejects it
  const closed = new Promise((r) => bad.once('close', (code) => r(code)));
  bad.on('error', () => {});
  bad._socket.write(Buffer.from([0x81, 0x81, 0, 0, 0, 0, 0xff]));
  assert.equal(await closed, 1007);
  // the process is still serving
  const ok = new WebSocket(url, { headers });
  const hello = await new Promise((r, j) => { ok.once('message', (m) => r(JSON.parse(m))); ok.once('error', j); });
  assert.equal(hello.type, 'hello');
  ok.close();
});

test('relay: malformed %-escapes in a path are a client error, not a logged server error', async (t) => {
  const logs = [];
  const relay = await createRelay({ port: 0, dataFile: null, log: (m) => logs.push(m), bots: { stateDir: null } });
  t.after(() => relay.close());
  const base = `http://127.0.0.1:${relay.port}`;
  assert.equal((await fetch(`${base}/api/channels/%E0%A4`)).status, 400);
  const bot = await fetch(`${base}/bot%E0%A4:x/getMe`);
  assert.equal(bot.status, 401);
  assert.equal((await bot.json()).ok, false);
  assert.ok(!logs.some((m) => /URIError/.test(m)), logs.join('\n'));
});

test('operator report review: list and resolve over HTTP, operator only', async (t) => {
  const operatorToken = 'op-' + 'r'.repeat(40);
  const relay = await createRelay({ port: 0, dataFile: null, operatorToken, ...quiet });
  t.after(() => relay.close());
  const base = `http://127.0.0.1:${relay.port}`;
  const auth = { authorization: `Bearer ${operatorToken}` };
  const a = await account('@reporter.veil');
  const ac = await signIn(relay.port, a, { prekeys: false });
  const r = await ac.c.ask({ type: 'report', handle: '@spammer.veil', category: 'spam', note: 'links' }, 'report');
  assert.match(r.id, /^[A-Za-z0-9_-]{16}$/);
  ac.c.close();

  assert.equal((await fetch(`${base}/api/reports`)).status, 403);
  assert.equal((await fetch(`${base}/api/reports`, { headers: { authorization: 'Bearer nope' } })).status, 403);
  assert.equal((await fetch(`${base}/api/reports`, { method: 'POST', body: JSON.stringify({ id: r.id, resolution: 'dismissed' }) })).status, 403);

  const got = await fetch(`${base}/api/reports`, { headers: auth });
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('cache-control'), 'no-store');
  const list = await got.json();
  assert.equal(list.open, 1);
  assert.equal(list.reports[0].id, r.id);
  assert.equal(list.reports[0].reporter, '@reporter.veil');
  assert.equal(list.reports[0].target, '@spammer.veil');

  const post = (body) => fetch(`${base}/api/reports`, { method: 'POST', headers: auth, body });
  assert.equal((await post(JSON.stringify({ id: r.id, resolution: 'nuke' }))).status, 400);
  assert.equal((await post(JSON.stringify({ id: 'Z'.repeat(16), resolution: 'actioned' }))).status, 404);
  const done = await post(JSON.stringify({ id: r.id, resolution: 'actioned' }));
  assert.equal(done.status, 200);
  assert.equal((await done.json()).resolution, 'actioned');
  assert.equal((await (await fetch(`${base}/api/reports`, { headers: auth })).json()).open, 0);
  const all = await (await fetch(`${base}/api/reports?all=1`, { headers: auth })).json();
  assert.equal(all.reports[0].resolution, 'actioned');
  assert.equal((await fetch(`${base}/api/reports`, { method: 'DELETE', headers: auth })).status, 405);
});

test('operator suspension: signed-in devices are closed and sign-in is refused until lifted', async (t) => {
  const operatorToken = 'op-' + 's'.repeat(40);
  const relay = await createRelay({ port: 0, dataFile: null, operatorToken, ...quiet });
  t.after(() => relay.close());
  const base = `http://127.0.0.1:${relay.port}`;
  const auth = { authorization: `Bearer ${operatorToken}` };
  const post = (body, headers = auth) => fetch(`${base}/api/suspensions`, { method: 'POST', headers, body: JSON.stringify(body) });
  const a = await account('@spammer.veil');
  const { c } = await signIn(relay.port, a, { prekeys: false });
  const closed = new Promise((r) => c.ws.once('close', (code) => r(code)));

  assert.equal((await fetch(`${base}/api/suspensions`)).status, 403);
  assert.equal((await post({ handle: a.handle, action: 'suspend' }, {})).status, 403);
  assert.equal((await post({ handle: a.handle, action: 'ban' })).status, 400);
  assert.equal((await post({ handle: 'not a handle', action: 'suspend' })).status, 400);
  assert.equal((await post({ handle: a.handle, action: 'suspend', days: -3 })).status, 400);
  const res = await post({ handle: a.handle, action: 'suspend', reason: 'spam', days: 7 });
  assert.equal(res.status, 200);
  assert.ok((await res.json()).until > Date.now());
  assert.equal(await closed, 4003);

  const list = await fetch(`${base}/api/suspensions`, { headers: auth });
  assert.equal(list.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await list.json()).suspensions.map((s) => s.handle), [a.handle]);

  const again = client(relay.port);
  const hello = await again.next((m) => m.type === 'hello');
  again.send({ type: 'register', handle: a.handle, deviceId: a.dev.id, list: a.list, proof: await ownershipProof(a.dev.keys.dh.privateJwk, hello.relayKey, hello.nonce) });
  const refused = await again.next((m) => m.type === 'registered' || m.type === 'error');
  assert.equal(refused.type, 'error');
  assert.equal(refused.error, 'account suspended');
  assert.ok(refused.until > Date.now());
  again.close();

  // a wrong proof learns nothing about the suspension
  const stranger = client(relay.port);
  await stranger.next((m) => m.type === 'hello');
  stranger.send({ type: 'register', handle: a.handle, deviceId: a.dev.id, list: a.list, proof: 'AAAA' });
  assert.equal((await stranger.next((m) => m.type === 'error')).error, 'proof failed');
  stranger.close();

  assert.deepEqual(await (await post({ handle: a.handle, action: 'lift' })).json(), { handle: a.handle, lifted: true });
  const back = await signIn(relay.port, a, { prekeys: false });
  back.c.close();
  assert.equal((await fetch(`${base}/api/suspensions`, { method: 'DELETE', headers: auth })).status, 405);
});

test('operator suspension: a suspended account looks unknown to others (lookup, bundle, send, presence) until lifted', async (t) => {
  const operatorToken = 'op-' + 'h'.repeat(40);
  const relay = await createRelay({ port: 0, dataFile: null, operatorToken, ...quiet });
  t.after(() => relay.close());
  const base = `http://127.0.0.1:${relay.port}`;
  const auth = { authorization: `Bearer ${operatorToken}` };
  const post = (body) => fetch(`${base}/api/suspensions`, { method: 'POST', headers: auth, body: JSON.stringify(body) });
  const a = await account('@hidden.veil');
  const b = await account('@watcher.veil');
  const sa = await signIn(relay.port, a);
  sa.c.send({ type: 'presence_set', visibility: 'everyone', state: 'here', ref: 'p' });
  await sa.c.next((m) => m.type === 'presence_set');
  const { c } = await signIn(relay.port, b, { prekeys: false });

  const reject = async (o, type) => { try { await c.ask(o, type); } catch (e) { return e.message; } return 'no error'; };
  const envelope = (id) => ({ id, from: b.handle, fromDevice: b.dev.id, to: a.handle, toDevice: a.dev.id, ts: Date.now(), header: {}, ct: 'x' });

  // visible before
  assert.equal((await c.ask({ type: 'lookup', handle: a.handle }, 'directory')).handle, a.handle);
  assert.equal((await c.ask({ type: 'presence_get', handle: a.handle }, 'presence_get')).visible, true);

  assert.equal((await post({ handle: a.handle, action: 'suspend', reason: 'abuse' })).status, 200);
  assert.equal(await reject({ type: 'lookup', handle: a.handle }, 'directory'), 'unknown handle');
  assert.equal(await reject({ type: 'bundle', addr: a.addr }, 'bundle'), 'unknown device');
  const { type, ref, ...hidden } = await c.ask({ type: 'presence_get', handle: a.handle }, 'presence_get');
  assert.deepEqual(hidden, { handle: a.handle, visible: false });
  c.send({ type: 'send', envelope: envelope('m1') });
  const refused = await c.next((m) => (m.type === 'error' || m.type === 'ack') && (m.ref === 'm1' || m.id === 'm1'));
  assert.equal(refused.type, 'error');
  assert.equal(refused.error, 'unknown recipient device');

  // lifting brings it back exactly as it was
  await post({ handle: a.handle, action: 'lift' });
  assert.equal((await c.ask({ type: 'lookup', handle: a.handle }, 'directory')).handle, a.handle);
  assert.ok((await c.ask({ type: 'bundle', addr: a.addr }, 'bundle')).bundle.spk);
  assert.equal((await c.ask({ type: 'presence_get', handle: a.handle }, 'presence_get')).visible, true);
  c.send({ type: 'send', envelope: envelope('m2') });
  assert.equal((await c.next((m) => m.type === 'ack' && m.id === 'm2')).queued, true);
  c.close();
});
