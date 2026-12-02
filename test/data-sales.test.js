// Buyer side of the data economy: noised, suppressed daily totals for licensed buyers only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRelay } from '../server/relay.js';
import { dataSalesFromEnv, laplace, releaseOf, platformOf } from '../server/data-sales.js';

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

test('platform: from the shells\' User-Agent markers, web otherwise', () => {
  assert.equal(platformOf('Mozilla/5.0 (Linux; Android 15) Chrome/130 Mobile FabricAndroid/1.4.0'), 'android');
  assert.equal(platformOf('Mozilla/5.0 (Windows NT 10.0) Electron/33 FabricDesktop/0.9.1'), 'desktop');
  assert.equal(platformOf('FabriciOS/1.0 CFNetwork/1500'), 'ios');
  assert.equal(platformOf('Mozilla/5.0 (iPhone) Safari/605'), 'web', 'a phone browser is the web app');
  assert.equal(platformOf(undefined), 'web');
  assert.deepEqual(dataSalesFromEnv({ FABRIC_DATA_SALES: '1', FABRIC_DATA_BREAKDOWN: 'platform' }), { k: 20, epsilon: 1, clip: 50, breakdown: 'platform' });
  assert.throws(() => dataSalesFromEnv({ FABRIC_DATA_SALES: '1', FABRIC_DATA_BREAKDOWN: 'country' }), /BREAKDOWN/);
});

test('relay: breakdown by app, one cell per account, same daily budget', async (t) => {
  let now = T0 - DAY;
  const scales = [];
  const relay = await createRelay({
    port: 0, dataFile: null, log: () => {}, operatorToken: 'op', clock: () => now,
    dataSales: { k: 3, epsilon: 1, clip: 50, breakdown: 'platform', noise: (b) => { scales.push(b); return 0.4; } },
  });
  t.after(() => relay.close());
  const base = `http://127.0.0.1:${relay.port}`;
  const s = relay.store;
  // 10 on Android only, 5 on the web only, 4 mostly on desktop with a little web, 1 on iOS (under k)
  const acct = (h, parts) => { s.setConsent(h, { usage: true, network: false, research: false }); for (const [p, n] of parts) s.bump(h, 'usage', n, 2000, T0 - DAY, p); };
  for (let i = 0; i < 10; i++) acct(`@a${i}.veil`, [['android', 4]]);
  for (let i = 0; i < 5; i++) acct(`@w${i}.veil`, [['web', 2]]);
  for (let i = 0; i < 4; i++) acct(`@d${i}.veil`, [['desktop', 6], ['web', 1]]);
  acct('@i0.veil', [['ios', 3]]);
  now = T0;
  scales.length = 0;
  relay.releaseData();
  // totals and every cell use epsilon/2 = 0.5, so contributors get scale 1/(0.5/2) = 4 and events 50/(0.5/2) = 200
  assert.ok(scales.length > 0 && scales.every((b) => b === 4 || b === 200), `scales ${[...new Set(scales)]}`);

  const tok = (await (await fetch(`${base}/api/data/buyers`, { method: 'POST', headers: { authorization: 'Bearer op' }, body: JSON.stringify({ id: 'acme', name: 'Acme', licence: 'DL-1', purposes: ['usage'], expiresAt: now + 30 * DAY }) })).json()).token;
  const buy = (q) => fetch(`${base}/api/data/aggregate?${new URLSearchParams(q)}`, { headers: { authorization: `Bearer ${tok}` } });
  const body = await (await buy({ purpose: 'usage', from: '2026-11-19', to: '2026-11-19', by: 'platform' })).json();
  assert.equal(body.by, 'platform');
  const p = body.days[0].platforms;
  assert.deepEqual(p.android, { contributors: 10, events: 40 });
  assert.deepEqual(p.web, { contributors: 5, events: 10 }, 'desktop people are not counted again under web');
  assert.deepEqual(p.desktop, { contributors: 4, events: 28 }, 'their whole day, filed under the app they used most');
  assert.deepEqual(p.ios, { suppressed: true });
  assert.equal(body.method.epsilon, 0.5);
  const totals = await (await buy({ purpose: 'usage', from: '2026-11-19', to: '2026-11-19' })).json();
  assert.deepEqual(totals.days, [{ day: '2026-11-19', contributors: 20, events: 81 }]);
  assert.equal(totals.method.epsilon, 0.5);
  assert.equal((await buy({ purpose: 'usage', from: '2026-11-19', to: '2026-11-19', by: 'country' })).status, 400);
  assert.ok(s.ledgerRecent(5).some((e) => e.kind === 'data_release' && e.by === 'platform'));
});

test('relay: without a breakdown, by=platform is refused and totals keep the whole budget', async (t) => {
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {}, operatorToken: 'op', clock: () => T0, dataSales: { k: 3, epsilon: 1, clip: 50, noise: () => 0 } });
  t.after(() => relay.close());
  const base = `http://127.0.0.1:${relay.port}`;
  const tok = (await (await fetch(`${base}/api/data/buyers`, { method: 'POST', headers: { authorization: 'Bearer op' }, body: JSON.stringify({ id: 'acme', name: 'Acme', licence: 'DL-1', purposes: ['usage'], expiresAt: T0 + 30 * DAY }) })).json()).token;
  const r = await fetch(`${base}/api/data/aggregate?purpose=usage&from=2026-11-19&to=2026-11-19&by=platform`, { headers: { authorization: `Bearer ${tok}` } });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /totals only/);
  const totals = await (await fetch(`${base}/api/data/aggregate?purpose=usage&from=2026-11-18&to=2026-11-19`, { headers: { authorization: `Bearer ${tok}` } })).json();
  assert.equal(totals.method.epsilon, 1);
});

test('relay: a socket from the Android shell counts under android', async (t) => {
  const { signIn } = await import('./phone-helpers.js');
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {} });
  t.after(() => relay.close());
  const a = await signIn(relay.port, '@droid.veil', { headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 15) FabricAndroid/1.4.0' } });
  t.after(() => a.ws.close());
  a.send({ type: 'consent', consent: { usage: true, network: true } });
  await a.next((m) => m.type === 'account');
  a.send({ type: 'tally', n: 3 });
  await new Promise((r) => setTimeout(r, 200));
  const rows = relay.store.db.prepare("SELECT platform, purpose, n FROM daily_platform WHERE handle = '@droid.veil' ORDER BY purpose").all();
  assert.deepEqual(rows.map((r) => ({ ...r })), [{ platform: 'android', purpose: 'network', n: 3 }, { platform: 'android', purpose: 'usage', n: 3 }]);
});
