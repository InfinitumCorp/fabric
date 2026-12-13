// TURN run by the operator (coturn or any server that speaks the "TURN REST API" shared-secret
// scheme). The relay never stores TURN passwords: it signs short-lived ones for signed-in devices.
//
//   username   = "<expiry unix seconds>:<random id>"   (no handle, so TURN logs don't name anyone)
//   credential = base64(HMAC-SHA1(shared secret, username))
//
// coturn checks the same HMAC with `use-auth-secret` and `static-auth-secret`, and refuses the
// username after its expiry. Credentials go out only over an authenticated relay socket, so the
// TURN server can't be used by whoever finds its address.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** Shortest shared secret accepted: anything shorter can be brute-forced from one sniffed login. */
export const TURN_SECRET_MIN = 16;
const TTL_MAX = 86_400;

const listEnv = (v) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : []);
export const TURN_URL_RE = /^turns?:[A-Za-z0-9.\-[\]:]+(\?transport=(udp|tcp))?$/;

/** TURN settings from the environment, or null. */
export function turnFromEnv(env = process.env) {
  const urls = listEnv(env.FABRIC_TURN_URLS);
  if (!urls.length) return null;
  if (!env.FABRIC_TURN_SECRET) throw new Error('FABRIC_TURN_URLS is set but FABRIC_TURN_SECRET is not');
  if (String(env.FABRIC_TURN_SECRET).length < TURN_SECRET_MIN) {
    throw new Error(`FABRIC_TURN_SECRET must be at least ${TURN_SECRET_MIN} characters`);
  }
  for (const u of urls) if (!TURN_URL_RE.test(u)) throw new Error(`not a TURN URL: ${u}`);
  const ttl = Number(env.FABRIC_TURN_TTL || 3600);
  if (!(Number.isInteger(ttl) && ttl >= 300 && ttl <= TTL_MAX)) {
    throw new Error('FABRIC_TURN_TTL must be a whole number of seconds between 300 and 86400');
  }
  return { urls, secret: env.FABRIC_TURN_SECRET, ttl };
}

/** One RTCIceServer entry with a fresh time-limited login. */
export function turnCredentials({ urls, secret, ttl }, now = Date.now()) {
  const expires = Math.floor(now / 1000) + ttl;
  const username = `${expires}:${randomBytes(9).toString('base64url')}`;
  const credential = createHmac('sha1', secret).update(username).digest('base64');
  return { urls, username, credential, expires };
}

/** What coturn does with a login: the same HMAC, and not past its expiry. */
export function checkTurnLogin(secret, username, credential, now = Date.now()) {
  const m = /^(\d{1,12}):[A-Za-z0-9_-]{1,64}$/.exec(String(username));
  if (!m || typeof credential !== 'string') return false;
  const expiry = Number(m[1]);
  const nowSec = Math.floor(now / 1000);
  // Never longer-lived than any login this relay hands out.
  if (expiry < nowSec || expiry > nowSec + TTL_MAX) return false;
  const want = createHmac('sha1', secret).update(String(username)).digest();
  const got = Buffer.from(credential, 'base64');
  // Constant-time compare; also refuse non-canonical base64 that happens to decode to the same bytes.
  return got.length === want.length && timingSafeEqual(got, want) && got.toString('base64') === credential;
}
