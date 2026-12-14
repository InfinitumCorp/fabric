// server/ads.js: sponsored posts are chosen by the slot (Status) or the public channel's topic,
// never by the person; Plus accounts get none; caps hold per account per day; a click counts once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../server/store.js';
import { createAds, DAILY_PER_ACCOUNT } from '../server/ads.js';
import { createRelay } from '../server/relay.js';
import { signIn } from './phone-helpers.js';

const DAY = 24 * 3600_000;

function setup({ plus = new Set(), spaces = {} } = {}) {
  const store = openStore(null);
  let t = Date.UTC(2026, 11, 10, 12);
  const ads = createAds({
    store, secret: 'test-secret', now: () => t,
    entitlements: (h) => ({ ads: !plus.has(h) }),
    spaces: { space: (sid) => spaces[sid] || null },
  });
  return { store, ads, tick: (ms) => { t += ms; }, at: () => t };
}

const base = { name: 'Spring', advertiser: 'Acme', headline: 'Hello', body: 'Body', url: 'https://acme.example/x', status: 'active' };

test('campaigns: bad input refused, good input cleaned', () => {
  const { ads } = setup();
  for (const bad of [
    { ...base, url: 'http://acme.example/' },
    { ...base, url: 'https://user:pw@acme.example/' },
    { ...base, url: 'javascript:alert(1)' },
    { ...base, placement: 'chatlist' },
    { ...base, placement: 'status', topics: ['tech'] },
    { ...base, placement: 'channel', topics: ['not-a-topic'] },
    { ...base, placement: 'status', freqCap: 0 },
    { ...base, placement: 'status', freqCap: 11 },
    { ...base, placement: 'status', maxImpressions: -1 },
    { ...base, placement: 'status', status: 'running' },
    { ...base, placement: 'status', headline: '' },
  ]) assert.throws(() => ads.create(bad), (e) => e.status === 400, JSON.stringify(bad));
  const c = ads.create({ ...base, placement: 'status', headline: 'Hi‮ there\u0007' });
  assert.equal(c.headline, 'Hi there', 'controls and bidi overrides stripped');
  assert.equal(c.cta, 'Learn more');
  assert.equal(c.freqCap, 3);
  assert.throws(() => ads.update('nope', {}), (e) => e.status === 404);
  assert.equal(ads.update(c.id, { status: 'paused' }).status, 'paused');
});

test('Plus accounts get no ads; free accounts get the Status ad, capped per campaign', () => {
  const { ads } = setup({ plus: new Set(['@paid.veil']) });
  const c = ads.create({ ...base, placement: 'status', freqCap: 2 });
  assert.deepEqual(ads.serve('@paid.veil', { placement: 'status' }), { ad: null, reason: 'plus' });
  assert.equal(ads.serve('@free.veil', { placement: 'status' }).ad.id, c.id);
  assert.equal(ads.serve('@free.veil', { placement: 'status' }).ad.id, c.id);
  assert.equal(ads.serve('@free.veil', { placement: 'status' }).reason, 'none eligible', 'freq cap reached');
  assert.equal(ads.serve('@other.veil', { placement: 'status' }).ad.id, c.id, 'the cap is per account');
  assert.equal(ads.get(c.id).impressions, 3);
  assert.throws(() => ads.serve('@free.veil', { placement: 'chatlist' }), (e) => e.status === 400);
});

test('the daily cap covers all campaigns together and resets the next UTC day', () => {
  const { ads, tick } = setup();
  for (let i = 0; i < 4; i++) ads.create({ ...base, name: `c${i}`, placement: 'status', freqCap: 10 });
  for (let i = 0; i < DAILY_PER_ACCOUNT; i++) assert.ok(ads.serve('@free.veil', { placement: 'status' }).ad);
  assert.equal(ads.serve('@free.veil', { placement: 'status' }).reason, 'daily cap');
  tick(DAY);
  assert.ok(ads.serve('@free.veil', { placement: 'status' }).ad, 'a new day');
});

test('least-shown campaign goes first; schedule and impression limits hold', () => {
  const { ads, at } = setup();
  const a = ads.create({ ...base, name: 'a', placement: 'status' });
  const b = ads.create({ ...base, name: 'b', placement: 'status' });
  const first = ads.serve('@u1.veil', { placement: 'status' }).ad.id;
  const second = ads.serve('@u2.veil', { placement: 'status' }).ad.id;
  assert.deepEqual(new Set([first, second]), new Set([a.id, b.id]), 'both shown before either twice');
  ads.update(a.id, { maxImpressions: 1 });
  ads.update(b.id, { startsAt: at() + DAY });
  assert.equal(ads.serve('@u3.veil', { placement: 'status' }).reason, 'none eligible');
});

test('channel ads: public channels with ads on only, matched by the channel topic', () => {
  const spaces = {
    pub: { kind: 'channel', visibility: 'public', ads: true, topic: 'tech', name: 'Tech news' },
    off: { kind: 'channel', visibility: 'public', ads: false, topic: 'tech', name: 'No ads' },
    priv: { kind: 'channel', visibility: 'private', ads: true, topic: 'tech', name: 'Private' },
    grp: { kind: 'group', visibility: 'public', ads: true, topic: 'tech', name: 'Group' },
    food: { kind: 'channel', visibility: 'public', ads: true, topic: 'food', name: 'Food' },
  };
  const { ads } = setup({ spaces });
  const c = ads.create({ ...base, placement: 'channel', topics: ['tech'] });
  assert.equal(ads.serve('@u.veil', { placement: 'channel', sid: 'pub' }).ad.id, c.id);
  assert.equal(ads.serve('@u.veil', { placement: 'channel', sid: 'off' }).reason, 'off for this channel');
  assert.equal(ads.serve('@u.veil', { placement: 'channel', sid: 'priv' }).reason, 'not a public channel');
  assert.equal(ads.serve('@u.veil', { placement: 'channel', sid: 'grp' }).reason, 'not a public channel');
  assert.equal(ads.serve('@u.veil', { placement: 'channel', sid: 'missing' }).reason, 'not a public channel');
  assert.equal(ads.serve('@u.veil', { placement: 'channel', sid: 'food' }).reason, 'none eligible', 'topic does not match');
  assert.equal(ads.serve('@u.veil', { placement: 'status' }).reason, 'none eligible', 'a channel ad is not a Status ad');
});

test('a click counts once per account per day, and only after the ad was shown', () => {
  const { ads } = setup();
  const c = ads.create({ ...base, placement: 'status' });
  assert.equal(ads.click('@u.veil', c.id).url, c.url);
  assert.equal(ads.get(c.id).clicks, 0, 'no impression, no click');
  ads.serve('@u.veil', { placement: 'status' });
  ads.click('@u.veil', c.id);
  ads.click('@u.veil', c.id);
  assert.equal(ads.get(c.id).clicks, 1);
  assert.throws(() => ads.click('@u.veil', 'nope'), (e) => e.status === 404);
});

test('the per-day counts hold no handle', () => {
  const { store, ads } = setup();
  ads.create({ ...base, placement: 'status' });
  ads.serve('@someone.veil', { placement: 'status' });
  const rows = store.db.prepare('SELECT * FROM ad_caps').all();
  assert.equal(rows.length, 1);
  assert.ok(!JSON.stringify(rows).includes('someone'));
});

test('campaigns from the earlier "chatlist" slot move to Status', () => {
  const store = openStore(null);
  const mk = () => createAds({ store, secret: 's', entitlements: () => ({ ads: true }), spaces: { space: () => null } });
  const ads = mk();
  const c = ads.create({ ...base, placement: 'status' });
  store.db.prepare("UPDATE ad_campaigns SET placement = 'chatlist' WHERE id = ?").run(c.id);
  assert.equal(mk().get(c.id).placement, 'status');
});

test('relay: a suspended owner\'s channel gets no sponsored posts until the suspension lifts', async (t) => {
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {}, operatorToken: 'op' });
  t.after(() => relay.close());
  const operator = async (action) => {
    const r = await fetch(`http://127.0.0.1:${relay.port}/api/suspensions`, { method: 'POST', headers: { authorization: 'Bearer op' }, body: JSON.stringify({ handle: '@ann.veil', action }) });
    assert.equal(r.status, 200);
  };
  const ann = await signIn(relay.port, '@ann.veil');
  t.after(() => ann.ws.close());
  const { space } = relay.spaces.ops.create('@ann.veil', { kind: 'channel', visibility: 'public', name: 'Ann Daily', handle: '+anndaily' });
  const c = relay.ads.create({ ...base, placement: 'channel' });
  const serve = () => relay.ads.serve('@ben.veil', { placement: 'channel', sid: space.id });

  await operator('suspend');
  // the same answer as for a channel that isn't there, and nothing is counted against the campaign
  assert.deepEqual(serve(), { ad: null, reason: 'not a public channel' });
  assert.equal(relay.ads.get(c.id).impressions, 0);

  await operator('lift');
  assert.equal(serve().ad.id, c.id);
  assert.equal(relay.ads.get(c.id).impressions, 1);
});
