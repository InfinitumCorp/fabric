// public/hrvst-usage.js in a small stand-in browser: the queue while signed out stays bounded,
// a backlog goes out in batches, and a malformed overview does not switch sharing on.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const SRC = fs.readFileSync(new URL('../public/hrvst-usage.js', import.meta.url), 'utf8');

function load(fetchImpl) {
  const timers = [];
  const ctx = {
    window: { addEventListener() {} },
    document: { documentElement: { lang: 'en' }, addEventListener() {} },
    fetch: fetchImpl,
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout() {},
    Date, JSON, Object, Array, Number, String, Error, Set, Promise, encodeURIComponent,
  };
  vm.runInNewContext(SRC, ctx);
  return { HRVSTUsage: ctx.window.HRVSTUsage, timers };
}

const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const tick = () => new Promise((r) => setImmediate(r));

test('a backlog built up while signed out is capped and sent in batches', async () => {
  let token = null;
  const sent = [];
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/events')) { sent.push(JSON.parse(init.body).events.length); return ok({}); }
    return ok({ consents: [{ app: 'notes' }] });
  };
  const { HRVSTUsage, timers } = load(fetchImpl);
  token = 't';
  const u = HRVSTUsage.init({ app: 'notes', endpoint: 'https://h.example/v1/usage', token: () => token });
  await tick();
  assert.equal(u.isEnabled(), true);
  token = null; // signed out: nothing can go
  for (let i = 0; i < 1000; i++) u.track('note.create');
  token = 't';
  timers.length = 0;
  u.track('note.create'); // triggers a flush (queue over the flush mark)
  await tick();
  assert.equal(sent[0], 100);
  assert.ok(timers.length >= 1, 'the rest is scheduled');
  timers.shift()();
  await tick();
  assert.equal(sent[1], 100); // 200 kept in all, not 1001
  assert.equal(sent.length, 2);
});

test('an overview without a consents list leaves sharing off', async () => {
  const { HRVSTUsage } = load(async () => ok({}));
  const u = HRVSTUsage.init({ app: 'notes', endpoint: 'https://h.example', token: () => 't' });
  await assert.rejects(u.refresh(), /without consents/);
  assert.equal(u.isEnabled(), false);
});
