// server/ads.js: sponsored posts are contextual only, capped per person per day under a
// day-keyed hash, never shown to Plus accounts or in private spaces, and clicks count once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../server/store.js';
import { createAds, DAILY_PER_ACCOUNT } from '../server/ads.js';

const DAY = 86_400_000;

function setup({ plus = new Set(), spaces = {} } = {}) {
  const store = openStore(null);
  let t = Date.UTC(2026, 11, 2, 12);
  const ads = createAds({
    store,
    entitlements: (h) => ({ ads: !plus.has(h) }),
    spaces: { space: (sid) => spaces[sid] || null },
    secret: 'test-secret',
    now: () => t,
  });
  return { store, ads, tick: (ms) => { t += ms; }, now: () => t };
}

const base = { name: 'Camp', advertiser: 'Acme', headline: 'Hello', body: 'Body', url: 'https://acme.example/x', placement: 'status', status: 'active' };

test('campaigns: required fields, https only, known placements and topics', () => {
  const { ads } = setup();
  const c = ads.create(base);
  assert.equal(c.placement, 'status');
  assert.equal(c.cta, 'Learn more');
  assert.equal(c.freqCap, 3);
  for (const bad of [
    { ...base, name: '' },
    { ...base, url: 'http://acme.example/' },
    { ...base, url: 'https://user:pw@acme.example/' },
    { ...base, url: 'javascript:alert(1)' },
    { ...base, placement: 'chatlist' },
    { ...base, topics: ['tech'] }, // status slot has no topics
    { ...base, placement: 'channel', topics: ['nope'] },
    { ...base, status: 'live' },
    { ...base, freqCap: 0 },
    { ...base, freqCap: 11 },
    { ...base, maxImpressions: -1 },
  ]) assert.throws(() => ads.create(bad), (e) => e.status === 400, JSON.stringify(bad));
  assert.equal(ads.list().length, 1);
  // control characters and bidi overrides are stripped, lengths clipped
  const d = ads.create({ ...base, headline: 'a‮b\u0007c' + 'x'.repeat(100) });
  assert.ok(d.headline.startsWith('abc'));
  assert.equal(d.headline.length, 60);
});

test('update: merges onto the campaign, unknown ids are 404', () => {
  const { ads } = setup();
  const c = ads.create(base);
  const u = ads.update(c.id, { headline: 'New', status: 'paused' });
  assert.equal(u.headline, 'New');
  assert.equal(u.advertiser, 'Acme');
  assert.equal(u.status, 'paused');
  assert.throws(() => ads.update('missing', { headline: 'x' }), (e) => e.status === 404);
  assert.throws(() => ads.update(c.id, { url: 'ftp://x' }), (e) => e.status === 400);
});

test('serve: Plus gets none, paused or out-of-window campaigns are skipped', () => {
  const { ads, now } = setup({ plus: new Set(['@plus.veil']) });
  assert.throws(() => ads.serve('@a.veil', { placement: 'nowhere' }), (e) => e.status === 400);
  assert.deepEqual(ads.serve('@plus.veil', { placement: 'status' }), { ad: null, reason: 'plus' });
  assert.equal(ads.serve('@a.veil', { placement: 'status' }).reason, 'none eligible');
  ads.create({ ...base, status: 'paused' });
  ads.create({ ...base, startsAt: now() + 1000 });
  ads.create({ ...base, endsAt: now() });
  assert.equal(ads.serve('@a.veil', { placement: 'status' }).reason, 'none eligible');
  const live = ads.create(base);
  const r = ads.serve('@a.veil', { placement: 'status' });
  assert.equal(r.ad.id, live.id);
  assert.equal(r.ad.label, 'Sponsored');
  assert.ok(r.ad.why.some((w) => /Plus has no ads/.test(w)));
  assert.equal(ads.get(live.id).impressions, 1);
});

test('serve: per-campaign cap, daily total cap, both reset the next day', () => {
  const { ads, store, tick } = setup();
  const c = ads.create({ ...base, freqCap: 2 });
  assert.ok(ads.serve('@a.veil', { placement: 'status' }).ad);
  assert.ok(ads.serve('@a.veil', { placement: 'status' }).ad);
  assert.equal(ads.serve('@a.veil', { placement: 'status' }).reason, 'none eligible');
  // someone else still sees it
  assert.ok(ads.serve('@b.veil', { placement: 'status' }).ad);
  for (let i = 0; i < 6; i++) ads.create({ ...base, name: `C${i}`, freqCap: 10 });
  let shown = 2;
  while (ads.serve('@a.veil', { placement: 'status' }).ad) shown++;
  assert.equal(shown, DAILY_PER_ACCOUNT);
  assert.equal(ads.serve('@a.veil', { placement: 'status' }).reason, 'daily cap');
  // the cap table holds no handles, only day-keyed hashes
  const viewers = store.db.prepare('SELECT DISTINCT viewer FROM ad_caps').all().map((r) => r.viewer);
  assert.ok(viewers.every((v) => !v.includes('veil')));
  tick(DAY);
  assert.ok(ads.serve('@a.veil', { placement: 'status' }).ad);
  const days = store.db.prepare('SELECT DISTINCT day FROM ad_caps').all();
  assert.equal(days.length, 1, 'yesterday’s counts are deleted');
  // the hash for the same person differs from day to day
  assert.ok(!viewers.includes(store.db.prepare('SELECT viewer FROM ad_caps LIMIT 1').get().viewer));
  assert.ok(c.id);
});

test('serve: max impressions ends a campaign; least-shown goes first', () => {
  const { ads } = setup();
  const big = ads.create({ ...base, name: 'big', maxImpressions: 1 });
  assert.equal(ads.serve('@a.veil', { placement: 'status' }).ad.id, big.id);
  const small = ads.create({ ...base, name: 'small' });
  assert.equal(ads.serve('@b.veil', { placement: 'status' }).ad.id, small.id);
  assert.equal(ads.get(big.id).impressions, 1);
});

test('channels: public channels with ads on, matched by the channel topic only', () => {
  const spaces = {
    pub: { kind: 'channel', visibility: 'public', ads: true, topic: 'tech', name: 'Tech News' },
    off: { kind: 'channel', visibility: 'public', ads: false, topic: 'tech', name: 'No Ads' },
    priv: { kind: 'channel', visibility: 'private', ads: true, topic: 'tech', name: 'Secret' },
    grp: { kind: 'group', visibility: 'public', ads: true, topic: 'tech', name: 'Group' },
    food: { kind: 'channel', visibility: 'public', ads: true, topic: 'food', name: 'Food' },
  };
  const { ads } = setup({ spaces });
  const ch = { ...base, placement: 'channel', topics: ['tech'] };
  const c = ads.create(ch);
  assert.equal(ads.serve('@a.veil', { placement: 'channel', sid: 'missing' }).reason, 'not a public channel');
  assert.equal(ads.serve('@a.veil', { placement: 'channel', sid: 'priv' }).reason, 'not a public channel');
  assert.equal(ads.serve('@a.veil', { placement: 'channel', sid: 'grp' }).reason, 'not a public channel');
  assert.equal(ads.serve('@a.veil', { placement: 'channel', sid: 'off' }).reason, 'off for this channel');
  assert.equal(ads.serve('@a.veil', { placement: 'channel', sid: 'food' }).reason, 'none eligible');
  const r = ads.serve('@a.veil', { placement: 'channel', sid: 'pub' });
  assert.equal(r.ad.id, c.id);
  assert.ok(r.ad.why.some((w) => w.includes('Tech News')));
  // a status campaign is never served in a channel
  assert.equal(ads.serve('@b.veil', { placement: 'status' }).reason, 'none eligible');
  // a channel campaign with no topics runs in any public channel
  ads.create({ ...ch, name: 'any', topics: [] });
  assert.ok(ads.serve('@a.veil', { placement: 'channel', sid: 'food' }).ad);
});

test('clicks: counted once per person per campaign per day, unknown is 404', () => {
  const { ads, tick } = setup();
  const c = ads.create(base);
  assert.throws(() => ads.click('@a.veil', 'missing'), (e) => e.status === 404);
  // a click without an impression is not counted
  assert.deepEqual(ads.click('@a.veil', c.id), { url: c.url });
  assert.equal(ads.get(c.id).clicks, 0);
  ads.serve('@a.veil', { placement: 'status' });
  ads.click('@a.veil', c.id);
  ads.click('@a.veil', c.id);
  assert.equal(ads.get(c.id).clicks, 1);
  tick(DAY);
  ads.serve('@a.veil', { placement: 'status' });
  ads.click('@a.veil', c.id);
  assert.equal(ads.get(c.id).clicks, 2);
});

test('old "chatlist" campaigns move to the status slot', () => {
  const store = openStore(null);
  const opts = { store, entitlements: () => ({ ads: true }), spaces: { space: () => null }, secret: 's' };
  const first = createAds(opts);
  const c = first.create(base);
  store.db.prepare(`UPDATE ad_campaigns SET placement = 'chatlist' WHERE id = ?`).run(c.id);
  const again = createAds(opts);
  assert.equal(again.get(c.id).placement, 'status');
});
