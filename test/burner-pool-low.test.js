// Burner pool running low: a warning for the operator (log and an optional webhook), nothing bought.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRelay } from '../server/relay.js';
import { CFG, signIn } from './phone-helpers.js';

test('relay: warns once when the pool drops under the mark, and again after a refill', async (t) => {
  const posts = [];
  const fetchImpl = async (url, init) => {
    if (String(url) === 'https://ops.example.test/pool') posts.push(JSON.parse(init.body));
    return new Response('{}');
  };
  const logs = [];
  const pool = ['+15550009001', '+15550009002', '+15550009003'];
  const phone = { ...CFG, burner: { enabled: true, pool, cooldownMs: 60_000, lowWater: 2, alertUrl: 'https://ops.example.test/pool' } };
  const relay = await createRelay({ port: 0, dataFile: null, log: (m) => logs.push(String(m)), phone, fetchImpl, operatorToken: 'op' });
  t.after(() => relay.close());
  const base = `http://127.0.0.1:${relay.port}`;
  const op = (path, body) => fetch(base + path, { method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer op' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const ana = await signIn(relay.port, '@ana.veil');
  t.after(() => ana.ws.close());
  assert.equal((await op('/api/phone/bundles', { handle: '@ana.veil', size: 5, period: 'month' })).status, 200);

  let st = await (await op('/api/phone/pool')).json();
  assert.deepEqual({ free: st.free, low: st.low, lowWater: st.lowWater }, { free: 3, low: false, lowWater: 2 });

  await ana.ask({ type: 'burner_create' }, 'burner_created'); // 2 free: not under the mark
  assert.equal(posts.length, 0);
  await ana.ask({ type: 'burner_create' }, 'burner_created'); // 1 free: under it
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(posts.length, 1);
  assert.deepEqual(Object.keys(posts[0]).sort(), ['at', 'event', 'free', 'lent', 'lowWater', 'total']);
  assert.equal(posts[0].event, 'burner_pool_low');
  assert.equal(posts[0].free, 1);
  assert.ok(logs.some((l) => /burner pool low: 1 free/.test(l)));
  assert.ok(!JSON.stringify(posts[0]).includes('ana'), 'nothing about accounts');

  await ana.ask({ type: 'burner_create' }, 'burner_created'); // 0 free: still low, no repeat within a day
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(posts.length, 1);
  st = await (await op('/api/phone/pool')).json();
  assert.equal(st.low, true);

  // the operator refills: no longer low, so the next drop warns again
  st = await (await op('/api/phone/pool', { add: ['+15550009004', '+15550009005', '+15550009006'] })).json();
  assert.equal(st.low, false);
  await ana.ask({ type: 'burner_create' }, 'burner_created');
  await ana.ask({ type: 'burner_create' }, 'burner_created');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(posts.length, 2);
});

test('relay: no mark, no warning', async (t) => {
  const phone = { ...CFG, burner: { enabled: true, pool: ['+15550009001'], cooldownMs: 60_000 } };
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {}, phone, fetchImpl: async () => new Response('{}'), operatorToken: 'op' });
  t.after(() => relay.close());
  const st = await (await fetch(`http://127.0.0.1:${relay.port}/api/phone/pool`, { headers: { authorization: 'Bearer op' } })).json();
  assert.equal(st.low, false);
  assert.equal(st.lowWater, 0);
});
