// Burner pool restock: when the pool runs low and FABRIC_BURNER_RESTOCK is set, the relay buys
// local numbers from Twilio, adds them to the pool, and never buys more than the daily cap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRelay } from '../server/relay.js';
import { restockFromEnv } from '../server/phone.js';
import { CFG, signIn } from './phone-helpers.js';

test('restockFromEnv: off by default, capped, and checks the country', () => {
  assert.equal(restockFromEnv({}), null);
  assert.equal(restockFromEnv({ FABRIC_BURNER_RESTOCK: '0' }), null);
  assert.deepEqual(restockFromEnv({ FABRIC_BURNER_RESTOCK: '3' }), { count: 3, perDay: 3, country: 'US' });
  assert.deepEqual(restockFromEnv({ FABRIC_BURNER_RESTOCK: '500', FABRIC_BURNER_RESTOCK_PER_DAY: '900', FABRIC_BURNER_RESTOCK_COUNTRY: 'gb' }), { count: 20, perDay: 50, country: 'GB' });
  assert.equal(restockFromEnv({ FABRIC_BURNER_RESTOCK: '2', FABRIC_BURNER_RESTOCK_COUNTRY: 'USA' }), null);
});

function fakeTwilio({ refuseAfter = Infinity } = {}) {
  const calls = { search: [], buy: [], alerts: [] };
  let next = 9100;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.host === 'ops.example.test') { calls.alerts.push(JSON.parse(init.body)); return new Response('{}'); }
    assert.equal(u.host, 'api.twilio.com');
    assert.match(init.headers.authorization, /^Basic /);
    if (u.pathname.endsWith('/AvailablePhoneNumbers/US/Local.json')) {
      calls.search.push(Object.fromEntries(u.searchParams));
      const n = Number(u.searchParams.get('PageSize'));
      return Response.json({ available_phone_numbers: Array.from({ length: n }, () => ({ phone_number: `+1555000${next++}` })) });
    }
    if (u.pathname.endsWith('/IncomingPhoneNumbers.json') && init.method === 'POST') {
      const p = Object.fromEntries(new URLSearchParams(String(init.body)));
      calls.buy.push(p);
      if (calls.buy.length > refuseAfter) return Response.json({ message: 'insufficient funds' }, { status: 400 });
      return Response.json({ sid: 'PN' + calls.buy.length, phone_number: p.PhoneNumber });
    }
    return new Response('not found', { status: 404 });
  };
  return { calls, fetchImpl };
}

async function setup(t, restock, twilio) {
  const logs = [];
  const phone = { ...CFG, burner: { enabled: true, pool: ['+15550009001', '+15550009002'], cooldownMs: 60_000, lowWater: 2, alertUrl: 'https://ops.example.test/pool', restock } };
  const relay = await createRelay({ port: 0, dataFile: null, log: (m) => logs.push(String(m)), phone, fetchImpl: twilio.fetchImpl, operatorToken: 'op' });
  t.after(() => relay.close());
  const base = `http://127.0.0.1:${relay.port}`;
  const op = (path, body) => fetch(base + path, { method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer op' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const ana = await signIn(relay.port, '@ana.veil');
  t.after(() => ana.ws.close());
  assert.equal((await op('/api/phone/bundles', { handle: '@ana.veil', size: 5, period: 'month' })).status, 200);
  return { op, ana, logs };
}
const settle = () => new Promise((r) => setTimeout(r, 100));

test('relay: buys numbers when the pool runs low and stops at the daily cap', async (t) => {
  const twilio = fakeTwilio();
  const { op, ana, logs } = await setup(t, { count: 2, perDay: 3, country: 'US' }, twilio);

  let st = await (await op('/api/phone/pool')).json();
  assert.deepEqual(st.restock, { count: 2, perDay: 3, country: 'US', boughtToday: 0 });

  await ana.ask({ type: 'burner_create' }, 'burner_created'); // 1 free: low
  await settle();
  assert.equal(twilio.calls.search.length, 1);
  assert.equal(twilio.calls.search[0].VoiceEnabled, 'true');
  assert.equal(twilio.calls.search[0].SmsEnabled, 'true');
  assert.equal(twilio.calls.buy.length, 2);
  assert.equal(twilio.calls.buy[0].VoiceUrl, 'https://fabric.example.test/api/phone/incoming');
  assert.equal(twilio.calls.buy[0].SmsUrl, 'https://fabric.example.test/api/phone/sms');
  st = await (await op('/api/phone/pool')).json();
  assert.equal(st.free, 3);
  assert.equal(st.restock.boughtToday, 2);
  const note = twilio.calls.alerts.find((a) => a.event === 'burner_pool_restocked');
  assert.deepEqual({ bought: note.bought, country: note.country }, { bought: 2, country: 'US' });
  assert.ok(!JSON.stringify(twilio.calls.alerts).includes('ana'), 'nothing about accounts');

  // drain again: the next low only buys what's left of today's cap (1)
  await ana.ask({ type: 'burner_create' }, 'burner_created'); // 2 free: not low, gate clears
  await ana.ask({ type: 'burner_create' }, 'burner_created'); // 1 free: low again
  await settle();
  assert.equal(twilio.calls.buy.length, 3);
  st = await (await op('/api/phone/pool')).json();
  assert.equal(st.restock.boughtToday, 3);
  assert.equal(st.free, 2);

  // the cap is reached: another low buys nothing
  await ana.ask({ type: 'burner_create' }, 'burner_created'); // 1 free: low
  await settle();
  assert.equal(twilio.calls.buy.length, 3);
  assert.ok(logs.some((l) => /restock skipped: 3 bought today \(cap 3\)/.test(l)));
  assert.ok(logs.some((l) => /restock: bought 2/.test(l)));
});

test('relay: a refill clears the gate, the cap holds across lows, refusals stop the run', async (t) => {
  const twilio = fakeTwilio({ refuseAfter: 1 });
  const { op, ana, logs } = await setup(t, { count: 3, perDay: 3, country: 'US' }, twilio);
  await ana.ask({ type: 'burner_create' }, 'burner_created');
  await settle();
  assert.equal(twilio.calls.buy.length, 2, 'stops at the first refusal');
  let st = await (await op('/api/phone/pool')).json();
  assert.equal(st.restock.boughtToday, 1, 'only what was really bought counts');
  assert.ok(logs.some((l) => /Twilio refused/.test(l)));

  // operator refills (no longer low), then the pool drops again: only 2 more may be bought today
  await op('/api/phone/pool', { add: ['+15550008001', '+15550008002'] });
  for (let i = 0; i < 3; i++) await ana.ask({ type: 'burner_create' }, 'burner_created');
  await settle();
  st = await (await op('/api/phone/pool')).json();
  assert.ok(st.restock.boughtToday <= 3);
});

test('relay: no restock settings, nothing is bought', async (t) => {
  const twilio = fakeTwilio();
  const { op, ana } = await setup(t, null, twilio);
  await ana.ask({ type: 'burner_create' }, 'burner_created');
  await settle();
  assert.equal(twilio.calls.buy.length + twilio.calls.search.length, 0);
  assert.equal((await (await op('/api/phone/pool')).json()).restock, undefined);
});
