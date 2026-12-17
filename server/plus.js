// FabriC++ Plus: plans, entitlements and (test-mode only) checkout.
//
// The relay decides what an account may do from `plus_subs`. A subscription gets there one of
// three ways:
//   - an operator grant (POST /api/plus/grants), for payments taken elsewhere;
//   - a Stripe TEST MODE checkout: the app opens FABRIC_PLUS_CHECKOUT_URL (a buy.stripe.com/test_…
//     Payment Link) with an opaque client_reference_id, and Stripe's signed webhook
//     (POST /api/plus/stripe) grants the plan. Stripe never sees the +name; the relay never sees
//     a card. Events with livemode=true are refused: going live is a deliberate code change;
//   - FABRIC_PAYMENTS=stub: a button in the app grants Plus for 30 days with no payment at all
//     (development and demos).
//
//   FABRIC_PAYMENTS                 off (default) | test | stub. 'live' is refused on purpose.
//   FABRIC_PLUS_CHECKOUT_URL        Stripe test-mode Payment Link (https://buy.stripe.com/test_…)
//   FABRIC_STRIPE_WEBHOOK_SECRET    whsec_… of the test-mode webhook endpoint
//   FABRIC_BURNER_CHECKOUT_LINKS    JSON {"1:month": "https://buy.stripe.com/test_…", "5:year": …}: one
//                                   test-mode Payment Link per burner bundle. The same webhook grants
//                                   the bundle (and extends it on each paid invoice of a subscription).

import { createHash, createHmac, randomBytes } from 'node:crypto';
import { BUNDLES } from '../shared/burner.js';
import { isValidHandle } from '../shared/crypto.js';
import { TIERS, tierOf } from '../shared/tiers.js';

const DAY = 24 * 3600 * 1000;
const CHECKOUT_TTL = DAY;
// open checkout links kept per account (older ones are forgotten), so a device can't fill the table
const MAX_OPEN_CHECKOUTS = 5;
const STRIPE_TOLERANCE_S = 300;
// Stripe retries a webhook for up to 3 days; event ids are kept a while longer, then dropped.
const EVENT_TTL = 30 * DAY;
const TEST_CHECKOUT_RE = /^https:\/\/(buy\.stripe\.com\/test_[A-Za-z0-9]+|checkout\.stripe\.com\/c\/pay\/cs_test_[A-Za-z0-9_#%-]+)$/;

/**
 * The subscription an invoice belongs to. API versions from 2025-03-31 ("basil") moved it from
 * `invoice.subscription` to `invoice.parent.subscription_details.subscription`.
 */
export function invoiceSubscription(o) {
  const s = o?.subscription ?? o?.parent?.subscription_details?.subscription;
  if (typeof s === 'string') return s;
  return typeof s?.id === 'string' ? s.id : null;
}

export const BUNDLE_KEY_RE = /^([0-9]+):(month|year)$/;

/** FABRIC_BURNER_CHECKOUT_LINKS: {"size:period": test-mode link}. Anything else is dropped. */
export function bundleLinksFromEnv(raw, log = console.log) {
  if (!raw) return {};
  let obj;
  try { obj = JSON.parse(raw); } catch { log('[plus] FABRIC_BURNER_CHECKOUT_LINKS ignored: not JSON'); return {}; }
  const out = {};
  for (const [k, v] of Object.entries(obj && typeof obj === 'object' ? obj : {})) {
    const m = BUNDLE_KEY_RE.exec(k);
    if (!m || !BUNDLES.includes(Number(m[1]))) { log(`[plus] burner checkout link "${k}" ignored: keys are size:period with size ${BUNDLES.join(', ')}`); continue; }
    if (!TEST_CHECKOUT_RE.test(String(v))) { log(`[plus] burner checkout link "${k}" ignored: only Stripe test-mode links are accepted`); continue; }
    out[k] = String(v);
  }
  return out;
}

export function paymentsFromEnv(env = process.env, log = console.log) {
  const mode = String(env.FABRIC_PAYMENTS || 'off').toLowerCase();
  if (mode === 'live') {
    log('[plus] FABRIC_PAYMENTS=live is not supported: payments stay off until live mode is built and reviewed');
    return { mode: 'off', checkoutUrl: null, webhookSecret: null, bundleLinks: {} };
  }
  if (!['off', 'test', 'stub'].includes(mode)) return { mode: 'off', checkoutUrl: null, webhookSecret: null, bundleLinks: {} };
  const url = String(env.FABRIC_PLUS_CHECKOUT_URL || '');
  if (mode === 'test' && url && !TEST_CHECKOUT_RE.test(url)) log('[plus] FABRIC_PLUS_CHECKOUT_URL ignored: only Stripe test-mode links (buy.stripe.com/test_…) are accepted');
  const secret = String(env.FABRIC_STRIPE_WEBHOOK_SECRET || '');
  return {
    mode,
    checkoutUrl: mode === 'test' && TEST_CHECKOUT_RE.test(url) ? url : null,
    webhookSecret: mode === 'test' && /^whsec_[A-Za-z0-9]+$/.test(secret) ? secret : null,
    bundleLinks: mode === 'test' ? bundleLinksFromEnv(env.FABRIC_BURNER_CHECKOUT_LINKS, log) : {},
  };
}

/** Stripe-Signature: t=<unix>,v1=<hex hmac of "t.body">. */
export function verifyStripeSignature(header, body, secret, now = Date.now()) {
  const parts = Object.fromEntries(String(header || '').split(',').map((p) => p.split('=')).filter((p) => p.length === 2).map(([k, v]) => [k.trim(), v.trim()]));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || Math.abs(now / 1000 - t) > STRIPE_TOLERANCE_S) return false;
  const want = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  const sigs = String(header).split(',').filter((p) => p.trim().startsWith('v1=')).map((p) => p.trim().slice(3));
  return sigs.some((s) => s.length === want.length && createHmac('sha256', 'cmp').update(s).digest('hex') === createHmac('sha256', 'cmp').update(want).digest('hex'));
}

/**
 * @param {object} o
 * @param {(b: {handle: string, size: number, period: string, id: string, expiresAt: number}) => void} [o.onBundle]
 *   records a paid burner bundle (the phone service's grant); without it bundle checkout is off
 */
export function createPlus({ store, payments = { mode: 'off' }, log = console.log, now = () => Date.now(), onChange = () => {}, onBundle = null }) {
  const db = store.db;
  db.exec(`
CREATE TABLE IF NOT EXISTS plus_subs (handle TEXT PRIMARY KEY, tier TEXT NOT NULL, source TEXT NOT NULL, ref TEXT, sub_id TEXT,
  started_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, badge INTEGER NOT NULL DEFAULT 1);
CREATE INDEX IF NOT EXISTS plus_subs_sub ON plus_subs (sub_id);
CREATE TABLE IF NOT EXISTS plus_checkouts (ref TEXT PRIMARY KEY, handle TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS plus_events (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bundle_checkouts (ref TEXT PRIMARY KEY, handle TEXT NOT NULL, size INTEGER NOT NULL, period TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bundle_subs (sub_id TEXT PRIMARY KEY, handle TEXT NOT NULL, size INTEGER NOT NULL, period TEXT NOT NULL, bundle_id TEXT NOT NULL);
-- every Stripe subscription that pays for an account's plan (plus_subs.sub_id keeps only the latest)
CREATE TABLE IF NOT EXISTS plus_sub_ids (sub_id TEXT PRIMARY KEY, handle TEXT NOT NULL);
`);
  const bundleLinks = payments.bundleLinks || {};
  /** Which bundles can be bought here, as "size:period" keys. */
  const bundleOffers = () => (onBundle && payments.mode === 'test' && payments.webhookSecret ? Object.keys(bundleLinks) : []);
  const periodMs = (period) => (period === 'year' ? 366 : 31) * DAY;
  /** A bundle id the store accepts, the same for every renewal of one purchase. */
  const bundleId = (stripeId) => 'st_' + createHash('sha256').update(String(stripeId)).digest('base64url').slice(0, 22);
  const row = (h) => db.prepare('SELECT * FROM plus_subs WHERE handle = ?').get(String(h));

  /** The plan in force for `handle` right now, with its limits. */
  function entitlements(handle) {
    const r = row(handle);
    const active = r && r.expires_at > now() && Object.hasOwn(TIERS, r.tier);
    const t = tierOf(active ? r.tier : 'free');
    return { ...t, tier: t.id, expiresAt: active ? r.expires_at : null, source: active ? r.source : null, showBadge: active ? Boolean(r.badge) : false };
  }

  /** Give `handle` the plan until `until` (extends, never shortens, unless `replace`). */
  function grant(handle, tier, until, { source, ref = null, subId = null, replace = false } = {}) {
    if (!isValidHandle(handle) || !store.getList(handle)) throw Object.assign(new Error('unknown handle'), { status: 400 });
    if (typeof tier !== 'string' || !Object.hasOwn(TIERS, tier)) throw Object.assign(new Error('unknown plan'), { status: 400 });
    const cur = row(handle);
    const expires = replace || !cur || cur.tier !== tier ? until : Math.max(until, cur.expires_at);
    db.prepare(`INSERT INTO plus_subs (handle, tier, source, ref, sub_id, started_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (handle) DO UPDATE SET tier = excluded.tier, source = excluded.source, ref = excluded.ref,
      sub_id = COALESCE(excluded.sub_id, plus_subs.sub_id), expires_at = excluded.expires_at`)
      .run(handle, tier, source, ref, subId, now(), expires);
    if (subId) db.prepare('INSERT INTO plus_sub_ids (sub_id, handle) VALUES (?, ?) ON CONFLICT (sub_id) DO NOTHING').run(subId, handle);
    log(`[plus] ${tier} for ${handle} until ${new Date(expires).toISOString()} (${source})`);
    onChange(handle);
    return entitlements(handle);
  }

  function status(handle) {
    return {
      type: 'plus_status', plan: entitlements(handle), payments: payments.mode,
      checkout: payments.mode === 'stub' || Boolean(payments.checkoutUrl),
    };
  }

  /** A link to pay on Stripe (test mode), carrying an opaque reference instead of the +name. */
  function checkoutFor(handle) {
    if (payments.mode === 'stub') return { stub: true };
    if (!payments.checkoutUrl) return null;
    db.prepare('DELETE FROM plus_checkouts WHERE created_at < ?').run(now() - CHECKOUT_TTL);
    const ref = randomBytes(16).toString('base64url');
    db.prepare('INSERT INTO plus_checkouts (ref, handle, created_at) VALUES (?, ?, ?)').run(ref, handle, now());
    db.prepare(`DELETE FROM plus_checkouts WHERE handle = ? AND ref NOT IN
      (SELECT ref FROM plus_checkouts WHERE handle = ? ORDER BY created_at DESC, rowid DESC LIMIT ${MAX_OPEN_CHECKOUTS})`).run(handle, handle);
    const u = new URL(payments.checkoutUrl);
    u.searchParams.set('client_reference_id', ref);
    return { url: u.toString(), testMode: true };
  }

  /** A link to pay for a burner bundle on Stripe (test mode), with an opaque reference. */
  function bundleCheckoutFor(handle, size, period) {
    const key = `${size}:${period}`;
    if (!bundleOffers().includes(key)) return null;
    db.prepare('DELETE FROM bundle_checkouts WHERE created_at < ?').run(now() - CHECKOUT_TTL);
    const ref = randomBytes(16).toString('base64url');
    db.prepare('INSERT INTO bundle_checkouts (ref, handle, size, period, created_at) VALUES (?, ?, ?, ?, ?)').run(ref, handle, size, period, now());
    db.prepare(`DELETE FROM bundle_checkouts WHERE handle = ? AND ref NOT IN
      (SELECT ref FROM bundle_checkouts WHERE handle = ? ORDER BY created_at DESC, rowid DESC LIMIT ${MAX_OPEN_CHECKOUTS})`).run(handle, handle);
    const u = new URL(bundleLinks[key]);
    u.searchParams.set('client_reference_id', ref);
    return { url: u.toString(), testMode: true, size, period };
  }

  function bundlePaid({ handle, size, period, stripeId, subId, until }) {
    if (!onBundle) { log(`[plus] a burner bundle was paid for ${handle} but burner numbers are off; grant it by hand`); return false; }
    const id = bundleId(subId || stripeId);
    onBundle({ handle, size, period, id, expiresAt: until });
    if (subId) {
      db.prepare('INSERT INTO bundle_subs (sub_id, handle, size, period, bundle_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT (sub_id) DO NOTHING').run(subId, handle, size, period, id);
    }
    log(`[plus] burner bundle ${size}/${period} for ${handle} until ${new Date(until).toISOString()}`);
    return true;
  }

  /** Stripe webhook (test mode). Returns [status, body]. */
  function stripeWebhook(rawBody, signature) {
    if (payments.mode !== 'test' || !payments.webhookSecret) return [404, { error: 'payments are not in test mode' }];
    if (!verifyStripeSignature(signature, rawBody, payments.webhookSecret, now())) return [400, { error: 'bad signature' }];
    let ev;
    try { ev = JSON.parse(rawBody); } catch { return [400, { error: 'bad json' }]; }
    if (!ev || typeof ev !== 'object') return [400, { error: 'bad json' }];
    if (ev.livemode !== false) return [400, { error: 'live-mode events are refused: this relay only takes test payments' }];
    if (typeof ev.id !== 'string' || db.prepare('SELECT 1 FROM plus_events WHERE id = ?').get(ev.id)) return [200, { duplicate: true }];
    // one transaction: if granting throws, the event id and the checkout row come back, Stripe gets
    // an error and retries, and the retry is not taken for a duplicate
    return store.tx(() => {
      db.prepare('DELETE FROM plus_events WHERE at < ?').run(now() - EVENT_TTL);
      db.prepare('INSERT INTO plus_events (id, at) VALUES (?, ?)').run(ev.id, now());
      return stripeEvent(ev);
    });
  }

  /**
   * Whether the account a payment is for still exists. One deleted between checkout and the
   * webhook can't be granted anything: grant() would throw on every retry, so Stripe would get an
   * error and retry for days. The payment is logged (its event id, no +name) for a refund instead.
   */
  function paidFor(handle, ev) {
    if (isValidHandle(handle) && store.getList(handle)) return true;
    log(`[plus] payment ${String(ev.id).slice(0, 80)} is for an account that no longer exists; refund it in Stripe`);
    return false;
  }

  function stripeEvent(ev) {
    const o = ev.data?.object || {};
    // "completed" also comes for delayed methods (bank debits) before the money is in; those are
    // granted on checkout.session.async_payment_succeeded instead
    if (ev.type === 'checkout.session.completed' && o.payment_status !== 'paid' && o.payment_status !== 'no_payment_required') {
      return [200, { ignored: 'payment not complete yet' }];
    }
    if (ev.type === 'checkout.session.completed' || ev.type === 'checkout.session.async_payment_succeeded') {
      const ref = typeof o.client_reference_id === 'string' ? o.client_reference_id : null;
      const b = ref && db.prepare('SELECT handle, size, period FROM bundle_checkouts WHERE ref = ?').get(ref);
      if (b) {
        db.prepare('DELETE FROM bundle_checkouts WHERE ref = ?').run(ref);
        if (!paidFor(b.handle, ev)) return [200, { ignored: 'account no longer exists' }];
        const ok = bundlePaid({ handle: b.handle, size: b.size, period: b.period, stripeId: String(o.id || ref), subId: typeof o.subscription === 'string' ? o.subscription : null, until: now() + periodMs(b.period) });
        return [200, ok ? { bundle: true } : { ignored: 'burner numbers are off' }];
      }
      const c = ref && db.prepare('SELECT handle FROM plus_checkouts WHERE ref = ?').get(ref);
      if (!c) return [200, { ignored: 'unknown reference' }];
      db.prepare('DELETE FROM plus_checkouts WHERE ref = ?').run(o.client_reference_id);
      if (!paidFor(c.handle, ev)) return [200, { ignored: 'account no longer exists' }];
      grant(c.handle, 'plus', now() + 31 * DAY, { source: 'stripe-test', ref: String(o.id || '').slice(0, 80), subId: typeof o.subscription === 'string' ? o.subscription : null });
      return [200, { granted: true }];
    }
    const invoiceSub = ev.type === 'invoice.paid' ? invoiceSubscription(o) : null;
    if (invoiceSub) {
      const end = Number(o.lines?.data?.[0]?.period?.end) * 1000;
      const bs = db.prepare('SELECT handle, size, period FROM bundle_subs WHERE sub_id = ?').get(invoiceSub);
      if (bs) {
        const until = Number.isFinite(end) && end > now() ? end + DAY : now() + periodMs(bs.period);
        if (!paidFor(bs.handle, ev)) return [200, { ignored: 'account no longer exists' }];
        bundlePaid({ handle: bs.handle, size: bs.size, period: bs.period, subId: invoiceSub, until });
        return [200, { renewed: 'bundle' }];
      }
      const r = db.prepare('SELECT handle FROM plus_sub_ids WHERE sub_id = ?').get(invoiceSub)
        || db.prepare('SELECT handle FROM plus_subs WHERE sub_id = ?').get(invoiceSub);
      if (!r) return [200, { ignored: 'unknown subscription' }];
      if (!paidFor(r.handle, ev)) return [200, { ignored: 'account no longer exists' }];
      grant(r.handle, 'plus', Number.isFinite(end) && end > now() ? end + DAY : now() + 31 * DAY, { source: 'stripe-test', subId: invoiceSub });
      return [200, { renewed: true }];
    }
    if (ev.type === 'customer.subscription.deleted' && typeof o.id === 'string') {
      // the plan runs to the end of what was paid; nothing to do but stop renewing
      return [200, { noted: true }];
    }
    return [200, { ignored: ev.type }];
  }

  function stubActivate(handle) {
    if (payments.mode !== 'stub') return null;
    return grant(handle, 'plus', now() + 30 * DAY, { source: 'stub' });
  }

  function setBadge(handle, show) {
    db.prepare('UPDATE plus_subs SET badge = ? WHERE handle = ?').run(show ? 1 : 0, handle);
    onChange(handle);
  }

  /** Which of these accounts show the Plus mark. Plan details stay private. */
  function badges(handles) {
    return handles.filter((h) => isValidHandle(h)).filter((h) => entitlements(h).showBadge);
  }

  return {
    entitlements, grant, status, checkoutFor, bundleCheckoutFor, bundleOffers, stripeWebhook, stubActivate, setBadge, badges,
    list: (limit = 200) => db.prepare('SELECT handle, tier, source, started_at AS startedAt, expires_at AS expiresAt FROM plus_subs ORDER BY started_at DESC LIMIT ?').all(limit),
    /** End the plan. False when there was none to end. */
    revoke: (handle) => {
      const ended = db.prepare('DELETE FROM plus_subs WHERE handle = ?').run(String(handle)).changes > 0;
      if (ended) onChange(handle);
      return ended;
    },
  };
}
