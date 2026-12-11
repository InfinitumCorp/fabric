// landing/public/account.js in a VM with a fake DOM: the first (signed-out) load's catalog answer
// arrives after the account bar signed in and a second load painted the plan. The late answer must
// not overwrite it with "could not be loaded" or show Upgrade.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

test('account page: a late answer from an older load does not repaint the plan', async () => {
  const src = fs.readFileSync(new URL('../landing/public/account.js', import.meta.url), 'utf8');
  const els = {};
  const el = (id) => (els[id] ??= { id, textContent: '', hidden: false, replaceChildren() {}, addEventListener() {}, append() {} });
  let signedIn = false;
  const listeners = {};
  const pending = [];
  const answer = (i, body) => pending[i].res({ ok: true, status: 200, json: async () => body });
  const ctx = {
    document: { readyState: 'complete', querySelector: () => null, getElementById: el, createElement: () => el(`x${Math.random()}`), addEventListener() {} },
    window: { addEventListener: (t, f) => { listeners[t] = f; }, CumulusBar: { token: () => (signedIn ? 'tok' : null) } },
    location: { origin: 'https://x', pathname: '/account', search: '' }, history: { replaceState() {} },
    fetch: (url) => new Promise((res) => pending.push({ url, res })),
    AbortSignal, URLSearchParams, Array, Set, Number, Math, Error, JSON, setTimeout,
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const catalog = { plans: [{ id: 'fabric_business', name: 'Business', product: 'fabric', priceCents: 900, interval: 'month' }] };
  await tick(); // load 1 (signed out) waits on the catalog
  signedIn = true; listeners['cumulus-id'](); await tick(); // load 2 waits on the catalog
  answer(1, catalog); await tick();
  answer(2, { products: [{ product: 'fabric', plan: 'fabric_business', status: 'active', seats: 1 }] }); await tick();
  const painted = els.current.textContent;
  answer(0, catalog); await tick(); // load 1's late answer
  for (let i = 3; i < pending.length; i++) answer(i, { products: [] });
  await tick();
  assert.match(painted, /Business/);
  assert.equal(els.current.textContent, painted);
  assert.equal(els.upgrade.hidden, true);
});
