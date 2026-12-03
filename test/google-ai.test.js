import test from 'node:test';
import assert from 'node:assert/strict';
import { createGoogleAi, rankModels, parseModelId } from '../server/google-ai.js';
import { withGoogleFirst } from '../server/scalvs-ai.js';

const gen = ['generateContent'];
const LIST = { models: [
  { name: 'models/gemini-2.5-pro', supportedGenerationMethods: gen },
  { name: 'models/gemini-3-pro-preview', supportedGenerationMethods: gen },
  { name: 'models/gemini-2.5-flash', supportedGenerationMethods: gen },
  { name: 'models/gemini-2.5-flash-lite', supportedGenerationMethods: gen },
  { name: 'models/gemini-2.5-flash-preview-tts', supportedGenerationMethods: gen },
  { name: 'models/gemini-embedding-001', supportedGenerationMethods: ['embedContent'] },
  { name: 'models/gemma-3-4b-it', supportedGenerationMethods: gen },
  { name: 'models/gemma-3-27b-it', supportedGenerationMethods: gen },
  { name: 'models/gemini-live-2.5-flash', supportedGenerationMethods: gen },
] };

const res = (status, body, headers = {}) => ({ ok: status < 300, status, headers: new Headers(headers), json: async () => body, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
const ok = (t) => res(200, { choices: [{ message: { content: t } }] });

test('model ranking: newest Pro, Flash, Gemma; fast tier starts at Flash-Lite; non-chat models dropped', () => {
  const r = rankModels(LIST.models);
  assert.deepEqual(r.smart, ['gemini-3-pro-preview', 'gemini-2.5-pro', 'gemini-2.5-flash', 'gemma-3-27b-it', 'gemma-3-4b-it']);
  assert.deepEqual(r.fast, ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemma-3-27b-it', 'gemma-3-4b-it']);
  assert.equal(parseModelId('models/gemini-2.5-flash-preview-tts'), null);
});

test('no key = provider absent', () => {
  assert.equal(createGoogleAi({ env: {} }), null);
  assert.ok(createGoogleAi({ env: { GOOGLE_API_KEY: 'k' }, fetchImpl: async () => res(500, '') }));
});

test('429 cools the model and the next ranked one answers; key is sent as a header only', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    if (url.includes('/models?')) return res(200, LIST);
    const m = JSON.parse(init.body).model;
    return m === 'gemini-3-pro-preview' && !seen.some((x) => x !== seen.at(-1) && x.init.body && JSON.parse(x.init.body).model === m) ? res(429, 'RESOURCE_EXHAUSTED', { 'retry-after': '30' }) : ok(`hi from ${m}`);
  };
  let t = 0;
  const g = createGoogleAi({ env: { GEMINI_API_KEY: 'secret' }, fetchImpl, now: () => t });
  const out = await g.chat([{ role: 'user', content: 'x' }], { tier: 'smart' });
  assert.equal(out.model, 'gemini-2.5-pro');
  assert.equal(seen[0].init.headers['x-goog-api-key'], 'secret');
  assert.ok(!seen.some((s) => s.url.includes('secret')));
  await g.chat([{ role: 'user', content: 'x' }], { tier: 'smart' });
  assert.equal(seen.filter((s) => s.init.body && JSON.parse(s.init.body).model === 'gemini-3-pro-preview').length, 1, 'cooled model is skipped');
  t += 31_000;
  assert.equal((await g.chat([{ role: 'user', content: 'x' }], { tier: 'smart' })).model, 'gemini-3-pro-preview', 'Retry-After honoured');
});

test('pins, and the static fallback when the list call fails', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push(url); if (url.includes('/models?')) throw new Error('down'); return ok('ok:' + JSON.parse(init.body).model); };
  const g = createGoogleAi({ env: { GEMINI_API_KEY: 'k' }, fetchImpl });
  assert.equal((await g.chat([], { tier: 'smart' })).model, 'gemini-flash-latest');
  const p = createGoogleAi({ env: { GEMINI_API_KEY: 'k', GEMINI_FAST_MODEL: 'my-pin' }, fetchImpl });
  assert.equal((await p.chat([], { tier: 'fast' })).model, 'my-pin');
});

test('geo-block 400 is a failover and rests the Google host', async () => {
  let chatCalls = 0;
  const fetchImpl = async (url) => { if (url.includes('/models?')) return res(200, LIST); chatCalls++; return res(400, 'User location is not supported for the API use.'); };
  let t = 0;
  const g = createGoogleAi({ env: { GEMINI_API_KEY: 'k' }, fetchImpl, now: () => t, log: () => {} });
  await assert.rejects(g.chat([]), (e) => e.failover === true);
  assert.equal(chatCalls, 1);
  assert.equal(g.available(), false);
  await assert.rejects(g.chat([]), (e) => e.failover === true);
  assert.equal(chatCalls, 1, 'no further calls during the cooldown');
  t += 3600_001;
  assert.equal(g.available(), true);
});

test('Scalvs: Google first, falls through to the existing route on failover', async () => {
  const logs = [];
  const fail = { available: () => true, chat: async () => { throw Object.assign(new Error('google 429'), { failover: true }); } };
  const fb = { ask: async (h, t) => `fallback:${t}` };
  const ai = withGoogleFirst({ google: fail, fallback: fb, log: (m) => logs.push(m) });
  assert.equal(await ai.ask('@a.veil', 'hi'), 'fallback:hi');
  const good = { available: () => true, chat: async (msgs) => ({ text: `g${msgs.length}`, model: 'm' }) };
  const ai2 = withGoogleFirst({ google: good, fallback: fb });
  assert.equal(await ai2.ask('@a.veil', 'one'), 'g2');
  assert.equal(await ai2.ask('@a.veil', 'two'), 'g4', 'history is kept');
  assert.equal(withGoogleFirst({ google: null, fallback: fb }), fb, 'no key: unchanged');
  await assert.rejects(withGoogleFirst({ google: fail, fallback: null, log: () => {} }).ask('@a', 'x'), (e) => /busy/.test(e.userMessage));
});
