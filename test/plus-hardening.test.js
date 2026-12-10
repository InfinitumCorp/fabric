// Plus checkout bookkeeping: open links per account are capped, and a webhook body that parses
// to something other than an object is refused instead of throwing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { openStore } from '../server/store.js';
import { createPlus } from '../server/plus.js';

const SECRET = 'whsec_plustest';
const sign = (body, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${createHmac('sha256', SECRET).update(`${t}.${body}`).digest('hex')}`;

test('plus: at most 5 open checkout links per account, the newest kept', () => {
  const store = openStore(null);
  let t = 1_800_000_000_000;
  const plus = createPlus({ store, log: () => {}, now: () => t++, payments: { mode: 'test', checkoutUrl: 'https://buy.stripe.com/test_abc', webhookSecret: SECRET } });
  const refs = [];
  for (let i = 0; i < 40; i++) refs.push(new URL(plus.checkoutFor('@ana.veil').url).searchParams.get('client_reference_id'));
  plus.checkoutFor('@bob.veil');
  const kept = store.db.prepare('SELECT ref FROM plus_checkouts WHERE handle = ?').all('@ana.veil').map((r) => r.ref);
  assert.deepEqual(kept.sort(), refs.slice(-5).sort());
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM plus_checkouts WHERE handle = ?').get('@bob.veil').n, 1);
});

test('plus: a signed webhook body of null / a number is a 400, not a crash', () => {
  const store = openStore(null);
  const plus = createPlus({ store, log: () => {}, payments: { mode: 'test', checkoutUrl: null, webhookSecret: SECRET } });
  for (const body of ['null', '42', '"x"']) assert.deepEqual(plus.stripeWebhook(body, sign(body)), [400, { error: 'bad json' }]);
});

test('tierOf: only a real plan id picks a plan; prototype names and non-strings are the free plan', async () => {
  const { tierOf, TIERS } = await import('../shared/tiers.js');
  assert.equal(tierOf('plus'), TIERS.plus);
  for (const id of ['constructor', 'toString', '__proto__', 'hasOwnProperty', undefined, null, ['plus'], 'nope']) assert.equal(tierOf(id), TIERS.free, String(id));
});

test('plus: a payment for an account deleted before the webhook is logged and answered 200, not retried for days', () => {
  const store = openStore(null);
  const logs = [];
  const plus = createPlus({ store, log: (l) => logs.push(l), payments: { mode: 'test', checkoutUrl: 'https://buy.stripe.com/test_abc', webhookSecret: SECRET } });
  const ref = new URL(plus.checkoutFor('@gone.veil').url).searchParams.get('client_reference_id');
  const body = JSON.stringify({ id: 'evt_gone1', livemode: false, type: 'checkout.session.completed', data: { object: { id: 'cs_test_1', payment_status: 'paid', client_reference_id: ref, subscription: 'sub_gone' } } });
  assert.deepEqual(plus.stripeWebhook(body, sign(body)), [200, { ignored: 'account no longer exists' }]);
  assert.ok(logs.some((l) => l.includes('evt_gone1') && !l.includes('@gone.veil')));
  // a retry of the same event is a duplicate, and nothing was granted
  assert.deepEqual(plus.stripeWebhook(body, sign(body)), [200, { duplicate: true }]);
  assert.equal(plus.entitlements('@gone.veil').tier, 'free');
  // a renewal of a subscription whose account was deleted later
  store.db.prepare('INSERT INTO plus_sub_ids (sub_id, handle) VALUES (?, ?)').run('sub_old', '@gone.veil');
  const inv = JSON.stringify({ id: 'evt_gone2', livemode: false, type: 'invoice.paid', data: { object: { subscription: 'sub_old', lines: { data: [{ period: { end: Math.floor(Date.now() / 1000) + 86400 * 30 } }] } } } });
  assert.deepEqual(plus.stripeWebhook(inv, sign(inv)), [200, { ignored: 'account no longer exists' }]);
});

test('plus: a burner bundle paid for an account deleted before the webhook is not granted to that handle', () => {
  const store = openStore(null);
  const granted = [];
  const plus = createPlus({ store, log: () => {}, onBundle: (b) => granted.push(b), payments: { mode: 'test', checkoutUrl: null, webhookSecret: SECRET, bundleLinks: { '1:month': 'https://buy.stripe.com/test_one' } } });
  const ref = new URL(plus.bundleCheckoutFor('@gone.veil', 1, 'month').url).searchParams.get('client_reference_id');
  const body = JSON.stringify({ id: 'evt_bgone', livemode: false, type: 'checkout.session.completed', data: { object: { id: 'cs_test_b', payment_status: 'paid', client_reference_id: ref } } });
  assert.deepEqual(plus.stripeWebhook(body, sign(body)), [200, { ignored: 'account no longer exists' }]);
  store.db.prepare("INSERT INTO bundle_subs (sub_id, handle, size, period, bundle_id) VALUES ('sub_b', '@gone.veil', 1, 'month', 'st_x')").run();
  const inv = JSON.stringify({ id: 'evt_bgone2', livemode: false, type: 'invoice.paid', data: { object: { subscription: 'sub_b', lines: { data: [] } } } });
  assert.deepEqual(plus.stripeWebhook(inv, sign(inv)), [200, { ignored: 'account no longer exists' }]);
  assert.deepEqual(granted, []);
});
