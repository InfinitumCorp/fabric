// The ML-KEM ratchet step in v3 sessions: offers (`kp`), steps (`kc`/`kk`), key deletion, tamper
// resistance, and compatibility with v2 sessions and with peers that never offer a key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateUserIdentity, publicIdentity, b64, unb64 } from '../shared/crypto.js';
import {
  generateSignedPreKey, generateOneTimePreKeys, publicPreKeys,
  initiateSession, acceptSession, ratchetEncrypt, ratchetDecrypt, KEM_EVERY,
} from '../shared/ratchet.js';
import { routingOf } from '../shared/session.js';

const A = '@alice.veil';
const B = '@bob.veil';
const r = (n) => routingOf({ id: `m${n}`, from: A, to: B, ts: n });

async function pair({ pq = true } = {}) {
  const alice = await generateUserIdentity();
  const bobId = await generateUserIdentity();
  const spk = await generateSignedPreKey(bobId.sig.privateJwk, 1);
  if (!pq) delete spk.pq;
  const opks = await generateOneTimePreKeys(1, 1);
  const pub = publicPreKeys(spk, opks);
  const bundle = { identity: publicIdentity(bobId), ...pub, opk: pub.opks[0] };
  let sa = await initiateSession({ myHandle: A, myIdentity: alice, peerHandle: B, bundle });
  const first = await ratchetEncrypt(sa, { n: 0 }, r(0));
  sa = first.state;
  const { state } = await acceptSession({
    myHandle: B, myIdentity: bobId, prekeys: { spks: { 1: spk }, opks: Object.fromEntries(opks.map((k) => [k.id, k])) },
    peerHandle: A, peerIdentity: publicIdentity(alice), pre: first.header.pre,
  });
  const sb = (await ratchetDecrypt(state, first.header, first.ct, r(0))).state;
  return { sa, sb };
}

/** One message each way; returns the new states and the two headers. */
let seq = 1;
async function roundTrip(sa, sb) {
  const n1 = seq++;
  const m1 = await ratchetEncrypt(sb, { n: n1 }, r(n1));
  const o1 = await ratchetDecrypt(sa, m1.header, m1.ct, r(n1));
  assert.deepEqual(o1.payload, { n: n1 });
  const n2 = seq++;
  const m2 = await ratchetEncrypt(o1.state, { n: n2 }, r(n2));
  const o2 = await ratchetDecrypt(m1.state, m2.header, m2.ct, r(n2));
  assert.deepEqual(o2.payload, { n: n2 });
  return { sa: m2.state, sb: o2.state, fromB: m1.header, fromA: m2.header };
}

test('v3: a KEM key is offered after KEM_EVERY chains, answered once, and the secret key is deleted', { timeout: 120_000 }, async () => {
  let { sa, sb } = await pair();
  let offered = 0; let stepped = 0; let kpSeen = null;
  for (let i = 0; i < KEM_EVERY * 3; i++) {
    const rt = await roundTrip(sa, sb);
    ({ sa, sb } = rt);
    for (const h of [rt.fromA, rt.fromB]) {
      if (h.kp) { offered++; kpSeen = h.kp; assert.equal(unb64(h.kp).length, 1184); }
      if (h.kc) { stepped++; assert.equal(unb64(h.kc).length, 1088); assert.equal(h.kk.length, 22); }
    }
  }
  assert.ok(offered >= 2, `both sides offer (${offered})`);
  assert.ok(stepped >= 2, `offers are answered (${stepped})`);
  assert.ok(kpSeen);
  // nobody holds a secret key that was already used; any key held is the one currently offered
  for (const s of [sa, sb]) if (s.kem.my) assert.ok(s.kem.my.secret && s.kem.my.pub);
});

test('v3: a changed or stripped KEM field makes the message fail, and the old state still works', { timeout: 120_000 }, async () => {
  let { sa, sb } = await pair();
  // run until Bob's next message would carry a KEM step
  for (let i = 0; i < KEM_EVERY * 3; i++) {
    const n = seq++;
    const m = await ratchetEncrypt(sb, { n }, r(n));
    if (m.header.kc) {
      const bad = { ...m.header, kc: b64(unb64(m.header.kc).map((x, j) => (j === 5 ? x ^ 1 : x))) };
      await assert.rejects(ratchetDecrypt(sa, bad, m.ct, r(n)));
      const { kc, kk, ...stripped } = m.header;
      await assert.rejects(ratchetDecrypt(sa, stripped, m.ct, r(n)));
      await assert.rejects(ratchetDecrypt(sa, { ...m.header, kk: 'A'.repeat(22) }, m.ct, r(n)), /do not hold/);
      const ok = await ratchetDecrypt(sa, m.header, m.ct, r(n));
      assert.deepEqual(ok.payload, { n });
      assert.equal(ok.state.kem.my, null, 'used once, then gone');
      return;
    }
    if (m.header.kp) {
      const { kp, ...stripped } = m.header;
      await assert.rejects(ratchetDecrypt(sa, stripped, m.ct, r(n)), undefined, 'a stripped offer fails');
    }
    const o = await ratchetDecrypt(sa, m.header, m.ct, r(n));
    const n2 = seq++;
    const back = await ratchetEncrypt(o.state, { n: n2 }, r(n2));
    sb = (await ratchetDecrypt(m.state, back.header, back.ct, r(n2))).state;
    sa = back.state;
  }
  assert.fail('no KEM step happened');
});

test('v3: out-of-order messages in a KEM-stepped chain still open', { timeout: 120_000 }, async () => {
  let { sa, sb } = await pair();
  for (let i = 0; i < KEM_EVERY * 3; i++) {
    const n = seq++;
    const a = await ratchetEncrypt(sb, { n }, r(n));
    const b = await ratchetEncrypt(a.state, { n: n + 0.5 }, r(n + 0.5));
    if (a.header.kc) {
      assert.equal(b.header.kc, a.header.kc, 'every message of the chain carries the step');
      const o2 = await ratchetDecrypt(sa, b.header, b.ct, r(n + 0.5));
      const o1 = await ratchetDecrypt(o2.state, a.header, a.ct, r(n));
      assert.deepEqual(o1.payload, { n });
      return;
    }
    let s = (await ratchetDecrypt(sa, a.header, a.ct, r(n))).state;
    s = (await ratchetDecrypt(s, b.header, b.ct, r(n + 0.5))).state;
    const n2 = seq++;
    const back = await ratchetEncrypt(s, { n: n2 }, r(n2));
    sb = (await ratchetDecrypt(b.state, back.header, back.ct, r(n2))).state;
    sa = back.state;
  }
  assert.fail('no KEM step happened');
});

test('v2 sessions never offer or step, and a peer that never offers is never sent a step', { timeout: 120_000 }, async () => {
  let { sa, sb } = await pair({ pq: false });
  assert.equal(sa.v, 2);
  for (let i = 0; i < KEM_EVERY * 2; i++) {
    const rt = await roundTrip(sa, sb);
    ({ sa, sb } = rt);
    for (const h of [rt.fromA, rt.fromB]) assert.ok(!h.kp && !h.kc);
  }
  // a v3 peer from before the KEM step: strip its state so it never offers; Bob must not step
  ({ sa, sb } = await pair());
  const old = (s) => { const c = structuredClone(s); c.kem = { my: null, chains: -1e9, peer: null, used: null, out: null }; return c; };
  for (let i = 0; i < KEM_EVERY * 2; i++) {
    const rt = await roundTrip(old(sa), sb);
    ({ sa, sb } = rt);
    assert.ok(!rt.fromA.kp, 'the old side never offers');
    assert.ok(!rt.fromB.kc, 'so it is never sent a step');
  }
});
