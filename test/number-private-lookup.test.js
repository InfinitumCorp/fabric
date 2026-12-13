// Private number lookup: the relay evaluates blinded numbers (OPRF) and hands out buckets of tags
// and sealed handles; it never sees the numbers looked up, and a bucket alone reveals no one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRelay } from '../server/relay.js';
import { devVerifier, numberMac } from '../server/links.js';
import { privateLookup, blindNumbers, finishBlinded, prefixOf, openHandle } from '../shared/numberlookup.js';
import { signIn } from './phone-helpers.js';

const PEPPER = 'q'.repeat(40);
const CFG = { mode: 'dev', pepper: PEPPER, countries: ['+1'] };

async function setup(t, opts = {}) {
  const verifier = devVerifier(() => {});
  const clock = { t: Date.now() };
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {}, links: CFG, linkVerifier: verifier, linkClock: () => clock.t, origins: ['http://localhost:8788'], ...opts });
  t.after(() => relay.close());
  const who = {};
  for (const h of ['ana', 'ben', 'cat']) {
    who[h] = await signIn(relay.port, `@${h}.veil`);
    t.after(() => who[h].ws.close());
  }
  const link = async (c, number, discoverable) => {
    await c.ask({ type: 'number_verify_start', number }, 'number_code_sent');
    await c.ask({ type: 'number_verify_check', code: verifier.peek(number) }, 'number_linked');
    if (discoverable) await c.ask({ type: 'number_discoverable', on: true }, 'number_status');
  };
  // what the relay sees: every message a client sends
  const sent = [];
  const asker = (c) => (m) => { sent.push(JSON.stringify(m)); return c.ask(m, m.type); };
  return { relay, clock, who, link, sent, asker };
}

test('private lookup finds opted-in numbers; the relay never sees the numbers looked up', async (t) => {
  const { relay, who, link, sent, asker } = await setup(t);
  const ANA = '+15557770001', CAT = '+15557770002', NOBODY = '+15557770003';
  await link(who.ana, ANA, true);
  await link(who.cat, CAT, false); // linked, not findable

  const r = await privateLookup(asker(who.ben), [ANA, CAT, NOBODY, 'nonsense', ANA]);
  assert.deepEqual(r.results, { [ANA]: '@ana.veil', [CAT]: null, [NOBODY]: null, nonsense: null });
  for (const m of sent) for (const n of [ANA, CAT, NOBODY]) assert.equal(m.includes(n.slice(1)), false, `the relay was sent ${n}`);
  assert.ok(sent.some((m) => m.includes('"number_oprf"')) && sent.some((m) => m.includes('"number_bucket"')));
  assert.equal(sent.some((m) => m.includes('"number_lookup"')), false, 'no plain lookup when every link has a tag');

  // the store keeps a keyed hash, a tag and a sealed handle: no number, no readable handle
  const row = relay.store.db.prepare('SELECT * FROM phone_links WHERE handle = ?').get('@ana.veil');
  assert.equal(row.number_mac, numberMac(PEPPER, ANA));
  assert.match(row.tag, /^[0-9a-f]{32}$/);
  assert.equal(JSON.stringify(row).includes('5557770001'), false);
  assert.equal(Buffer.from(row.sealed, 'base64').toString('latin1').includes('ana'), false);
});

test('a bucket is opaque without the number: tags and sealed handles only', async (t) => {
  const { who, link } = await setup(t);
  const ANA = '+15557770011';
  await link(who.ana, ANA, true);
  const [mine] = finishBlinded(...await (async () => {
    const items = blindNumbers([ANA]);
    return [items, (await who.cat.ask({ type: 'number_oprf', blinded: items.map((i) => i.blinded) }, 'number_oprf')).evaluated];
  })());
  const b = await who.cat.ask({ type: 'number_bucket', prefixes: [prefixOf(mine.tag)] }, 'number_bucket');
  const entries = b.buckets[prefixOf(mine.tag)];
  assert.equal(entries.length, 1);
  assert.equal(JSON.stringify(b).includes('@ana'), false, 'no handle in the clear');
  assert.equal(entries[0][0], mine.tag);
  assert.equal(await openHandle(mine.key, entries[0][1]), '@ana.veil');
  assert.equal(await openHandle(new Uint8Array(32), entries[0][1]), null, 'another key opens nothing');
});

test('malformed requests are refused and evaluations count against the daily lookups', async (t) => {
  const { who } = await setup(t);
  await assert.rejects(who.ben.ask({ type: 'number_oprf', blinded: ['AAAA'] }, 'number_oprf'), /malformed/);
  await assert.rejects(who.ben.ask({ type: 'number_oprf', blinded: [] }, 'number_oprf'), /1 to 50/);
  await assert.rejects(who.ben.ask({ type: 'number_bucket', prefixes: ['zzzz'] }, 'number_bucket'), /buckets/);
  await assert.rejects(who.ben.ask({ type: 'number_bucket', prefixes: Array.from({ length: 51 }, (_, i) => i.toString(16).padStart(4, '0')) }, 'number_bucket'), /buckets/);
  const fifty = (k) => blindNumbers(Array.from({ length: 50 }, (_, i) => `+1555300${String(k * 50 + i).padStart(4, '0')}`)).map((x) => x.blinded);
  for (let k = 0; k < 3; k++) await who.ben.ask({ type: 'number_oprf', blinded: fifty(k) }, 'number_oprf');
  // the malformed one counted too: 1 + 150 private + 49 plain = the 200 a day
  await who.ben.ask({ type: 'number_lookup', numbers: Array.from({ length: 49 }, (_, i) => `+1555400${String(i).padStart(4, '0')}`) }, 'number_lookup');
  await assert.rejects(who.ben.ask({ type: 'number_oprf', blinded: fifty(3) }, 'number_oprf'), /too many lookups/);
});

test('links made before private lookup are still found, the old way, until re-verified', async (t) => {
  const { relay, clock, who, link, sent, asker } = await setup(t);
  const OLD = '+15557770021', NEW = '+15557770022';
  relay.store.linkNumber(numberMac(PEPPER, OLD), '@cat.veil', clock.t, true); // no tag: an old row
  await link(who.ana, NEW, true);
  const r = await privateLookup(asker(who.ben), [OLD, NEW]);
  assert.deepEqual(r.results, { [OLD]: '@cat.veil', [NEW]: '@ana.veil' });
  const plain = sent.filter((m) => m.includes('"number_lookup"'));
  assert.equal(plain.length, 1);
  assert.equal(plain[0].includes(NEW.slice(1)), false, 'only the numbers not found privately go the old way');

  // cat verifies again: the row gets a tag, and lookups stay private
  clock.t += 3 * 60_000;
  await link(who.cat, OLD, false);
  sent.length = 0;
  assert.deepEqual((await privateLookup(asker(who.ben), [OLD])).results, { [OLD]: '@cat.veil' });
  assert.equal(sent.some((m) => m.includes('"number_lookup"')), false);
});

test('private lookup: malformed relay replies are "not found", never thrown on or passed through', async () => {
  const N = '+15557770009';
  const fake = (r2, r3) => async (m) => {
    if (m.type === 'number_oprf') return { evaluated: m.blinded.map(() => 'AAAA') };
    return m.type === 'number_bucket' ? r2(m) : r3;
  };
  // evaluated points are invalid -> finalize throws: keep that a thrown error (relay answered wrongly)
  await assert.rejects(privateLookup(fake(() => ({})), [N]));
  // a real OPRF so the bucket step is reached
  const { oprfKey, evaluate } = await import('../shared/numberlookup.js');
  const key = oprfKey(new Uint8Array(32).fill(7));
  const real = (r2, r3) => async (m) => {
    if (m.type === 'number_oprf') return { evaluated: m.blinded.map((b) => evaluate(key, b)) };
    return m.type === 'number_bucket' ? r2(m) : r3;
  };
  const bucketsOf = (v) => (m) => ({ buckets: Object.fromEntries(m.prefixes.map((p) => [p, v])), legacy: true });
  for (const bad of ['x', 5, { a: 1 }, [null], [5], ['str']]) {
    const r = await privateLookup(real(bucketsOf(bad), { results: {} }), [N]);
    assert.deepEqual(r.results, { [N]: null });
  }
  for (const h of [{ handle: '@x.veil' }, ['@ana.veil'], 42, 'not a handle', '@ana.veil<b>']) {
    const r = await privateLookup(real(bucketsOf([]), { results: { [N]: h } }), [N]);
    assert.deepEqual(r.results, { [N]: null }, JSON.stringify(h));
  }
  const ok = await privateLookup(real(bucketsOf([]), { results: { [N]: '@ana.veil' } }), [N]);
  assert.deepEqual(ok.results, { [N]: '@ana.veil' });
});

test('a suspended account is not found by its number, and shows no badge, until lifted', async (t) => {
  const operatorToken = 'o'.repeat(32);
  const { relay, who, link, asker } = await setup(t, { operatorToken, payments: { mode: 'stub' } });
  const ANA = '+15557770031';
  await link(who.ana, ANA, true);
  await who.ana.ask({ type: 'plus_checkout' }, 'plus_checkout');
  await who.ana.ask({ type: 'plus_badge', show: true }, 'plus_status');
  const suspension = async (action) => {
    const r = await fetch(`http://127.0.0.1:${relay.port}/api/suspensions`, {
      method: 'POST', headers: { authorization: `Bearer ${operatorToken}` }, body: JSON.stringify({ handle: '@ana.veil', action }),
    });
    assert.equal(r.status, 200);
  };
  const seen = async () => ({
    private: (await privateLookup(asker(who.ben), [ANA])).results[ANA],
    plain: (await who.ben.ask({ type: 'number_lookup', numbers: [ANA] }, 'number_lookup')).results[ANA],
    badges: (await who.ben.ask({ type: 'badges', handles: ['@ana.veil'] }, 'badges')).plus,
  });
  const found = { private: '@ana.veil', plain: '@ana.veil', badges: ['@ana.veil'] };
  assert.deepEqual(await seen(), found);
  await suspension('suspend');
  assert.deepEqual(await seen(), { private: null, plain: null, badges: [] });
  await suspension('lift');
  assert.deepEqual(await seen(), found);
});
