import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { usageEvent, USAGE_EVENTS, tokenOwner } from '../public/hrvst-boot.js';

// InfinitumCorp/hrvst src/collector/hrvst-usage.js at d0bcc3d (LF line endings).
const OFFICIAL_SHA256 = '4faa68816382af737bad3b0c9e98519385d317d7b7820dad1a8650088209f797';
const COPIES = ['public/hrvst-usage.js', 'app/vendor/hrvst-usage.js', 'android-native/app/src/main/assets/hrvst-usage.js'];
const lf = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('every vendored collector is the official HRVST file, unchanged', () => {
  for (const path of COPIES) {
    assert.equal(createHash('sha256').update(lf(path)).digest('hex'), OFFICIAL_SHA256, path);
  }
});

test('only listed events and allowed values leave the page', () => {
  assert.deepEqual(usageEvent('tab.open', { tab: 'spaces' }), { name: 'tab.open', props: { tab: 'spaces' } });
  assert.deepEqual(usageEvent('message.send', { kind: 'voice', group: true }), { name: 'message.send', props: { kind: 'voice', group: true } });
  assert.deepEqual(usageEvent('app.open'), { name: 'app.open', props: undefined });
  assert.equal(usageEvent('message.read', {}), null);
  assert.equal(usageEvent('toString', {}), null);
  // text, handles and ids never pass, even under an allowed key
  assert.deepEqual(usageEvent('message.send', { kind: 'hello there', group: 'yes', text: 'hi', to: '@ana.veil' }), { name: 'message.send', props: undefined });
  assert.deepEqual(usageEvent('tab.open', { tab: '@ana.veil' }), { name: 'tab.open', props: undefined });
  for (const spec of Object.values(USAGE_EVENTS)) assert.ok(Object.keys(spec).length <= 8);
});

function loadCollector() {
  const listeners = {};
  const calls = [];
  const sandbox = {
    window: { addEventListener: (t, f) => { listeners[t] = f; } },
    document: { addEventListener: () => {}, visibilityState: 'visible' },
    fetch: async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return { ok: true, json: async () => ({}) }; },
    setTimeout: () => 1, clearTimeout: () => {}, Date, Promise, JSON, Object, String, Number, Error,
  };
  vm.runInNewContext(lf('public/hrvst-usage.js'), sandbox);
  return { HRVSTUsage: sandbox.window.HRVSTUsage, calls, listeners };
}

test('official collector: records on launch with a token, sends cleaned events to the real paths', async () => {
  const { HRVSTUsage, calls } = loadCollector();
  let token = null;
  const usage = HRVSTUsage.init({ app: 'fabric', endpoint: 'https://hrvst.example/v1/usage/', token: () => token });
  usage.track('app.open');
  assert.equal(calls.length, 0); // not signed in: queued, nothing sent
  token = 'cid-token';
  await usage.enable();
  await new Promise((r) => setImmediate(r));
  assert.equal(calls[0].url, 'https://hrvst.example/v1/usage/consents');
  assert.deepEqual(calls[0].body, { app: 'fabric' });
  assert.equal(calls[0].init.headers.authorization, 'Bearer cid-token');
  assert.equal(calls[0].init.credentials, 'omit');
  const sent = calls.find((c) => c.url.endsWith('/events'));
  assert.equal(sent.body.app, 'fabric');
  assert.equal(sent.body.events[0].name, 'app.open');
  // identity keys are dropped by the collector itself too
  calls.length = 0;
  usage.track('message.send', { kind: 'text', email: 'a@b.c', user_id: 'x' });
  for (let i = 0; i < 20; i++) usage.track('tab.open', { tab: 'chats' });
  await new Promise((r) => setImmediate(r));
  const batch = calls.find((c) => c.url.endsWith('/events'));
  assert.deepEqual(batch.body.events[0].props, { kind: 'text' });
});

test('official collector: identity words inside a key are dropped, as the HRVST server does', async () => {
  const { HRVSTUsage, calls } = loadCollector();
  const usage = HRVSTUsage.init({ app: 'fabric', endpoint: 'https://hrvst.example/v1/usage', token: () => 'cid-token' });
  await new Promise((r) => setImmediate(r));
  calls.length = 0;
  usage.track('message.send', { kind: 'text', firstname: 'a', homeaddress: 'b', devicemodel: 'c', group: true });
  for (let i = 0; i < 20; i++) usage.track('tab.open', { tab: 'chats' });
  await new Promise((r) => setImmediate(r));
  const batch = calls.find((c) => c.url.endsWith('/events'));
  assert.deepEqual(batch.body.events.find((e) => e.name === 'message.send').props, { kind: 'text', group: true });
});

test('official collector: clear() drops events still waiting to be sent', async () => {
  const { HRVSTUsage, calls } = loadCollector();
  let token = null;
  const usage = HRVSTUsage.init({ app: 'fabric', endpoint: 'https://hrvst.example/v1/usage', token: () => token });
  usage.track('tab.open', { tab: 'chats' });
  usage.clear();
  token = 'cid-token';
  await usage.enable();
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.filter((c) => c.url.endsWith('/events')).length, 0);
});

test('the device queue is bound to the Cumulus ID in the token, and nothing else', () => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  assert.equal(tokenOwner(`${b64({ alg: 'ES256' })}.${b64({ sub: 'cid_7f3a' })}.sig`), 'cid_7f3a');
  assert.equal(tokenOwner(`x.${b64({ sub: 12 })}.y`), null);
  assert.equal(tokenOwner(`x.${b64({ sub: '<script>' })}.y`), null);
  assert.equal(tokenOwner('not-a-jwt'), null);
  assert.equal(tokenOwner(null), null);
});

test('official collector: unsent events wait on the device for the same person only', async () => {
  const store = new Map();
  const localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  const first = loadCollector();
  let who = 'cid_a';
  const a = first.HRVSTUsage.init({ app: 'fabric', endpoint: 'https://hrvst.example/v1/usage', token: () => null, owner: () => who, storage: localStorage });
  a.track('tab.open', { tab: 'chats' });
  first.listeners.pagehide?.();
  first.listeners.beforeunload?.();
  const kept = [...store.values()].map((v) => JSON.parse(v));
  if (kept.length) assert.equal(kept[0].owner, 'cid_a');
  // someone else signs in on the next launch: the first person's events are dropped, not sent
  who = 'cid_b';
  const second = loadCollector();
  const b = second.HRVSTUsage.init({ app: 'fabric', endpoint: 'https://hrvst.example/v1/usage', token: () => 'tok-b', owner: () => who, storage: localStorage });
  await b.enable();
  for (let i = 0; i < 20; i++) b.track('app.open');
  await new Promise((r) => setImmediate(r));
  for (const c of second.calls.filter((c) => c.url.endsWith('/events'))) {
    assert.ok(!c.body.events.some((e) => e.name === 'tab.open'), "another person's queued event was sent");
  }
});
