// Two relay processes on one database file: a device on one gets what was sent through the other.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import WebSocket from 'ws';
import { createRelay } from '../server/relay.js';
import { peersFromEnv } from '../server/peers.js';
import { generateUserIdentity, generateSigningKey, ownershipProof } from '../shared/crypto.js';
import { signDeviceList, newDeviceId, deviceAddr } from '../shared/devices.js';

function client(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const inbox = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    const i = waiters.findIndex((w) => w.pred(m));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(m); else inbox.push(m);
  });
  const next = (pred) => {
    const i = inbox.findIndex(pred);
    if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      waiters.push({ pred, resolve });
      setTimeout(() => reject(new Error('timeout waiting for message')), 3000);
    });
  };
  const closed = new Promise((r) => ws.once('close', (code) => r(code)));
  return { ws, next, closed, send: (o) => ws.send(JSON.stringify(o)), close: () => ws.close() };
}

async function newAccount(handle) {
  const acct = await generateSigningKey();
  const dev = { id: newDeviceId(), keys: await generateUserIdentity() };
  const list = await signDeviceList(acct.privateJwk, {
    handle, version: 1, account: acct.publicJwk,
    devices: [{ id: dev.id, name: 'Laptop', dh: dev.keys.dh.publicJwk, sig: dev.keys.sig.publicJwk, addedAt: 1 }],
  });
  return { handle, dev, list };
}

async function register(port, a) {
  const c = client(port);
  const hello = await c.next((m) => m.type === 'hello');
  c.send({ type: 'register', handle: a.handle, deviceId: a.dev.id, list: a.list, proof: await ownershipProof(a.dev.keys.dh.privateJwk, hello.relayKey, hello.nonce) });
  const reg = await c.next((m) => m.type === 'registered' || m.type === 'error');
  assert.equal(reg.type, 'registered', reg.error);
  return c;
}

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const SECRET = 'peer-secret-'.padEnd(40, 'x');

test('peers: settings from the environment', () => {
  assert.equal(peersFromEnv({}), null);
  assert.throws(() => peersFromEnv({ FABRIC_PEERS: 'http://127.0.0.1:1' }), /FABRIC_PEER_SECRET/);
  assert.throws(() => peersFromEnv({ FABRIC_PEERS: 'ftp://x', FABRIC_PEER_SECRET: SECRET }), /http or https/);
  assert.deepEqual(peersFromEnv({ FABRIC_PEERS: 'http://10.0.0.2:8787/, http://10.0.0.3:8787', FABRIC_PEER_SECRET: SECRET }),
    { urls: ['http://10.0.0.2:8787', 'http://10.0.0.3:8787'], secret: SECRET });
});

test('peers: two relay processes sharing one database', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-peers-'));
  const dataFile = path.join(dir, 'fabric.db');
  const [pa, pb] = [await freePort(), await freePort()];
  const operatorToken = 'op-'.padEnd(40, 'p');
  const opts = { dataFile, legacyJson: null, log: () => {}, sfu: null, operatorToken };
  const a = await createRelay({ ...opts, port: pa, peers: { urls: [`http://127.0.0.1:${pb}`], secret: SECRET } });
  const b = await createRelay({ ...opts, port: pb, peers: { urls: [`http://127.0.0.1:${pa}`], secret: SECRET } });
  t.after(async () => {
    await a.close(); await b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const alice = await newAccount('@alice.veil');
  const bob = await newAccount('@bob.veil');
  const ca = await register(pa, alice); // alice on process A
  const cb = await register(pb, bob);   // bob on process B

  await t.test('an envelope sent through A reaches bob on B at once', async () => {
    const env = { id: 'p1', from: alice.handle, fromDevice: alice.dev.id, to: bob.handle, toDevice: bob.dev.id, ts: 1, header: { dh: 'x', n: 0 }, ct: 'Y3Q=' };
    ca.send({ type: 'send', envelope: env });
    const ack = await ca.next((m) => m.type === 'ack' || m.type === 'error');
    assert.equal(ack.type, 'ack', ack.error);
    assert.equal(ack.queued, true, 'not connected to A, so A only knows it is stored');
    const got = await cb.next((m) => m.type === 'deliver');
    assert.equal(got.envelope.id, 'p1');
    assert.equal(got.envelope.ct, 'Y3Q=');
    // acknowledged on B, gone from the shared database for both
    cb.send({ type: 'got', ids: ['p1'] });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(a.store.queued(deviceAddr(bob.handle, bob.dev.id)).length, 0);
  });

  await t.test('bob signing in on A closes his old socket on B', async () => {
    const again = await register(pa, bob);
    assert.equal(await cb.closed, 4000);
    // and A now delivers to him directly
    ca.send({ type: 'send', envelope: { id: 'p2', from: alice.handle, fromDevice: alice.dev.id, to: bob.handle, toDevice: bob.dev.id, ts: 2, header: { dh: 'x', n: 1 }, ct: 'Y3Q=' } });
    const ack = await ca.next((m) => m.type === 'ack');
    assert.equal(ack.queued, false);
    assert.equal((await again.next((m) => m.type === 'deliver')).envelope.id, 'p2');
    again.close();
  });

  await t.test('linking a device: a mailbox open on B gets what is sent through A', async () => {
    const fresh = client(pb); // the new device, not registered yet
    await fresh.next((m) => m.type === 'hello');
    fresh.send({ type: 'mailbox_open', ref: 'o' });
    const { id } = await fresh.next((m) => m.type === 'mailbox_id');
    const old = client(pa); // the device that scans the code
    await old.next((m) => m.type === 'hello');
    old.send({ type: 'mailbox_send', to: id, payload: { hi: 1 }, ref: 's' });
    const sent = await old.next((m) => m.ref === 's');
    assert.equal(sent.type, 'mailbox_sent', sent.error);
    const got = await fresh.next((m) => m.type === 'mailbox');
    assert.deepEqual(got.payload, { hi: 1 });
    // and the reply comes back the other way, to the old device's mailbox on A
    fresh.send({ type: 'mailbox_send', to: got.from, payload: { ok: true }, ref: 'r' });
    assert.equal((await fresh.next((m) => m.ref === 'r')).type, 'mailbox_sent');
    assert.deepEqual((await old.next((m) => m.type === 'mailbox')).payload, { ok: true });
    // an unknown code is still refused
    old.send({ type: 'mailbox_send', to: 'nope', payload: {}, ref: 'x' });
    assert.equal((await old.next((m) => m.ref === 'x')).error, 'link code expired');
    fresh.close(); old.close();
  });

  await t.test('a backup ticket made on one process is taken once, on any process', () => {
    a.store.putTicket('t1', 'down', bob.handle, Date.now() + 60_000);
    assert.equal(b.store.takeTicket('t1').handle, bob.handle);
    assert.equal(a.store.takeTicket('t1'), null);
  });

  await t.test('suspending on A signs the account out of B', async () => {
    const carol = await newAccount('@carol.veil');
    const cc = await register(pb, carol);
    const r = await fetch(`http://127.0.0.1:${pa}/api/suspensions`, {
      method: 'POST', headers: { authorization: `Bearer ${operatorToken}` },
      body: JSON.stringify({ handle: carol.handle, action: 'suspend' }),
    });
    assert.equal(r.status, 200);
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve('still connected'), 3000); });
    const code = await Promise.race([cc.closed, late]);
    clearTimeout(timer);
    cc.close();
    assert.equal(code, 4003);
  });

  await t.test('the peer endpoint needs the shared secret', async () => {
    const post = (secret) => fetch(`http://127.0.0.1:${pb}/internal/peer`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-fabric-peer': secret },
      body: JSON.stringify({ to: [deviceAddr(alice.handle, alice.dev.id)], msg: { type: 'deliver' } }),
    });
    assert.equal((await post('wrong')).status, 403);
    assert.equal((await post(SECRET)).status, 200);
  });

  ca.close();
});

test('peers: off by default, the path is not served', async (t) => {
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {}, sfu: null });
  t.after(() => relay.close());
  const r = await fetch(`http://127.0.0.1:${relay.port}/internal/peer`, { method: 'POST', headers: { 'x-fabric-peer': SECRET }, body: '{}' });
  assert.ok(r.status === 404 || r.status === 405, String(r.status)); // falls through to the static files
});
