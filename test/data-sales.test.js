// Buyer side of the data economy: noised, suppressed daily totals for licensed buyers only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRelay } from '../server/relay.js';
import { dataSalesFromEnv, laplace, releaseOf } from '../server/data-sales.js';

const DAY = 86_400_000;
const T0 = Date.parse('2026-11-20T12:00:00Z');

test('config: off unless turned on, checked when on', () => {
  assert.equal(dataSalesFromEnv({}), null);
  assert.deepEqual(dataSalesFromEnv({ FABRIC_DATA_SALES: '1' }), { k: 20, epsilon: 1, clip: 50 });
  assert.throws(() => dataSalesFromEnv({ FABRIC_DATA_SALES: '1', FABRIC_DATA_K: '1' }), /K/);
  assert.throws(() => dataSalesFromEnv({ FABRIC_DATA_SALES: '1', FABRIC_DATA_EPSILON: '0' }), /EPSILON/);
});

test('laplace noise: centred, with the right spread', () => {
  const n = 40_000, b = 2;
  const xs = Array.from({ length: n }, () => laplace(b));
  const mean = xs.reduce((a, x) => a + x, 0) / n;
  const mad = xs.reduce((a, x) => a + Math.abs(x), 0) / n; // E|X| = b
  assert.ok(Math.abs(mean) < 0.1, `mean ${mean}`);
  assert.ok(Math.abs(mad - b) < 0.1, `mean |x| ${mad}`);
});

test('release: clipping, suppression under k', () => {
  const none = () => 0;
  const cfg = { k: 3, epsilon: 1, clip: 10 };
  assert.deepEqual(releaseOf([5, 500, 2], cfg, none), { contributors: 3, events: 17, suppressed: false }, 'one heavy account moves the total by at most clip');
  assert.deepEqual(releaseOf([5, 2], cfg, none), { contributors: null, events: null, suppressed: true });
  assert.deepEqual(releaseOf([0, 0, 0, 4], cfg, none).suppressed, true, 'zero counts are not contributors');
  // noise scales: contributors 2/eps, events 2*clip/eps
  const seen = [];
  releaseOf([1, 1, 1], cfg, (b) => { seen.push(b); return 0; });
  assert.deepEqual(seen, [2, 20]);
});

test('relay: daily releases, licensed buyers, ledger', async (t) => {
  let now = T0 - DAY; // starts on 2026-11-19, while that day is still being counted
  // Fixed noise: real Laplace noise (scale 2 here) would now and then lift an empty day over k and fail the test.
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {}, operatorToken: 'op', clock: () => now, dataSales: { k: 3, epsilon: 1, clip: 50, noise: () => 0.4 } });
  t.after(() => relay.close());
  const base = `http://127.0.0.1:${relay.port}`;
  const op = (body) => fetch(`${base}/api/data/buyers`, { method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer op' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const s = relay.store;

  // 30 accounts counted usage on 2026-11-19; one withdrew consent before the release
  for (let i = 0; i < 30; i++) {
    const h = `@u${i}.veil`;
    s.setConsent(h, { usage: i !== 7, network: false, research: false });
    s.bump(h, 'usage', 10, 2000, T0 - DAY);
  }
  // only 2 accounts counted research that day: below k, so it is never released
  for (let i = 0; i < 2; i++) { s.setConsent(`@r${i}.veil`, { usage: false, network: false, research: true }); s.bump(`@r${i}.veil`, 'research', 3, 200, T0 - DAY); }
  now = T0; // the 19th is over
  assert.ok(relay.releaseData() >= 3);
  assert.equal(relay.releaseData(), 0, 'each day is released once');

  // buyers
  assert.equal((await op({ id: 'acme', name: 'Acme', licence: 'DL-2026-001', purposes: ['nope'], expiresAt: now + 30 * DAY })).status, 400);
  assert.equal((await op({ id: 'acme', name: 'Acme', licence: 'DL-2026-001', purposes: ['constructor'], expiresAt: now + 30 * DAY })).status, 400);
  const added = await (await op({ id: 'acme', name: 'Acme Research', licence: 'DL-2026-001', purposes: ['usage', 'research'], expiresAt: now + 30 * DAY })).json();
  assert.match(added.token, /^fdb_[A-Za-z0-9_-]{32}$/);
  const list = await (await op()).json();
  assert.equal(list.buyers[0].active, true);
  assert.ok(!JSON.stringify(list).includes(added.token), 'tokens are not listed');

  const buy = (q, token = added.token) => fetch(`${base}/api/data/aggregate?${new URLSearchParams(q)}`, { headers: { authorization: `Bearer ${token}` } });
  const r = await buy({ purpose: 'usage', from: '2026-11-01', to: '2026-11-30' });
  assert.equal(r.status, 200);
  const body = await r.json();
  // the 17th and 18th were released at start-up with nobody counted: suppressed
  assert.deepEqual(body.days.map((x) => x.day), ['2026-11-17', '2026-11-18', '2026-11-19']);
  assert.ok(body.days[0].suppressed && body.days[1].suppressed);
  const d = body.days[2];
  assert.ok(Math.abs(d.contributors - 29) < 25, 'about 29 (noised)');
  assert.ok(!('handle' in d) && !JSON.stringify(body).includes('@u'), 'nothing per account');
  assert.equal(body.method.k, 3);
  // asking again gives the same numbers: the noise can't be averaged away
  assert.deepEqual((await (await buy({ purpose: 'usage', from: '2026-11-19', to: '2026-11-19' })).json()).days, [d]);

  const research = await (await buy({ purpose: 'research', from: '2026-11-19', to: '2026-11-19' })).json();
  assert.deepEqual(research.days, [{ day: '2026-11-19', suppressed: true }]);

  assert.equal((await buy({ purpose: 'network', from: '2026-11-19', to: '2026-11-19' })).status, 403, 'not licensed for it');
  assert.equal((await buy({ purpose: 'usage', from: '2026-11-19', to: '2026-11-19' }, 'fdb_' + 'x'.repeat(32))).status, 401);
  assert.equal((await fetch(`${base}/api/data/aggregate?purpose=usage&from=2026-11-19&to=2026-11-19`)).status, 401);
  assert.equal((await buy({ purpose: 'usage', from: '2026-11-20', to: '2026-11-01' })).status, 400);
  // not real days: would get past the 366-day cap (Date.parse is NaN)
  assert.equal((await buy({ purpose: 'usage', from: '0000-00-00', to: '9999-99-99' })).status, 400);
  assert.equal((await buy({ purpose: 'usage', from: '2026-02-30', to: '2026-03-01' })).status, 400);
  assert.equal((await buy({ purpose: 'toString', from: '2026-11-19', to: '2026-11-19' })).status, 400);

  // every download and buyer change is in the ledger
  const kinds = s.ledgerRecent(20).map((e) => e.kind);
  assert.ok(kinds.includes('data_buyer'));
  assert.equal(kinds.filter((k) => k === 'data_release').length, 3);
  assert.ok(relay.verifyLedger().valid ?? relay.verifyLedger());

  // revoked or expired: no more data
  assert.equal((await op({ id: 'acme', revoke: true })).status, 200);
  assert.equal((await buy({ purpose: 'usage', from: '2026-11-19', to: '2026-11-19' })).status, 403);
  const b2 = await (await op({ id: 'beta', name: 'Beta', licence: 'DL-2026-002', purposes: ['usage'], expiresAt: now + DAY })).json();
  now += 2 * DAY;
  assert.equal((await buy({ purpose: 'usage', from: '2026-11-19', to: '2026-11-19' }, b2.token)).status, 403);
});

test('relay: off by default', async (t) => {
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {}, operatorToken: 'op' });
  t.after(() => relay.close());
  assert.equal((await fetch(`http://127.0.0.1:${relay.port}/api/data/aggregate?purpose=usage&from=2026-11-01&to=2026-11-02`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${relay.port}/api/data/buyers`, { headers: { authorization: 'Bearer op' } })).status, 404);
});
