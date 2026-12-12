// public/hrvst-boot.js with the real collector (public/hrvst-usage.js) in a small stand-in browser.
// The collector checks consent as soon as it starts. Before, boot posted consent at the same time,
// and when that first check (sent before consent existed) answered last, it switched sharing off
// again: app.open was dropped on a person's first launch.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const SRC = fs.readFileSync(new URL('../public/hrvst-usage.js', import.meta.url), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('first launch: consent is recorded, sharing stays on and app.open is queued', async () => {
  const consents = [];
  const calls = [];
  const sentEvents = [];
  const listeners = {};
  // HRVST: the overview is read when the request arrives and answered after 30 ms; a consent
  // post answers after 5 ms (so a check sent earlier can answer after it)
  const hrvstFetch = async (url, init) => {
    const path = new URL(url).pathname;
    calls.push(`${init?.method || 'GET'} ${path}`);
    if (path.endsWith('/events')) { sentEvents.push(...JSON.parse(init.body).events.map((e) => e.name)); return { ok: true, status: 200, json: async () => ({}) }; }
    if (path.endsWith('/consents')) { consents.push(JSON.parse(init.body).app); await sleep(5); return { ok: true, status: 200, json: async () => ({}) }; }
    const snapshot = consents.map((app) => ({ app }));
    await sleep(30);
    return { ok: true, status: 200, json: async () => ({ consents: snapshot }) };
  };
  const ctx = {
    window: { addEventListener: (type, fn) => { listeners[type] = fn; } },
    document: { documentElement: { lang: 'en' }, addEventListener() {} },
    fetch: hrvstFetch,
    setTimeout: () => 0, // no flush timer in this test: the queue is checked directly
    clearTimeout() {},
    Date, JSON, Object, Array, Number, String, Error, Set, Promise, encodeURIComponent,
  };
  vm.runInNewContext(SRC, ctx);
  const store = new Map([['fabric-cid-token', 'id-token']]);
  const saved = { HRVSTUsage: globalThis.HRVSTUsage, sessionStorage: globalThis.sessionStorage, fetch: globalThis.fetch, fabricHrvst: globalThis.fabricHrvst };
  globalThis.HRVSTUsage = ctx.window.HRVSTUsage;
  globalThis.sessionStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  globalThis.fetch = async () => ({ json: async () => ({ enabled: true, app: 'fabric', appName: 'FabriC++', endpoint: 'https://hrvst.example/v1/usage' }) });
  let usage;
  const realInit = ctx.window.HRVSTUsage.init;
  globalThis.HRVSTUsage = { init: (o) => (usage = realInit(o)) };
  try {
    const { mountHrvst } = await import(`../public/hrvst-boot.js?t=${Date.now()}`);
    await mountHrvst();
    await sleep(80); // every check in flight has answered
    assert.deepEqual(consents, ['fabric']);
    assert.equal(usage.isEnabled(), true, 'sharing is on after the first launch');
    // leaving the page flushes what is queued: app.open goes out
    listeners.pagehide();
    await sleep(10);
    assert.deepEqual(sentEvents, ['app.open']);
  } finally {
    Object.assign(globalThis, saved);
  }
});
