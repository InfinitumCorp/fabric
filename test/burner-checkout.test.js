// Buying a burner bundle in the app: a Stripe test-mode link per bundle, and the signed webhook
// adds the bundle (and extends it when a subscription invoice is paid).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import { createRelay } from '../server/relay.js';
import { bundleLinksFromEnv, invoiceSubscription, paymentsFromEnv } from '../server/plus.js';
import { CFG, signIn } from './phone-helpers.js';

const SECRET = 'whsec_burnertest';
const LINKS = { '1:month': 'https://buy.stripe.com/test_one', '5:year': 'https://buy.stripe.com/test_five' };

test('bundle links: only test-mode links for real bundles are kept', () => {
  const logs = [];
  const got = bundleLinksFromEnv(JSON.stringify({
    ...LINKS,
    '3:month': 'https://buy.stripe.com/test_three',   // no such bundle
    '2:week': 'https://buy.stripe.com/test_two',      // no such period
    '2:month': 'https://buy.stripe.com/live_two',     // not test mode
  }), (m) => logs.push(m));
  assert.deepEqual(got, LINKS);
  assert.equal(logs.length, 3);
  assert.deepEqual(bundleLinksFromEnv('not json', () => {}), {});
  assert.deepEqual(bundleLinksFromEnv('', () => {}), {});
  // off and stub modes never offer links
  const env = { FABRIC_BURNER_CHECKOUT_LINKS: JSON.stringify(LINKS) };
  assert.deepEqual(paymentsFromEnv({ ...env, FABRIC_PAYMENTS: 'off' }, () => {}).bundleLinks, {});
  assert.deepEqual(paymentsFromEnv({ ...env, FABRIC_PAYMENTS: 'stub' }, () => {}).bundleLinks, {});
  assert.deepEqual(paymentsFromEnv({ ...env, FABRIC_PAYMENTS: 'test', FABRIC_STRIPE_WEBHOOK_SECRET: SECRET }, () => {}).bundleLinks, LINKS);
});

test('relay: checkout link, paid webhook adds the bundle, invoice extends it, then a line can be taken', async (t) => {
  const pool = ['+15550007001', '+15550007002'];
  const phone = { ...CFG, burner: { enabled: true, pool, cooldownMs: 60_000 } };
  const payments = { mode: 'test', checkoutUrl: null, webhookSecret: SECRET, bundleLinks: LINKS };
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {}, phone, payments });
  t.after(() => relay.close());
  const base = `http://127.0.0.1:${relay.port}`;
  const ana = await signIn(relay.port, '@ana.veil');
  t.after(() => ana.ws.close());

  const st = await ana.ask({ type: 'phone_status' }, 'phone_status');
  assert.deepEqual(st.burners.checkoutBundles.sort(), ['1:month', '5:year']);
  assert.equal(st.burners.slots, 0);

  await assert.rejects(ana.ask({ type: 'burner_checkout', size: 2, period: 'month' }, 'burner_checkout'), /cannot be bought/);
  await assert.rejects(ana.ask({ type: 'burner_checkout', size: 3, period: 'month' }, 'burner_checkout'), /1, 2 or 5/);
  const co = await ana.ask({ type: 'burner_checkout', size: 1, period: 'month' }, 'burner_checkout');
  const u = new URL(co.url);
  assert.equal(u.origin + u.pathname, LINKS['1:month']);
  const ref = u.searchParams.get('client_reference_id');
  assert.match(ref, /^[A-Za-z0-9_-]{20,}$/);
  assert.ok(!co.url.includes('ana'), 'Stripe never sees the +name');

  const hook = (ev) => {
    const body = JSON.stringify(ev);
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac('sha256', SECRET).update(`${ts}.${body}`).digest('hex');
    return fetch(`${base}/api/plus/stripe`, { method: 'POST', body, headers: { 'stripe-signature': `t=${ts},v1=${sig}` } });
  };
  const paid = { id: 'evt_b1', type: 'checkout.session.completed', livemode: false, data: { object: { payment_status: 'paid', id: 'cs_test_b1', client_reference_id: ref, subscription: 'sub_b1' } } };
  const r = await hook(paid);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).bundle, true);
  const pushed = await ana.next((m) => m.type === 'phone_status' && m.burners?.slots === 1);
  assert.equal(pushed.burners.bundles.length, 1);
  const firstEnd = pushed.burners.bundles[0].expiresAt;
  assert.ok(firstEnd > Date.now() + 30 * 86_400_000);
  assert.equal((await (await hook(paid)).json()).duplicate, true, 'events are processed once');

  // the same reference can't be spent twice under a new event id
  assert.equal((await (await hook({ ...paid, id: 'evt_b1_again' })).json()).ignored, 'unknown reference');

  // renewal: same bundle, later end, still one slot
  const end = Math.floor(Date.now() / 1000) + 70 * 86400;
  const renew = await hook({ id: 'evt_b2', type: 'invoice.paid', livemode: false, data: { object: { subscription: 'sub_b1', lines: { data: [{ period: { end } }] } } } });
  assert.equal((await renew.json()).renewed, 'bundle');
  const after = await ana.next((m) => m.type === 'phone_status' && m.burners?.bundles?.[0]?.expiresAt > firstEnd);
  assert.equal(after.burners.slots, 1);
  assert.equal(after.burners.bundles.length, 1);

  // Stripe API 2025-03-31+ ("basil") puts the subscription under parent.subscription_details
  const end2 = end + 40 * 86400;
  const basil = await hook({ id: 'evt_b3', type: 'invoice.paid', livemode: false, data: { object: { parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_b1' } }, lines: { data: [{ period: { end: end2 } }] } } } });
  assert.equal((await basil.json()).renewed, 'bundle');
  const later = await ana.next((m) => m.type === 'phone_status' && m.burners?.bundles?.[0]?.expiresAt > after.burners.bundles[0].expiresAt);
  assert.equal(later.burners.slots, 1);

  const line = await ana.ask({ type: 'burner_create' }, 'burner_created');
  assert.ok(pool.includes(line.line));
});

test('invoice subscription: old and new Stripe API shapes', () => {
  assert.equal(invoiceSubscription({ subscription: 'sub_1' }), 'sub_1');
  assert.equal(invoiceSubscription({ subscription: { id: 'sub_2' } }), 'sub_2');
  assert.equal(invoiceSubscription({ parent: { subscription_details: { subscription: 'sub_3' } } }), 'sub_3');
  assert.equal(invoiceSubscription({ subscription: null, parent: null }), null);
  assert.equal(invoiceSubscription({}), null);
  assert.equal(invoiceSubscription(undefined), null);
});

test('relay: with burner numbers off, bundle checkout is not offered', async (t) => {
  const payments = { mode: 'test', checkoutUrl: null, webhookSecret: SECRET, bundleLinks: LINKS };
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {}, phone: { ...CFG }, payments });
  t.after(() => relay.close());
  const ana = await signIn(relay.port, '@ana.veil');
  t.after(() => ana.ws.close());
  await assert.rejects(ana.ask({ type: 'burner_checkout', size: 1, period: 'month' }, 'burner_checkout'), /not available/);
  assert.deepEqual(relay.plus.bundleOffers(), []);
});

test('relay: a webhook body is checked byte for byte, even when a UTF-8 character is split across chunks', async (t) => {
  const payments = { mode: 'test', checkoutUrl: null, webhookSecret: SECRET, bundleLinks: {} };
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {}, payments });
  t.after(() => relay.close());
  const body = Buffer.from(JSON.stringify({ id: 'evt_utf8', type: 'customer.updated', livemode: false, data: { object: { name: 'Анна Müller 東京' } } }));
  const ts = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', SECRET).update(`${ts}.`).update(body).digest('hex');
  const cut = body.indexOf(Buffer.from('н')) + 1; // inside a two-byte character
  const { status, json } = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: relay.port, path: '/api/plus/stripe', method: 'POST', headers: { 'stripe-signature': `t=${ts},v1=${sig}`, 'transfer-encoding': 'chunked' } }, (res) => {
      let out = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { out += c; });
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(out) }));
    });
    req.on('error', reject);
    req.write(body.subarray(0, cut));
    setTimeout(() => req.end(body.subarray(cut)), 50);
  });
  assert.equal(status, 200, JSON.stringify(json));
  assert.equal(json.ignored, 'customer.updated');
});
