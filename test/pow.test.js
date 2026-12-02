// Registration work (shared/pow.js): a new address costs a little hashing, an existing one nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createRelay, powSurgeFromEnv } from '../server/relay.js';
import { PowGovernor } from '../server/limits.js';
import { leadingZeroBits, solvePow, checkPow } from '../shared/pow.js';
import { generateUserIdentity, generateSigningKey, ownershipProof } from '../shared/crypto.js';
import { signDeviceList, newDeviceId } from '../shared/devices.js';

test('pow: zero bits, solving and checking', async () => {
  assert.equal(leadingZeroBits(new Uint8Array([0, 0, 0x10])), 19);
  assert.equal(leadingZeroBits(new Uint8Array([0x80])), 0);
  assert.equal(leadingZeroBits(new Uint8Array([0, 1])), 15);
  assert.equal(leadingZeroBits(new Uint8Array([0, 0])), 16);
  const job = { nonce: 'n0nce', handle: '@ana.veil', bits: 10 };
  const counter = await solvePow(job);
  assert.equal(await checkPow({ ...job, counter }), true);
  assert.equal(await checkPow({ ...job, counter: 'x' }), false);
  assert.equal(await checkPow({ ...job, counter: undefined }), false);
  assert.equal(await checkPow({ ...job, bits: 0, counter: undefined }), true, 'off when 0');
  await assert.rejects(solvePow({ ...job, bits: 40 }), /size/);
});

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
    return new Promise((resolve, reject) => { waiters.push({ pred, resolve }); setTimeout(() => reject(new Error('timeout')), 5000); });
  };
  return { ws, next, send: (o) => ws.send(JSON.stringify(o)), close: () => ws.close() };
}

async function account(handle) {
  const acct = await generateSigningKey();
  const dev = { id: newDeviceId(), keys: await generateUserIdentity() };
  const list = await signDeviceList(acct.privateJwk, {
    handle, version: 1, account: acct.publicJwk,
    devices: [{ id: dev.id, name: 'Dev', dh: dev.keys.dh.publicJwk, sig: dev.keys.sig.publicJwk, addedAt: 1 }],
  });
  return { handle, dev, list };
}

/** One register attempt on a fresh connection; `pow` is a counter, or a function of the hello. */
async function tryRegister(port, a, pow) {
  const c = client(port);
  const hello = await c.next((m) => m.type === 'hello');
  const counter = typeof pow === 'function' ? await pow(hello) : pow;
  c.send({
    type: 'register', handle: a.handle, deviceId: a.dev.id, list: a.list,
    proof: await ownershipProof(a.dev.keys.dh.privateJwk, hello.relayKey, hello.nonce),
    ...(counter !== undefined ? { pow: counter } : {}),
  });
  const res = await c.next((m) => m.type === 'registered' || m.type === 'error');
  c.close();
  return { hello, res };
}

test('relay: a new address needs the work, an existing one does not', async (t) => {
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {}, registerPowBits: 12, cid: null });
  t.after(() => relay.close());
  const a = await account('@ana.veil');

  const first = await tryRegister(relay.port, a);
  assert.equal(first.hello.powBits, 12, 'hello says how much work');
  assert.equal(first.res.type, 'error');
  assert.equal(first.res.error, 'proof of work needed');
  assert.equal(first.res.powBits, 12);

  // work done for another connection's nonce, or another handle, does not count
  const stale = await solvePow({ nonce: first.hello.nonce, handle: a.handle, bits: 12 });
  assert.equal((await tryRegister(relay.port, a, stale)).res.type, 'error');
  assert.equal((await tryRegister(relay.port, a, (h) => solvePow({ nonce: h.nonce, handle: '@bob.veil', bits: 12 }))).res.type, 'error');

  const ok = await tryRegister(relay.port, a, (h) => solvePow({ nonce: h.nonce, handle: a.handle, bits: 12 }));
  assert.equal(ok.res.type, 'registered', ok.res.error);

  // the address exists now: signing in again costs nothing
  assert.equal((await tryRegister(relay.port, a)).res.type, 'registered');
});

test('relay: work can be turned off', async (t) => {
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {}, registerPowBits: 0, cid: null });
  t.after(() => relay.close());
  const { hello, res } = await tryRegister(relay.port, await account('@cy.veil'));
  assert.equal(hello.powBits, undefined);
  assert.equal(res.type, 'registered');
});

test('relay: a bot device does the work for a new address by itself', async (t) => {
  const { createBotDevice, newBotState } = await import('../server/bot-device.js');
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {}, registerPowBits: 10, cid: null });
  t.after(() => relay.close());
  const logs = [];
  const bot = createBotDevice({ state: await newBotState('@helper.veil', 'Helper'), save: () => {}, onMessage: () => {}, log: (l) => logs.push(l) });
  t.after(() => bot.stop());
  await Promise.race([bot.start(`http://127.0.0.1:${relay.port}`), new Promise((_, no) => setTimeout(() => no(new Error(`not online: ${logs.join('; ')}`)), 8000))]);
  assert.equal(bot.online, true);
  assert.deepEqual(logs.filter((l) => /refused/.test(l)), []);
});

test('relay: Scalvs does the work for its address on a fresh database', async (t) => {
  const logs = [];
  const relay = await createRelay({
    port: 0, dataFile: null, log: (l) => logs.push(l), registerPowBits: 10, cid: null,
    scalvs: { stateFile: null, ai: { ask: async () => 'ok' } },
  });
  t.after(() => relay.close());
  for (let i = 0; i < 80 && !logs.some((l) => /\[scalvs\] online/.test(l)); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(logs.some((l) => /\[scalvs\] online/.test(l)), logs.join('\n'));
  assert.deepEqual(logs.filter((l) => /refused sign-in/.test(l)), []);
});

test('PowGovernor: base work on a normal hour, one more bit per doubling, capped, forgets after an hour', () => {
  let t = 0;
  const g = new PowGovernor({ baseBits: 16, maxBits: 20, normalPerHour: 10, now: () => t });
  for (let i = 0; i < 10; i++) g.record();
  assert.equal(g.bits(), 16, 'a normal hour');
  g.record();
  assert.equal(g.bits(), 17, 'just over normal');
  for (let i = 0; i < 9; i++) g.record(); // 20 = 2x
  assert.equal(g.bits(), 18);
  for (let i = 0; i < 1000; i++) g.record();
  assert.equal(g.bits(), 20, 'capped');
  t += 61 * 60_000;
  assert.equal(g.lastHour(), 0);
  assert.equal(g.bits(), 16, 'the surge has passed');
  assert.equal(new PowGovernor({ baseBits: 16, normalPerHour: 0 }).bits(), 16, 'surge off');
  assert.equal(new PowGovernor({ baseBits: 0, maxBits: 8, normalPerHour: 1 }).bits(), 0, 'work off stays off');
});

test('powSurgeFromEnv: defaults and checks', () => {
  assert.deepEqual(powSurgeFromEnv({}, 16), { normalPerHour: 200, maxBits: 20 });
  assert.deepEqual(powSurgeFromEnv({ FABRIC_REGISTER_POW_SURGE: '0' }, 16), { normalPerHour: 0, maxBits: 20 });
  assert.deepEqual(powSurgeFromEnv({}, 26), { normalPerHour: 200, maxBits: 28 });
  assert.throws(() => powSurgeFromEnv({ FABRIC_REGISTER_POW_MAX_BITS: '12' }, 16), /16-28/);
  assert.throws(() => powSurgeFromEnv({ FABRIC_REGISTER_POW_SURGE: '-1' }, 16));
});

test('relay: a surge of new addresses raises the work for the next one', async (t) => {
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {}, registerPowBits: 4, powSurge: { normalPerHour: 1, maxBits: 8 }, cid: null });
  t.after(() => relay.close());
  const solve = (a) => (h) => solvePow({ nonce: h.nonce, handle: a.handle, bits: h.powBits });
  const a = await account('@surgeone.veil');
  const first = await tryRegister(relay.port, a, solve(a));
  assert.equal(first.hello.powBits, 4);
  assert.equal(first.res.type, 'registered', first.res.error);
  const b = await account('@surgetwo.veil');
  assert.equal((await tryRegister(relay.port, b, solve(b))).res.type, 'registered'); // 2 in the hour: over normal
  const c = await account('@surgethree.veil');
  const third = await tryRegister(relay.port, c);
  assert.equal(third.hello.powBits, 6, '2 = 2x normal: two more bits');
  assert.equal(third.res.error, 'proof of work needed');
  assert.equal(third.res.powBits, 6);
  // work at the old size no longer does
  const weak = await tryRegister(relay.port, c, async (h) => {
    for (let i = 0; ; i++) {
      const cnt = String(i);
      if (await checkPow({ nonce: h.nonce, handle: c.handle, counter: cnt, bits: 4 })
        && !(await checkPow({ nonce: h.nonce, handle: c.handle, counter: cnt, bits: 6 }))) return cnt;
    }
  });
  assert.equal(weak.res.error, 'proof of work needed');
  assert.equal((await tryRegister(relay.port, c, solve(c))).res.type, 'registered');
});

test('PowGovernor: processes on one database count new addresses together', async () => {
  const { openStore } = await import('../server/store.js');
  const os = await import('node:os');
  const path = await import('node:path');
  const fs = await import('node:fs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-pow-'));
  const file = path.join(dir, 'relay.db');
  const a = openStore(file), b = openStore(file);
  try {
    let t = 10 * 60 * 60_000;
    const opts = { baseBits: 10, maxBits: 14, normalPerHour: 4, now: () => t };
    const ga = new PowGovernor({ ...opts, shared: a });
    const gb = new PowGovernor({ ...opts, shared: b });
    for (let i = 0; i < 4; i++) ga.record();
    assert.equal(gb.bits(), 10);
    for (let i = 0; i < 4; i++) gb.record(); // 8 across both = 2x normal
    assert.equal(ga.bits(), 12);
    assert.equal(gb.bits(), 12);
    t += 61 * 60_000;
    assert.equal(ga.lastHour(), 0);
    ga.record(); // old minutes are pruned as it goes
    assert.equal(gb.lastHour(), 1);
  } finally {
    a.close?.(); b.close?.();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
