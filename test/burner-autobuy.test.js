// Burner pool running low with FABRIC_BURNER_AUTOBUY: numbers bought from Twilio (a fake here),
// pointed at the relay's webhooks, added to the pool, at most n a day, each one in the ledger.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRelay } from '../server/relay.js';
import { phoneFromEnv } from '../server/phone.js';
import { CFG, signIn } from './phone-helpers.js';

function fakeTwilio({ available = {}, refuseBuy = false } = {}) {
  const calls = { searches: [], bought: [] };
  let next = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    const search = /\/AvailablePhoneNumbers\/([A-Z]{2})\/Local\.json$/.exec(u.pathname);
    if (search) {
      calls.searches.push({ country: search[1], query: Object.fromEntries(u.searchParams), auth: init.headers?.authorization });
      const list = (available[search[1]] || []).filter((n) => !calls.bought.some((b) => b.PhoneNumber === n));
      return new Response(JSON.stringify({ available_phone_numbers: list.map((phone_number) => ({ phone_number })) }));
    }
    if (u.pathname.endsWith('/IncomingPhoneNumbers.json') && init.method === 'POST') {
      if (refuseBuy) return new Response(JSON.stringify({ message: 'insufficient funds' }), { status: 400 });
      const p = Object.fromEntries(new URLSearchParams(String(init.body)));
      calls.bought.push(p);
      return new Response(JSON.stringify({ sid: `PN${++next}`, phone_number: p.PhoneNumber }), { status: 201 });
    }
    return new Response('{}');
  };
  return { fetchImpl, calls };
}

async function setup(t, { autobuyPerDay, available, refuseBuy, countries = ['US'] }) {
  const tw = fakeTwilio({ available, refuseBuy });
  const logs = [];
  const phone = { ...CFG, burner: { enabled: true, pool: ['+15550009001', '+15550009002'], cooldownMs: 60_000, lowWater: 2, autobuyPerDay, autobuyCountries: countries } };
  const relay = await createRelay({ port: 0, dataFile: null, log: (m) => logs.push(String(m)), phone, fetchImpl: tw.fetchImpl, operatorToken: 'op' });
  t.after(() => relay.close());
  const base = `http://127.0.0.1:${relay.port}`;
  const op = (path, body) => fetch(base + path, { method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer op' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const ana = await signIn(relay.port, '@ana.veil');
  t.after(() => ana.ws.close());
  assert.equal((await op('/api/phone/bundles', { handle: '@ana.veil', size: 5, period: 'month' })).status, 200);
  const bought = () => relay.store.db.prepare("SELECT body FROM ledger WHERE kind = 'burner_bought'").all().map((r) => JSON.parse(r.body));
  return { relay, op, ana, tw, logs, bought };
}

test('autobuy: settings from the environment', () => {
  const env = { TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 't', TWILIO_API_KEY_SID: 'SK1', TWILIO_API_KEY_SECRET: 's', TWILIO_TWIML_APP_SID: 'AP1', FABRIC_PUBLIC_URL: 'https://x.test' };
  assert.equal(phoneFromEnv(env).burner.autobuyPerDay, 0, 'off by default');
  const on = phoneFromEnv({ ...env, FABRIC_BURNER_AUTOBUY: '3', FABRIC_BURNER_AUTOBUY_COUNTRIES: 'gb, US,bad1' }).burner;
  assert.equal(on.autobuyPerDay, 3);
  assert.deepEqual(on.autobuyCountries, ['GB', 'US']);
});

test('autobuy: refills the pool to the mark, pointed at the webhooks, recorded in the ledger', async (t) => {
  const { relay, op, ana, tw, bought } = await setup(t, { autobuyPerDay: 5, available: { US: ['+19005550100', '+15550100001', '+15550100002', '+15550100003'] } });
  await ana.ask({ type: 'burner_create' }, 'burner_created'); // 1 free: under the mark of 2
  await relay.autobought();
  const st = await (await op('/api/phone/pool')).json();
  assert.equal(st.free, 2, 'bought back up to the mark');
  assert.deepEqual(st.autobuy, { perDay: 5, boughtToday: 1, countries: ['US'] });
  assert.equal(tw.calls.bought.length, 1);
  const b = tw.calls.bought[0];
  assert.equal(b.PhoneNumber, '+15550100001', 'premium-rate numbers are skipped');
  assert.equal(b.VoiceUrl, 'https://fabric.example.test/api/phone/incoming');
  assert.equal(b.SmsUrl, 'https://fabric.example.test/api/phone/sms');
  assert.deepEqual(tw.calls.searches[0].query, { VoiceEnabled: 'true', SmsEnabled: 'true', PageSize: '10' });
  assert.match(tw.calls.searches[0].auth, /^Basic /);
  assert.deepEqual(bought().map((e) => [e.number, e.country, e.sid]), [['+15550100001', 'US', 'PN1']]);
  assert.ok(relay.verifyLedger().ok ?? relay.verifyLedger());
});

test('autobuy: stops at the daily limit, and falls back to the next country', async (t) => {
  const { relay, op, ana, tw, logs, bought } = await setup(t, { autobuyPerDay: 1, countries: ['GB', 'US'], available: { US: ['+15550100001', '+15550100002'] } });
  await ana.ask({ type: 'burner_create' }, 'burner_created');
  await relay.autobought();
  await ana.ask({ type: 'burner_create' }, 'burner_created');
  await relay.autobought();
  await ana.ask({ type: 'burner_create' }, 'burner_created');
  await relay.autobought();
  assert.equal(tw.calls.bought.length, 1, 'one a day');
  assert.equal(bought()[0].country, 'US', 'GB had nothing, so US');
  assert.ok(logs.some((l) => /today's limit of 1 reached/.test(l)));
  assert.equal((await (await op('/api/phone/pool')).json()).autobuy.boughtToday, 1);
});

test('autobuy: a refused purchase does not use up the day', async (t) => {
  const { relay, op, ana, logs, bought } = await setup(t, { autobuyPerDay: 2, refuseBuy: true, available: { US: ['+15550100001'] } });
  await ana.ask({ type: 'burner_create' }, 'burner_created');
  await relay.autobought();
  assert.equal(bought().length, 0);
  assert.ok(logs.some((l) => /insufficient funds/.test(l)));
  assert.equal((await (await op('/api/phone/pool')).json()).autobuy.boughtToday, 0);
});

test('autobuy: off, nothing is bought and the pool reply is unchanged', async (t) => {
  const { relay, op, ana, tw } = await setup(t, { autobuyPerDay: 0, available: { US: ['+15550100001'] } });
  await ana.ask({ type: 'burner_create' }, 'burner_created');
  await relay.autobought();
  assert.equal(tw.calls.searches.length, 0);
  assert.equal((await (await op('/api/phone/pool')).json()).autobuy, undefined);
});
