import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// The page globals the collector and the boot module use.
const listeners = new Map();
const store = new Map();
globalThis.window = globalThis;
globalThis.addEventListener = (type, fn) => listeners.set(type, [...(listeners.get(type) || []), fn]);
globalThis.dispatchEvent = (ev) => { for (const fn of listeners.get(ev.type) || []) fn(ev); return true; };
globalThis.document = { addEventListener() {}, visibilityState: 'visible' };
globalThis.sessionStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

const calls = [];
globalThis.fetch = async (url, init = {}) => {
  if (url === '/api/hrvst') {
    return { ok: true, json: async () => ({ enabled: true, app: 'fabric', endpoint: 'https://hrvst.example/v1/usage' }) };
  }
  calls.push({ url, auth: init.headers?.authorization, body: init.body ? JSON.parse(init.body) : null });
  return { ok: true, status: 200, json: async () => ({}) };
};

// The official collector, exactly as shipped in public/.
vm.runInThisContext(readFileSync(new URL('../public/hrvst-usage.js', import.meta.url), 'utf8'));
const { mountHrvst, hrvstSignedIn, hrvstTrack, hrvstEvent, hrvstPlatform, shellExits, shellInstall, hrvstOwner } = await import('../public/hrvst-boot.js');

const tick = () => new Promise((r) => setTimeout(r, 0));

test('the shipped collector is the official always-on one', () => {
  const src = readFileSync(new URL('../public/hrvst-usage.js', import.meta.url), 'utf8');
  assert.match(src, /always on/);
  assert.doesNotMatch(src, /renderToggle/);
  for (const copy of ['../app/vendor/hrvst-usage.js', '../android-native/app/src/main/assets/hrvst-usage.js']) {
    assert.equal(readFileSync(new URL(copy, import.meta.url), 'utf8'), src, copy);
  }
});

test('only listed events and listed property values pass', () => {
  assert.equal(hrvstEvent('message.read'), null);
  assert.deepEqual(hrvstEvent('message.send', { kind: 'photo', to: 'alice', text: 'hi' }), { name: 'message.send', props: { kind: 'photo' } });
  assert.deepEqual(hrvstEvent('message.send', { kind: 'alice@example.com' }), { name: 'message.send', props: {} });
  assert.deepEqual(hrvstEvent('call.start', { video: 'yes' }), { name: 'call.start', props: {} });
  assert.deepEqual(hrvstEvent('tab.open', { tab: 'chats' }), { name: 'tab.open', props: { tab: 'chats' } });
});

test('nothing is sent before sign-in; after it, the record is created and events follow', async () => {
  await mountHrvst();
  hrvstTrack('tab.open', { tab: 'calls' });
  await tick();
  assert.equal(calls.length, 0, 'no token, no request');

  hrvstSignedIn('cid-token-1');
  await tick();
  const consent = calls.find((c) => c.url.endsWith('/consents'));
  assert.ok(consent, 'collection record requested');
  assert.equal(consent.auth, 'Bearer cid-token-1');
  assert.deepEqual(consent.body, { app: 'fabric' });

  hrvstTrack('message.send', { kind: 'text' });
  // pagehide flushes the queue at once
  for (const fn of listeners.get('pagehide') || []) fn();
  await tick();
  const sent = calls.filter((c) => c.url.endsWith('/events')).flatMap((c) => c.body.events);
  const names = sent.map((e) => e.name);
  assert.ok(names.includes('app.open'));
  assert.ok(sent.find((e) => e.name === 'app.open').props.platform, 'app.open carries the platform HRVST requires');
  assert.ok(names.includes('message.send'));
  assert.ok(names.includes('tab.open'), 'queued before sign-in, sent after');
  for (const e of sent) assert.match(e.eid, /^[A-Za-z0-9_-]{8,40}$/, 'each event has an id for the HRVST duplicate check');
  for (const e of sent) {
    for (const v of Object.values(e.props || {})) assert.ok(typeof v === 'boolean' || /^[a-z]+$|^\d+(\.\d+)*$/.test(v), `coarse value only: ${v}`);
  }
});

test('app.open carries the platform the HRVST catalog requires', () => {
  assert.equal(hrvstEvent('app.open'), null, 'no platform, not sent (HRVST would drop it)');
  assert.deepEqual(hrvstEvent('app.open', { platform: 'tv' }), null);
  const shell = 'Mozilla/5.0 (Linux; Android 15; KM4) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36 FabricAndroid/0.21.0';
  assert.deepEqual(hrvstPlatform(shell), { platform: 'android', os: 'android', app_version: '0.21.0' });
  const desk = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0 Electron/33.0 Safari/537.36 FabricDesktop/1.4.2';
  assert.deepEqual(hrvstPlatform(desk), { platform: 'desktop', os: 'windows', app_version: '1.4.2' });
  assert.deepEqual(hrvstPlatform('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1'), { platform: 'web', os: 'ios' });
  assert.deepEqual(hrvstEvent('app.open', { ...hrvstPlatform(shell), model: 'KM4' }),
    { name: 'app.open', props: { platform: 'android', os: 'android', app_version: '0.21.0' } }, 'device model never leaves');
});

test('crashes and ANRs the Android shell kept go out by kind only', () => {
  assert.deepEqual(shellExits(undefined), []);
  assert.deepEqual(shellExits({}), []);
  assert.deepEqual(shellExits({ pastExits: () => '' }), []);
  assert.deepEqual(shellExits({ pastExits: () => 'crash,anr,stack at x' }), ['crash', 'anr']);
  assert.deepEqual(shellExits({ pastExits: () => { throw new Error('gone'); } }), []);
  assert.deepEqual(hrvstEvent('error.app', { kind: 'crash', fatal: true, app_version: '0.21.0', message: 'boom' }),
    { name: 'error.app', props: { kind: 'crash', fatal: true, app_version: '0.21.0' } });
  assert.equal(hrvstEvent('error.app', { fatal: true }), null, 'kind is required');
});

test('the Android shell adds its build and install source to app.open', () => {
  assert.deepEqual(shellInstall(undefined), {});
  assert.deepEqual(shellInstall({ installInfo: () => '25,store' }), { build: '25', install_source: 'store' });
  assert.deepEqual(hrvstEvent('app.open', { platform: 'android', ...shellInstall({ installInfo: () => '25 x,org.example.market' }) }),
    { name: 'app.open', props: { platform: 'android' } }, 'only catalog values pass');
});

test('the device queue is keyed to a hash of the token subject, never the Cumulus ID itself', () => {
  const jwt = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
  const a = hrvstOwner(jwt({ sub: 'cid_alice_123' }));
  assert.match(a, /^o[0-9a-f]{16}$/);
  assert.equal(hrvstOwner(jwt({ sub: 'cid_alice_123' })), a, 'stable for the same person');
  assert.notEqual(hrvstOwner(jwt({ sub: 'cid_bob_456' })), a, 'different people, different keys');
  assert.doesNotMatch(a, /alice/);
  assert.equal(hrvstOwner('opaque-token'), null, 'no subject: memory only');
  assert.equal(hrvstOwner(jwt({})), null);
  assert.equal(hrvstOwner(null), null);
});

test('without an owner the collector keeps nothing on the device', () => {
  const saved = new Map();
  const storage = { getItem: (k) => saved.get(k) ?? null, setItem: (k, v) => saved.set(k, v), removeItem: (k) => saved.delete(k) };
  const u = globalThis.HRVSTUsage.init({ app: 'fabric-t', endpoint: 'https://hrvst.example/v1/usage', token: () => null, storage });
  u.track('tab.open', { tab: 'chats' });
  assert.equal(saved.size, 0);
});
