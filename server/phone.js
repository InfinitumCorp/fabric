// FABRIC Phone: a real phone number per account, through Twilio. Calls to and from ordinary phones
// (in the browser via the Twilio Voice SDK), voicemail, and SMS.
//
// This leaves FABRIC's end-to-end encryption on the phone network: Twilio and the carriers see
// audio and texts in the clear. The relay does not keep that history. Each event is sealed to the
// account's devices (shared/sealbox.js) and only the box is stored, for 30 days. Voicemail audio
// is fetched, sealed the same way, and deleted from Twilio. The app says the phone network itself
// is not end-to-end encrypted wherever phone calls appear.
//
// Configuration (all required to turn it on):
//   TWILIO_ACCOUNT_SID     AC…   the account
//   TWILIO_AUTH_TOKEN             checks that webhooks really come from Twilio
//   TWILIO_API_KEY_SID     SK…   signs browser access tokens and calls the REST API
//   TWILIO_API_KEY_SECRET
//   TWILIO_TWIML_APP_SID   AP…   its Voice URL is {FABRIC_PUBLIC_URL}/api/phone/voice
//   FABRIC_PUBLIC_URL             public https URL of this relay, as Twilio sees it
// Optional:
//   FABRIC_PHONE_COUNTRIES        allowed calling-code prefixes for outgoing calls/texts (default +1)
//   FABRIC_PHONE_NUMBERS          JSON {"+15551234567": "@ana.veil"} assigned at start
// Burner numbers (add-on, off until FABRIC_BURNERS=1; see shared/burner.js):
//   FABRIC_BURNERS                1 turns burner numbers on (they are out of the app for now)
//   FABRIC_BURNER_POOL            comma-separated numbers bought for lending out as burners
//   FABRIC_BURNER_COOLDOWN_DAYS   how long a burned number rests before anyone else gets it (default 90)
//   FABRIC_BURNER_CHECKOUT_URL    https page where people buy bundles (shown in the app)
//   FABRIC_BURNER_CHECKOUT_LINKS  Stripe test-mode links per bundle (server/plus.js): `burner_checkout`
//   FABRIC_BURNER_AUTOBUY         buy numbers from Twilio when the pool is under FABRIC_BURNER_POOL_LOW:
//                                 at most this many a UTC day across all relay processes (off by default;
//                                 this spends money on the Twilio account)
//   FABRIC_BURNER_AUTOBUY_COUNTRIES  ISO country codes to buy local numbers in, tried in order (default US)
// Each purchased number's Voice URL is {FABRIC_PUBLIC_URL}/api/phone/incoming and its Messaging
// URL is {FABRIC_PUBLIC_URL}/api/phone/sms (both HTTP POST).

import { callingCode, CALLING_CODE_RE } from '../shared/calling-code.js';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { isPublicJwk, isValidHandle } from '../shared/crypto.js';
import { DEVICE_ID_RE } from '../shared/devices.js';
import { isPhoneBox, sealToDevices } from '../shared/sealbox.js';
import { Buckets } from './limits.js';
import { BUNDLES } from '../shared/burner.js';
import { burnCodeHash, checkBurnCode } from '../shared/burn-code.js';
import { readBody, parseJson } from './body.js';
import { openText } from './atrest.js';

// Calls to Twilio's REST API give up after this long instead of hanging a request.
const TWILIO_TIMEOUT_MS = 20_000;

export const E164_RE = /^\+[1-9]\d{6,14}$/;
export const PHONE_LOG_TTL_MS = 30 * 24 * 3600 * 1000;
const RING_SECONDS = 25;
const VOICEMAIL_SECONDS = 120;
const MAX_SMS = 1600;
const MAX_RECORDING_BYTES = 4 * 1024 * 1024;
const API = 'https://api.twilio.com/2010-04-01';

export function phoneFromEnv(env = process.env) {
  const cfg = {
    accountSid: env.TWILIO_ACCOUNT_SID,
    authToken: env.TWILIO_AUTH_TOKEN,
    apiKey: env.TWILIO_API_KEY_SID,
    apiSecret: env.TWILIO_API_KEY_SECRET,
    appSid: env.TWILIO_TWIML_APP_SID,
    publicUrl: env.FABRIC_PUBLIC_URL?.replace(/\/+$/, ''),
    // calling codes only: a bare '+' (or '1' without it) would let calls and texts reach every
    // country, or none, and the app takes the first one as the country of numbers typed without a code
    countries: (env.FABRIC_PHONE_COUNTRIES || '+1').split(',').map((s) => s.trim()).filter((c) => /^\+[1-9]\d{0,2}$/.test(c)),
    numbers: {},
    burner: {
      enabled: env.FABRIC_BURNERS === '1',
      pool: (env.FABRIC_BURNER_POOL || '').split(',').map((s) => s.trim()).filter((n) => E164_RE.test(n)),
      cooldownMs: Math.max(0, Number(env.FABRIC_BURNER_COOLDOWN_DAYS ?? 90) || 0) * 86_400_000,
      checkoutUrl: /^https:\/\/[^\s"<>]+$/.test(env.FABRIC_BURNER_CHECKOUT_URL || '') ? env.FABRIC_BURNER_CHECKOUT_URL : null,
      lowWater: Math.max(0, Math.floor(Number(env.FABRIC_BURNER_POOL_LOW) || 0)),
      alertUrl: /^https:\/\/[^\s"<>]+$/.test(env.FABRIC_BURNER_POOL_ALERT_URL || '') ? env.FABRIC_BURNER_POOL_ALERT_URL : null,
      autobuyPerDay: Math.max(0, Math.floor(Number(env.FABRIC_BURNER_AUTOBUY) || 0)),
      autobuyCountries: (env.FABRIC_BURNER_AUTOBUY_COUNTRIES || 'US').split(',').map((s) => s.trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c)),
    },
  };
  try { cfg.numbers = JSON.parse(env.FABRIC_PHONE_NUMBERS || '{}'); } catch { /* ignored: bad JSON */ }
  const required = ['accountSid', 'authToken', 'apiKey', 'apiSecret', 'appSid', 'publicUrl'];
  return required.every((k) => cfg[k]) ? cfg : null;
}

// ---------- Twilio formats ----------
const b64url = (buf) => Buffer.from(buf).toString('base64url');

/** A Twilio Access Token (JWT) with a Voice grant for one client identity. */
export function accessToken(cfg, identity, { ttl = 3600, now = Date.now() } = {}) {
  const iat = Math.floor(now / 1000);
  const header = { alg: 'HS256', typ: 'JWT', cty: 'twilio-fpa;v=1' };
  const payload = {
    jti: `${cfg.apiKey}-${iat}`,
    iss: cfg.apiKey,
    sub: cfg.accountSid,
    iat,
    nbf: iat,
    exp: iat + ttl,
    grants: { identity, voice: { incoming: { allow: true }, outgoing: { application_sid: cfg.appSid } } },
  };
  const body = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  return `${body}.${b64url(createHmac('sha256', cfg.apiSecret).update(body).digest())}`;
}

/** Twilio's webhook signature: HMAC-SHA1(url + each POST param name+value, sorted by name). */
export function twilioSignature(authToken, url, params) {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join('');
  return createHmac('sha1', authToken).update(data).digest('base64');
}

export function validSignature(authToken, url, params, signature) {
  if (!signature) return false;
  const a = Buffer.from(twilioSignature(authToken, url, params));
  const b = Buffer.from(String(signature));
  return a.length === b.length && timingSafeEqual(a, b);
}

const esc = (s) => String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]);
const twiml = (inner = '') => `<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`;

/** A FABRIC handle as a Twilio client identity (letters, digits, underscore) and back. */
export const identityOf = (handle) => handle.replace(/^@/, '').replace(/\.veil$/, '');
export const handleOfIdentity = (id) => {
  const h = `@${String(id).replace(/^client:/, '')}.veil`;
  return isValidHandle(h) ? h : null;
};

// Premium-rate and shared-cost ranges in the countries a relay is likely to allow, so a hijacked
// account can't run up charges: US/Canada 900 and 976, UK 09 and 087x, Germany 0900 and 0137,
// France 089x, Italy 89x, Spain 80x and 90x, Australia 190x, Russia 809.
const PREMIUM_RE = /^\+(1(900|976)|44(9|87)|49(900|137)|33(89)|39(89)|34(80[3-7]|90[57])|61(19)|7(809))/;

export function dialable(number, countries) {
  if (!E164_RE.test(number)) return false;
  if (PREMIUM_RE.test(number)) return false; // premium-rate lines
  return countries.some((p) => number.startsWith(p));
}

// ---------- the phone service ----------
/**
 * @param {object} o
 * @param {object} o.cfg       from phoneFromEnv
 * @param {object} o.store     relay store
 * @param {(handle: string, msg: object) => void} o.notify  push to every online device of an account
 * @param {typeof fetch} [o.fetchImpl]
 * @param {{bundleCheckoutFor: Function, bundleOffers: Function}} [o.bundleCheckout]  Stripe links (server/plus.js)
 * @param {(handle: string) => boolean} [o.blocked]  accounts that may not call or be called (suspended)
 */
export function createPhone({ cfg, store, notify, log = console.log, fetchImpl = globalThis.fetch, bundleCheckout = null, blocked = () => false }) {
  for (const [number, handle] of Object.entries(cfg.numbers || {})) {
    if (E164_RE.test(number) && isValidHandle(handle)) store.assignNumber(number, handle);
  }
  const burnerCfg = { enabled: false, pool: [], cooldownMs: 90 * 86_400_000, checkoutUrl: null, lowWater: 0, alertUrl: null, autobuyPerDay: 0, autobuyCountries: ['US'], ...cfg.burner };
  if (burnerCfg.enabled) for (const n of burnerCfg.pool) store.addToPool(n);

  // Pool running low: the operator buys numbers (nothing is bought here). A warning in the log and,
  // with FABRIC_BURNER_POOL_ALERT_URL, a POST there: once when free numbers drop under the mark,
  // again at most daily while they stay under it. Nothing about accounts is sent.
  const POOL_ALERT_EVERY_MS = 86_400_000;
  let poolAlertAt = 0;
  let lastBuy = Promise.resolve(0); // tests wait on it
  function poolState(now = Date.now()) {
    const st = store.poolStats(now);
    const out = { ...st, lowWater: burnerCfg.lowWater, low: burnerCfg.lowWater > 0 && st.free < burnerCfg.lowWater };
    if (burnerCfg.autobuyPerDay) {
      const used = Number(store.db.prepare('SELECT value FROM meta WHERE key = ?').get(`burner_autobuy:${new Date(now).toISOString().slice(0, 10)}`)?.value || 0);
      out.autobuy = { perDay: burnerCfg.autobuyPerDay, boughtToday: used, countries: burnerCfg.autobuyCountries };
    }
    return out;
  }
  // Buying numbers (FABRIC_BURNER_AUTOBUY=n): while the pool is low, local numbers with voice and
  // SMS are bought from Twilio, pointed at this relay's webhooks and added to the pool, at most n a
  // UTC day. The day's count is kept in the database, so several relay processes share one budget.
  // Every purchase goes in the ledger. Failures are logged and retried at the next pool check.
  let buying = false;
  const dayKey = (now) => `burner_autobuy:${new Date(now).toISOString().slice(0, 10)}`;
  /** Take one purchase from today's budget; false when it is used up. */
  const reserve = (now) => store.tx(() => {
    const k = dayKey(now);
    const used = Number(store.db.prepare('SELECT value FROM meta WHERE key = ?').get(k)?.value || 0);
    if (used >= burnerCfg.autobuyPerDay) return false;
    store.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(k, String(used + 1));
    return true;
  });
  const unreserve = (now) => store.tx(() => {
    const k = dayKey(now);
    const used = Number(store.db.prepare('SELECT value FROM meta WHERE key = ?').get(k)?.value || 0);
    if (used > 0) store.db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(String(used - 1), k);
  });
  async function buyOne(country) {
    const q = new URLSearchParams({ VoiceEnabled: 'true', SmsEnabled: 'true', PageSize: '10' });
    const r = await fetchImpl(`${API}/Accounts/${cfg.accountSid}/AvailablePhoneNumbers/${country}/Local.json?${q}`, { headers: { authorization: auth }, signal: AbortSignal.timeout(15_000) });
    const found = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`search in ${country}: ${String(found.message || r.status).slice(0, 200)}`);
    const number = (found.available_phone_numbers || []).map((a) => a.phone_number)
      .find((n) => E164_RE.test(String(n)) && !PREMIUM_RE.test(n));
    if (!number) return null;
    const b = await fetchImpl(`${API}/Accounts/${cfg.accountSid}/IncomingPhoneNumbers.json`, {
      method: 'POST',
      headers: { authorization: auth, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        PhoneNumber: number,
        VoiceUrl: `${cfg.publicUrl}/api/phone/incoming`, VoiceMethod: 'POST',
        SmsUrl: `${cfg.publicUrl}/api/phone/sms`, SmsMethod: 'POST',
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const bought = await b.json().catch(() => ({}));
    if (!b.ok) throw new Error(`buying ${number}: ${String(bought.message || b.status).slice(0, 200)}`);
    return { number: String(bought.phone_number || number), sid: String(bought.sid || '') };
  }
  async function autobuy() {
    if (buying || !burnerCfg.autobuyPerDay) return 0;
    buying = true;
    let n = 0;
    try {
      while (poolState().low) {
        const now = Date.now();
        if (!reserve(now)) { log(`[phone] burner autobuy: today's limit of ${burnerCfg.autobuyPerDay} reached`); break; }
        let got = null;
        for (const country of burnerCfg.autobuyCountries) {
          try { got = await buyOne(country); } catch (e) { log(`[phone] burner autobuy: ${e.message}`); }
          if (got) { got.country = country; break; }
        }
        if (!got) { unreserve(now); break; } // nothing found or Twilio refused: try again at the next check
        store.addToPool(got.number);
        store.appendLedger({ kind: 'burner_bought', number: got.number, country: got.country, sid: got.sid });
        log(`[phone] burner autobuy: bought ${got.number} (${got.country})`);
        n++;
      }
    } finally { buying = false; }
    return n;
  }
  function checkPool(now = Date.now()) {
    if (!burnerCfg.enabled || !burnerCfg.lowWater) return null;
    const st = poolState(now);
    if (!st.low) { poolAlertAt = 0; return null; }
    if (burnerCfg.autobuyPerDay) lastBuy = autobuy().catch((e) => log(`[phone] burner autobuy: ${e.message}`));
    // (an alert stamped ahead of a clock that was set back does not hold the next one off)
    if (poolAlertAt && now - poolAlertAt >= 0 && now - poolAlertAt < POOL_ALERT_EVERY_MS) return null;
    poolAlertAt = now;
    log(`[phone] burner pool low: ${st.free} free of ${st.total} (mark ${st.lowWater}); buy numbers and add them with POST /api/phone/pool`);
    const alert = { event: 'burner_pool_low', free: st.free, total: st.total, lent: st.lent, lowWater: st.lowWater, at: now };
    if (burnerCfg.alertUrl) {
      Promise.resolve()
        .then(() => fetchImpl(burnerCfg.alertUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(alert), signal: AbortSignal.timeout(10_000) }))
        .catch((e) => log(`[phone] pool alert not sent: ${e.message}`));
    }
    return alert;
  }
  const buckets = {
    token: new Buckets(10, 10 / 60),        // access tokens per device
    call: new Buckets(10, 30 / 3600),       // outgoing calls per account: 10 at once, 30 an hour
    sms: new Buckets(20, 60 / 3600),        // texts per account
    fetchVm: new Buckets(10, 30 / 60),
    // incoming texts and calls written to an account's history: anyone can text a number, so a
    // flood must not grow the history (and the sealing work) without bound
    inbound: new Buckets(60, 600 / 3600),
    burner: new Buckets(6, 12 / 86400),      // new burner numbers per account: 6 at once, 12 a day
    // Emergency burn attempts per client address: 5 at once, 5 an hour. There is no per-account cap:
    // the code has 160 random bits, so it can't be guessed online anyway, and a per-account cap would
    // let anyone who knows a handle lock its owner out of the emergency burn.
    burnIp: new Buckets(5, 5 / 3600),
  };

  /** What a device needs to show: main number, burner lines and bundles, and what's on offer. */
  function status(handle) {
    return {
      type: 'phone_status', enabled: true, number: store.numberOf(handle), countries: cfg.countries,
      ...(burnerCfg.enabled ? {
        burners: {
          lines: store.burnerLines(handle), slots: store.burnerSlots(handle), bundles: store.burnerBundles(handle), burnCode: Boolean(store.burnCode(handle)?.hash),
          available: store.poolHasFree(), availableCodes: store.poolCodes(), checkoutUrl: burnerCfg.checkoutUrl, bundleSizes: BUNDLES,
          checkoutBundles: bundleCheckout ? bundleCheckout.bundleOffers() : [],
        },
      } : {}),
    };
  }
  const pushStatus = (handle) => notify(handle, status(handle));
  /** The number an account calls or texts from: a burner it owns, or its main number. */
  const fromNumber = (handle, via) => (via ? (burnerCfg.enabled && store.ownsLine(handle, via) ? via : null) : store.numberOf(handle));
  const canCall = (handle) => Boolean(store.numberOf(handle) || (burnerCfg.enabled && store.burnerLines(handle).length));
  const burnNow = (handle, number) => store.burnLine(handle, number, Date.now() + burnerCfg.cooldownMs);
  /** Burns every burner line of an account. Returns how many went. */
  const burnAll = (handle) => {
    let n = 0;
    store.tx(() => { for (const { number } of store.burnerLines(handle)) if (burnNow(handle, number)) n++; });
    return n;
  };
  const auth = 'Basic ' + Buffer.from(`${cfg.apiKey}:${cfg.apiSecret}`).toString('base64');

  function deviceKeys(handle) {
    const devices = store.getList(handle)?.payload?.devices || [];
    return devices
      .filter((d) => DEVICE_ID_RE.test(String(d?.id || '')) && isPublicJwk(d.dh))
      .map((d) => ({ id: d.id, dh: d.dh }));
  }

  /**
   * Seal one phone event to the account's devices and store only the box.
   * Nothing in `event` (peer, text, recording) is written in the clear. `via` is, so a burned
   * line can still have its rows deleted. Returns the view a device is sent, or null when the
   * account has no device keys (the content is dropped, not stored in the clear).
   */
  async function record(handle, event, { notifyNow = true } = {}) {
    const at = event.at || Date.now();
    const via = event.via || null;
    const callSid = event.callSid || null;
    const devices = deviceKeys(handle);
    if (!devices.length) {
      log(`[phone] ${handle}: history not stored (no device keys)`);
      return null;
    }
    const seq = store.beginPhoneEvent(handle, { at, callSid, via });
    try {
      const box = await sealToDevices({ payload: { ...event, at }, handle, seq, devices });
      store.finishPhoneEvent(handle, seq, box);
      const view = { seq, at, ...(via ? { via } : {}), box };
      if (notifyNow) notify(handle, { type: 'phone_event', event: view });
      return view;
    } catch (e) {
      store.deletePhoneEvent(handle, seq);
      log(`[phone] ${handle}: history not stored (${e.message})`);
      return null;
    }
  }

  async function readForm(req, max = 20_000) {
    const body = await readBody(req, max);
    return Object.fromEntries(new URLSearchParams(body));
  }

  // ---------- webhooks (Twilio → relay) ----------
  const ROUTES = new Set(['/api/phone/voice', '/api/phone/incoming', '/api/phone/missed', '/api/phone/recording', '/api/phone/sms']);

  /** Returns true if it handled the request. */
  /** @param {{ ip?: string }} [o] ip: the client address as the relay sees it (behind a proxy, not the proxy's) */
  async function http(req, res, url, { ip } = {}) {
    if (url.pathname === '/api/phone/burn-all') { await burnAllHttp(req, res, ip || req.socket?.remoteAddress || '?'); return true; }
    if (!ROUTES.has(url.pathname)) return false;
    const xml = (body, code = 200) => { res.writeHead(code, { 'content-type': 'text/xml', 'cache-control': 'no-store' }); res.end(body); };
    if (req.method !== 'POST') { xml(twiml(), 405); return true; }
    const params = await readForm(req);
    const full = cfg.publicUrl + url.pathname + url.search;
    if (!validSignature(cfg.authToken, full, params, req.headers['x-twilio-signature'])) {
      log(`[phone] rejected unsigned webhook ${url.pathname}`);
      xml(twiml(), 403);
      return true;
    }
    xml(await webhook(url, params));
    return true;
  }

  /**
   * Emergency burn from /burn.html: { handle, code }. No sign-in, so the answers say as little as
   * they can: a wrong handle and a wrong code look the same.
   */
  async function burnAllHttp(req, res, ip) {
    const out = (code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
    if (req.method !== 'POST') return out(405, { error: 'POST only' });
    if (!burnerCfg.enabled) return out(404, { error: 'burner numbers are off' });
    if (buckets.burnIp.take(ip)) return out(429, { error: 'too many tries: wait an hour' });
    let body;
    try {
      body = parseJson(await readBody(req, 2048));
    } catch (e) { if (e.status === 413) return out(413, { error: 'body too large' }); return out(400, { error: 'send JSON: {"handle", "code"}' }); }
    const handle = String(body?.handle || '').trim().toLowerCase();
    let h = handle.replace(/^[+@]?/, '@'); if (!h.includes('.')) h += '.veil';
    let hash;
    try { hash = await burnCodeHash(String(body?.code || '')); } catch (e) { return out(400, { error: e.message }); }
    if (!isValidHandle(h)) return out(403, { error: 'that handle and code do not match' });
    const saved = store.burnCode(h);
    const a = Buffer.from(saved?.hash || ''); const b = Buffer.from(hash);
    if (!saved?.hash || a.length !== b.length || !timingSafeEqual(a, b)) return out(403, { error: 'that handle and code do not match' });
    // one use. The code's own signed time stays: an old message still can't bring the code back, and
    // a new code from a device whose clock is behind the relay's isn't refused as a replay
    store.setBurnCode(h, '', saved.at);
    const burned = burnAll(h);
    log(`[phone] emergency burn for ${h}: ${burned} burner number(s)`);
    pushStatus(h);
    return out(200, { burned });
  }

  async function webhook(url, p) {
    const at = (path, q = {}) => esc(`${cfg.publicUrl}${path}?${new URLSearchParams(q)}`);
    switch (url.pathname) {
      case '/api/phone/voice': {
        // a FABRIC user dialing out from the browser
        const handle = handleOfIdentity(p.From || '');
        const via = E164_RE.test(p.Via || '') ? p.Via : null;
        const number = handle && fromNumber(handle, via);
        const to = String(p.To || '').replace(/[^\d+]/g, '');
        // a Voice token issued before a suspension stays valid at Twilio for up to an hour
        if (handle && blocked(handle)) return twiml('<Say>Calls are not available on this account.</Say><Hangup/>');
        if (!number) return twiml(via ? '<Say>That burner number is no longer yours.</Say><Hangup/>' : '<Say>This FABRIC account has no phone number.</Say><Hangup/>');
        if (!dialable(to, cfg.countries)) return twiml('<Say>That number cannot be called from FABRIC.</Say><Hangup/>');
        if (buckets.call.take(handle)) return twiml('<Say>Too many calls. Please try again later.</Say><Hangup/>');
        await record(handle, { kind: 'call', dir: 'out', peer: to, callSid: p.CallSid, status: 'dialing', ...(via ? { via } : {}) });
        return twiml(`<Dial callerId="${esc(number)}" answerOnBridge="true" timeLimit="14400"><Number>${esc(to)}</Number></Dial>`);
      }
      case '/api/phone/incoming': {
        const owner = store.ownerOfNumber(p.To);
        // a suspended owner reads like no owner; a device still registered with Twilio must not ring
        if (!owner || blocked(owner.handle)) return twiml('<Say>The number you have called is not in service.</Say><Hangup/>');
        const { handle } = owner;
        const via = owner.burner ? p.To : null;
        const from = E164_RE.test(p.From || '') ? p.From : 'unknown';
        // past the cap the call still rings; only its history row is skipped
        if (!buckets.inbound.take(handle)) await record(handle, { kind: 'call', dir: 'in', peer: from, callSid: p.CallSid, status: 'ringing', ...(via ? { via } : {}) });
        return twiml(
          `<Dial timeout="${RING_SECONDS}" action="${at('/api/phone/missed', { n: p.To })}">`
          + `<Client><Identity>${esc(identityOf(handle))}</Identity><Parameter name="from" value="${esc(from)}"/>${via ? `<Parameter name="via" value="${esc(via)}"/>` : ''}</Client></Dial>`,
        );
      }
      case '/api/phone/missed': {
        // the <Dial> above finished: answered, or time for voicemail
        const n = url.searchParams.get('n');
        const owner = store.ownerOfNumber(n);
        const handle = owner?.handle;
        if (!handle || p.DialCallStatus === 'completed' || p.DialCallStatus === 'answered') return twiml('<Hangup/>');
        const from = E164_RE.test(p.From || '') ? p.From : 'unknown';
        // same cap as the ringing row: a flood of unanswered calls must not grow the history either
        // (voicemail still answers; only the history row is skipped)
        if (!buckets.inbound.take(handle)) await record(handle, { kind: 'missed', dir: 'in', peer: from, callSid: p.CallSid, ...(owner.burner ? { via: n } : {}) });
        // the peer rides on our own callback so the voicemail can name the caller without the relay
        // reading an older row back (that row is sealed)
        const cb = { n: url.searchParams.get('n'), ...(from !== 'unknown' ? { peer: from } : {}) };
        return twiml(
          '<Say>The person you are calling is not available. Leave a message after the tone.</Say>'
          + `<Record maxLength="${VOICEMAIL_SECONDS}" playBeep="true" recordingStatusCallback="${at('/api/phone/recording', cb)}"/>`
          + '<Say>No message was recorded. Goodbye.</Say>',
        );
      }
      case '/api/phone/recording': {
        const n = url.searchParams.get('n');
        const owner = store.ownerOfNumber(n);
        const handle = owner?.handle;
        if (!handle || p.RecordingStatus !== 'completed' || !/^RE[0-9a-f]{32}$/i.test(p.RecordingSid || '')) return twiml();
        const peer = E164_RE.test(url.searchParams.get('peer') || '') ? url.searchParams.get('peer')
          : (E164_RE.test(p.From || '') ? p.From : 'unknown');
        const recording = `${API}/Accounts/${cfg.accountSid}/Recordings/${p.RecordingSid}`;
        // Twilio's copy is deleted once it is sealed for the devices or never can be (no device keys,
        // too big). A failed fetch or seal may be passing, so that copy is kept: it is the only one.
        let purge = false;
        const view = await record(handle, {
          kind: 'voicemail', dir: 'in', peer, seconds: Number(p.RecordingDuration) || 0, ...(owner.burner ? { via: n } : {}),
        }, { notifyNow: false });
        if (!view) purge = !deviceKeys(handle).length;
        else {
          try {
            const audio = await fetchImpl(`${recording}.mp3`, { headers: { authorization: auth }, signal: AbortSignal.timeout(TWILIO_TIMEOUT_MS) });
            const declared = Number(audio.headers?.get?.('content-length'));
            if (audio.ok && declared > MAX_RECORDING_BYTES) purge = true;
            else if (audio.ok) {
              const buf = Buffer.from(await audio.arrayBuffer());
              if (!buf.length || buf.length > MAX_RECORDING_BYTES) purge = true;
              else {
                const box = await sealToDevices({
                  payload: { mime: 'audio/mpeg', audio: buf.toString('base64') },
                  handle, seq: view.seq, devices: deviceKeys(handle),
                  aad: `phone-audio|${handle}|${view.seq}`,
                });
                store.putPhoneAudio(handle, view.seq, box);
                purge = true;
              }
            } else {
              log(`[phone] voicemail audio not fetched: ${audio.status}; left on Twilio`);
            }
          } catch (e) {
            log(`[phone] voicemail audio not sealed: ${e.message}; left on Twilio`);
          }
          notify(handle, { type: 'phone_event', event: view });
        }
        if (purge) {
          await fetchImpl(`${recording}.json`, { method: 'DELETE', headers: { authorization: auth }, signal: AbortSignal.timeout(TWILIO_TIMEOUT_MS) }).catch(() => {});
        }
        return twiml();
      }
      case '/api/phone/sms': {
        const owner = store.ownerOfNumber(p.To);
        if (owner && !buckets.inbound.take(owner.handle)) await record(owner.handle, { kind: 'sms', dir: 'in', peer: E164_RE.test(p.From || '') ? p.From : 'unknown', text: String(p.Body || '').slice(0, MAX_SMS), ...(owner.burner ? { via: p.To } : {}) });
        return twiml();
      }
    }
    return twiml();
  }

  // ---------- client messages (over the user's authenticated socket) ----------
  async function ws(me, msg, reply, fail) {
    switch (msg.type) {
      case 'phone_status':
        return reply(status(me.handle));
      case 'phone_token': {
        if (!canCall(me.handle)) return fail('no phone number on this account');
        if (buckets.token.take(me.addr)) return fail('rate limited');
        return reply({ type: 'phone_token', token: accessToken(cfg, identityOf(me.handle)), identity: identityOf(me.handle) });
      }
      case 'phone_log':
        return reply({ type: 'phone_log', events: store.phoneLog(me.handle) });
      case 'sms_send': {
        const via = msg.via ? String(msg.via) : null;
        const number = fromNumber(me.handle, via);
        const to = String(msg.to || '').replace(/[^\d+]/g, '');
        const text = String(msg.text || '');
        if (!number) return fail(via ? 'that burner number is no longer yours' : 'no phone number on this account');
        if (!dialable(to, cfg.countries)) return fail('that number cannot be texted from FABRIC');
        if (!text.trim() || text.length > MAX_SMS) return fail(`texts are 1–${MAX_SMS} characters`);
        if (buckets.sms.take(me.handle)) return fail('rate limited');
        let r;
        try {
          r = await fetchImpl(`${API}/Accounts/${cfg.accountSid}/Messages.json`, {
            method: 'POST',
            headers: { authorization: auth, 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ From: number, To: to, Body: text }),
            signal: AbortSignal.timeout(TWILIO_TIMEOUT_MS),
          });
        } catch (e) {
          log(`[phone] text not sent: ${e.message}`);
          return fail('the carrier did not answer; try again');
        }
        const out = await r.json().catch(() => ({}));
        if (!r.ok) return fail(`carrier refused the text: ${String(out.message || r.status).slice(0, 200)}`);
        const e = await record(me.handle, { kind: 'sms', dir: 'out', peer: to, text, sid: out.sid, ...(via ? { via } : {}) });
        // the carrier took it: saying it failed would make the person send it again; only the
        // history row is missing (no device keys, or sealing failed)
        return reply({ type: 'sms_sent', event: e || null });
      }
      case 'phone_voicemail': {
        const seq = Number(msg.seq);
        if (!store.phoneEvent(me.handle, seq)) return fail('no such voicemail');
        if (buckets.fetchVm.take(me.addr)) return fail('rate limited');
        const box = store.phoneAudio(me.handle, seq);
        if (!box) return fail('recording unavailable');
        return reply({ type: 'phone_voicemail', seq, box });
      }
      // ----- burner numbers -----
      case 'burner_checkout': {
        // a Stripe (test mode) link for one bundle; the webhook adds the bundle once it is paid
        if (!burnerCfg.enabled) return fail('burner numbers are not available');
        const size = Number(msg.size); const period = String(msg.period || '');
        if (!BUNDLES.includes(size) || !['month', 'year'].includes(period)) return fail('bundles are 1, 2 or 5 numbers, per month or year');
        const c = bundleCheckout?.bundleCheckoutFor(me.handle, size, period);
        if (!c) return fail('this bundle cannot be bought in the app yet');
        return reply({ type: 'burner_checkout', ...c });
      }
      case 'burner_create': {
        if (!burnerCfg.enabled) return fail('burner numbers are not available');
        if (store.burnerLines(me.handle).length >= store.burnerSlots(me.handle)) return fail('no free burner slots: add a bundle first');
        // optional `country`: a calling code ('+44') to take the number from
        const code = msg.country == null || msg.country === '' ? null : String(msg.country);
        if (code && !CALLING_CODE_RE.test(code)) return fail('bad country code');
        if (!store.poolHasFree(Date.now(), code)) return fail(code ? `no numbers are free right now from ${code}; try another country or later` : 'no numbers are free right now; try again later');
        if (buckets.burner.take(me.handle)) return fail('too many new numbers today');
        const number = store.takeLine(me.handle, Date.now(), null, code);
        checkPool();
        if (!number) return fail('no numbers are free right now; try again later');
        pushStatus(me.handle);
        return reply({ ...status(me.handle), type: 'burner_created', line: number });
      }
      case 'burner_burn': {
        if (!burnerCfg.enabled) return fail('burner numbers are not available');
        const number = String(msg.number || '');
        if (!burnNow(me.handle, number)) return fail('that number is not one of your burners');
        pushStatus(me.handle);
        return reply({ ...status(me.handle), type: 'burner_burned', line: number });
      }
      case 'burner_burn_all': {
        if (!burnerCfg.enabled) return fail('burner numbers are not available');
        const burned = burnAll(me.handle);
        pushStatus(me.handle);
        return reply({ ...status(me.handle), type: 'burner_burned_all', burned });
      }
      case 'burner_code_set': {
        // only the account key (the primary device) sets or clears the emergency code
        if (!burnerCfg.enabled) return fail('burner numbers are not available');
        const account = store.getList(me.handle)?.payload?.account;
        if (!account) return fail('no device list');
        const why = await checkBurnCode(account, msg, { handle: me.handle, lastAt: store.burnCode(me.handle)?.at || 0 });
        if (why) return fail(why);
        // another code may have been saved while the signature was checked: never step back to an older one
        if ((store.burnCode(me.handle)?.at || 0) >= msg.at) return fail('a newer code is already saved');
        store.setBurnCode(me.handle, msg.hash, msg.at);
        pushStatus(me.handle);
        return reply({ ...status(me.handle), type: 'burner_code_saved' });
      }
      case 'burner_rotate': {
        if (!burnerCfg.enabled) return fail('burner numbers are not available');
        // a fresh number in place of this one, in one step: the old one only goes if a new one comes
        const old = String(msg.number || '');
        if (!store.ownsLine(me.handle, old)) return fail('that number is not one of your burners');
        // the new number comes from the same country as the old one, unless `country` says otherwise
        const code = msg.country ? String(msg.country) : callingCode(old);
        if (code && !CALLING_CODE_RE.test(code)) return fail('bad country code');
        if (!store.poolHasFree(Date.now(), code)) return fail(`no numbers are free right now from ${code}; try again later`);
        if (buckets.burner.take(me.handle)) return fail('too many new numbers today');
        let number = null;
        store.tx(() => {
          number = store.takeLine(me.handle, Date.now(), old, code);
          if (number) burnNow(me.handle, old);
        });
        checkPool();
        if (!number) return fail('no numbers are free right now; try again later');
        pushStatus(me.handle);
        return reply({ ...status(me.handle), type: 'burner_rotated', old, line: number });
      }
      default:
        return false;
    }
  }

  /** Daily: forget old history; when a bundle runs out, its newest lines are burned. */
  function expire() {
    const n = store.expirePhoneLog(Date.now() - PHONE_LOG_TTL_MS);
    const touched = new Set();
    for (const { handle, number } of store.excessLines()) { if (burnNow(handle, number)) touched.add(handle); }
    for (const h of touched) pushStatus(h);
    checkPool();
    return n;
  }

  /** Operator: record a bundle someone bought (payment happens elsewhere). */
  function grant({ handle, size, period, id, expiresAt }) {
    if (!BUNDLES.includes(size) || !['month', 'year'].includes(period)) throw Object.assign(new Error('bundles are 1, 2 or 5 numbers, per month or year'), { status: 400 });
    const until = Number.isFinite(expiresAt) ? expiresAt : Date.now() + (period === 'year' ? 366 : 31) * 86_400_000;
    store.grantBundle({ id, handle, size, period, expiresAt: until });
    pushStatus(handle);
    return { id, handle, size, period, expiresAt: until };
  }

  /** Drop rate-limit entries that have refilled (the relay calls this every minute). */
  const sweep = () => { for (const b of Object.values(buckets)) b.sweep(); };

  return { http, ws, expire, sweep, grant, status, pushStatus, poolState, checkPool, autobought: () => lastBuy, burnersEnabled: burnerCfg.enabled };
}

/**
 * Databases from before sealing hold the event itself in `phone_log.event`. Seal each one to the
 * account's current devices, or delete it when there is nobody to seal it to. Already-sealed rows
 * are left alone. Runs at relay start, before the relay answers anyone.
 */
export async function migratePlainPhone(store) {
  let rows;
  try {
    rows = store.db.prepare('SELECT seq, handle, event, via FROM phone_log').all();
  } catch {
    return 0;
  }
  let n = 0;
  for (const row of rows) {
    // Rows sealed at rest (INF512_MASTER_KEY set) come out of the envelope here; legacy
    // plaintext passes through unchanged. A row sealed under a key this relay no longer holds
    // is left exactly as it is — migration never destroys history it cannot read.
    let stored;
    try {
      stored = openText('phone-event', `${row.handle}/${row.seq}`, row.event) ?? row.event;
    } catch {
      continue;
    }
    let parsed = null;
    try { parsed = JSON.parse(stored); } catch { parsed = null; }
    if (isPhoneBox(parsed)) continue;
    const devices = (store.getList(row.handle)?.payload?.devices || [])
      .filter((d) => DEVICE_ID_RE.test(String(d?.id || '')) && isPublicJwk(d.dh))
      .map((d) => ({ id: d.id, dh: d.dh }));
    if (!parsed || typeof parsed.kind !== 'string' || !devices.length) {
      store.deletePhoneEvent(row.handle, row.seq);
      n++;
      continue;
    }
    let box;
    try {
      box = await sealToDevices({ payload: parsed, handle: row.handle, seq: row.seq, devices });
    } catch (e) {
      // one bad row must not stop the relay from starting, and the plaintext must not stay
      console.error(`[phone] legacy row ${row.seq} could not be sealed; deleted: ${e.message}`);
      store.deletePhoneEvent(row.handle, row.seq);
      n++;
      continue;
    }
    store.finishPhoneEvent(row.handle, row.seq, box);
    if (!row.via && typeof parsed.via === 'string' && parsed.via) {
      store.db.prepare('UPDATE phone_log SET via = ? WHERE seq = ?').run(parsed.via, row.seq);
    }
    n++;
  }
  return n;
}
