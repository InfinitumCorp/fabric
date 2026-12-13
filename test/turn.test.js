import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { turnFromEnv, turnCredentials, checkTurnLogin, TURN_SECRET_MIN } from '../server/turn.js';

const URL = 'turn:t.example.com:3478';
const SECRET = 'k'.repeat(32);
const sign = (secret, user) => createHmac('sha1', secret).update(user).digest('base64');

test('turnFromEnv refuses short secrets and fractional or out-of-range TTLs', () => {
  assert.throws(() => turnFromEnv({ FABRIC_TURN_URLS: URL, FABRIC_TURN_SECRET: 'short' }), /at least 16/);
  assert.throws(() => turnFromEnv({ FABRIC_TURN_URLS: URL, FABRIC_TURN_SECRET: 'x'.repeat(TURN_SECRET_MIN - 1) }), /at least/);
  assert.ok(turnFromEnv({ FABRIC_TURN_URLS: URL, FABRIC_TURN_SECRET: 'x'.repeat(TURN_SECRET_MIN) }));
  for (const ttl of ['299', '86401', '600.5', 'abc', '-1']) {
    assert.throws(() => turnFromEnv({ FABRIC_TURN_URLS: URL, FABRIC_TURN_SECRET: SECRET, FABRIC_TURN_TTL: ttl }), /TTL/, ttl);
  }
  assert.equal(turnFromEnv({ FABRIC_TURN_URLS: URL, FABRIC_TURN_SECRET: SECRET }).ttl, 3600);
});

test('checkTurnLogin accepts fresh logins and refuses tampered, malformed or overlong ones', () => {
  const now = 1_800_000_000_000;
  const cfg = { urls: [URL], secret: SECRET, ttl: 3600 };
  const c = turnCredentials(cfg, now);
  assert.ok(checkTurnLogin(SECRET, c.username, c.credential, now));

  // Tampered credential, wrong types, wrong length.
  const flipped = (c.credential[0] === 'A' ? 'B' : 'A') + c.credential.slice(1);
  assert.ok(!checkTurnLogin(SECRET, c.username, flipped, now));
  assert.ok(!checkTurnLogin(SECRET, c.username, undefined, now));
  assert.ok(!checkTurnLogin(SECRET, c.username, '', now));
  assert.ok(!checkTurnLogin(SECRET, c.username, c.credential.slice(0, -4), now));

  // Malformed usernames, even when correctly signed.
  for (const user of ['', 'abc', `${c.expires}`, `${c.expires}:`, `${c.expires}:a b`, `1e12:x`, `-5:x`, `${c.expires}:x:y`]) {
    assert.ok(!checkTurnLogin(SECRET, user, sign(SECRET, user), now), user);
  }

  // A correctly signed login that claims to live longer than any TTL the relay hands out.
  const far = `${Math.floor(now / 1000) + 86_400 * 365}:abc`;
  assert.ok(!checkTurnLogin(SECRET, far, sign(SECRET, far), now));
  const edge = `${Math.floor(now / 1000) + 86_400}:abc`;
  assert.ok(checkTurnLogin(SECRET, edge, sign(SECRET, edge), now));

  // Expired.
  assert.ok(!checkTurnLogin(SECRET, c.username, c.credential, now + 3601_000));
});
