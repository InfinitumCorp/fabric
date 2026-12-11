import test from 'node:test';
import assert from 'node:assert/strict';
import { createGoogleAi, rankModels, parseModelId, stripThought, createThoughtStripper } from '../server/google-ai.js';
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

test('model ranking: legacy list, non-chat models dropped', () => {
  const r = rankModels(LIST.models);
  assert.deepEqual(r.smart, ['gemini-2.5-flash', 'gemini-3-pro-preview', 'gemini-2.5-pro', 'gemma-3-27b-it', 'gemini-2.5-flash-lite', 'gemma-3-4b-it']);
  assert.deepEqual(r.fast, ['gemini-2.5-flash-lite', 'gemma-3-4b-it', 'gemma-3-27b-it', 'gemini-2.5-flash']);
  assert.equal(parseModelId('models/gemini-2.5-flash-preview-tts'), null);
});

const LIVE = ['gemini-pro-latest', 'gemini-3.1-pro-preview', 'gemini-flash-latest', 'gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-4-neon',
  'gemini-3.5-flash-lite', 'gemini-flash-lite-latest', 'gemma-4-31b-it', 'gemma-4-26b-a4b-it',
  'gemini-3-pro-image-preview', 'nano-banana-pro-preview', 'lyria-3-pro', 'gemini-3.5-omni', 'gemini-3-flash-live', 'gemini-2.5-flash-native-audio',
  'gemini-2.5-pro-tts', 'gemini-x-transcribe', 'gemini-robotics-er-1.5', 'gemini-2.5-computer-use-preview', 'antigravity-x', 'deep-research-pro',
  'gemini-3-pro-customtools', 'gemini-embedding-001', 'gemini-live-2.5-flash', 'gemini-audio-1'];

test('filter drops every non-chat model; new smart and fast order', () => {
  const r = rankModels(LIVE.map((n) => ({ name: `models/${n}`, supportedGenerationMethods: gen })));
  assert.deepEqual(r.smart, ['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-3.8-flash', 'gemini-flash-latest', 'gemini-3.1-pro-preview', 'gemini-pro-latest',
    'gemma-4-31b-it', 'gemini-3.5-flash-lite', 'gemini-flash-lite-latest', 'gemma-4-26b-a4b-it']);
  assert.deepEqual(r.fast, ['gemini-3.5-flash-lite', 'gemini-flash-lite-latest', 'gemma-4-26b-a4b-it', 'gemma-4-31b-it', 'gemini-3.8-flash', 'gemini-flash-latest']);
  for (const n of LIVE.slice(10)) assert.equal(parseModelId(n), null, n);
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
    return m === 'gemini-2.5-flash' && !seen.some((x) => x !== seen.at(-1) && x.init.body && JSON.parse(x.init.body).model === m) ? res(429, 'RESOURCE_EXHAUSTED', { 'retry-after': '30' }) : ok(`hi from ${m}`);
  };
  let t = 0;
  const g = createGoogleAi({ env: { GEMINI_API_KEY: 'secret' }, fetchImpl, now: () => t });
  const out = await g.chat([{ role: 'user', content: 'x' }], { tier: 'smart' });
  assert.equal(out.model, 'gemini-3-pro-preview');
  assert.equal(seen[0].init.headers['x-goog-api-key'], 'secret');
  assert.ok(!seen.some((s) => s.url.includes('secret')));
  await g.chat([{ role: 'user', content: 'x' }], { tier: 'smart' });
  assert.equal(seen.filter((s) => s.init.body && JSON.parse(s.init.body).model === 'gemini-2.5-flash').length, 1, 'cooled model is skipped');
  t += 31_000;
  assert.equal((await g.chat([{ role: 'user', content: 'x' }], { tier: 'smart' })).model, 'gemini-2.5-flash', 'Retry-After honoured');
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

test('zero-quota 429 (Pro on the free tier) cools the model for 24 h; Retry-After does not shorten it', async () => {
  const hits = [];
  const fetchImpl = async (url, init) => {
    if (url.includes('/models?')) return res(200, LIST);
    const m = JSON.parse(init.body).model; hits.push(m);
    return m === 'gemini-2.5-flash' ? res(429, 'Quota exceeded, limit: 0. Please check your plan and billing details.', { 'retry-after': '5' }) : ok('ok ' + m);
  };
  let t = 0;
  const g = createGoogleAi({ env: { GEMINI_API_KEY: 'k' }, fetchImpl, now: () => t });
  assert.equal((await g.chat([], { tier: 'smart' })).model, 'gemini-3-pro-preview');
  t += 23 * 3600_000;
  await g.chat([], { tier: 'smart' });
  assert.equal(hits.filter((m) => m === 'gemini-2.5-flash').length, 1, 'still cooled after 23 h');
  t += 2 * 3600_000;
  await g.chat([], { tier: 'smart' });
  assert.equal(hits.filter((m) => m === 'gemini-2.5-flash').length, 2, 'retried after 24 h');
});

test('503 "high demand" fails over to the next model and cools only ~60 s', async () => {
  const hits = [];
  const fetchImpl = async (url, init) => {
    if (url.includes('/models?')) return res(200, LIST);
    const m = JSON.parse(init.body).model; hits.push(m);
    return m === 'gemini-2.5-flash' ? res(503, 'This model is currently experiencing high demand.') : ok('ok ' + m);
  };
  let t = 0;
  const g = createGoogleAi({ env: { GEMINI_API_KEY: 'k' }, fetchImpl, now: () => t });
  assert.equal((await g.chat([], { tier: 'smart' })).model, 'gemini-3-pro-preview');
  t += 61_000;
  await g.chat([], { tier: 'smart' });
  assert.equal(hits.filter((m) => m === 'gemini-2.5-flash').length, 2);
});

test('Gemma <thought> blocks are stripped, whole and streamed', async () => {
  assert.equal(stripThought(['<thought>hmm', 'more</thought>', '', 'Answer'].join(String.fromCharCode(10))), 'Answer');
  assert.equal(stripThought('<think>x</think>Yo'), 'Yo');
  assert.equal(stripThought('Plain <thought> mid</thought>'), 'Plain <thought> mid</thought>');
  const s = createThoughtStripper();
  const out = ['<tho', 'ught>zz</tho', 'ught> Hel', 'lo', ' there'].map((c) => s.push(c)).join('') + s.end();
  assert.equal(out, 'Hello there');
  const p = createThoughtStripper();
  assert.equal(['Hi th', 'ere'].map((c) => p.push(c)).join('') + p.end(), 'Hi there');
  const g = createGoogleAi({ env: { GEMINI_API_KEY: 'k' }, fetchImpl: async (u) => (u.includes('/models?') ? res(200, LIST) : ok('<thought>plan</thought>Final')) });
  assert.equal((await g.chat([])).text, 'Final');
});

test('a 200 whose body is not JSON moves on to the next model instead of throwing', async () => {
  const fetchImpl = async (url, init) => {
    if (url.includes('/models?')) return res(200, LIST);
    const m = JSON.parse(init.body).model;
    if (m === 'gemini-2.5-flash') return { ...res(200, ''), json: async () => { throw new SyntaxError('Unexpected end of JSON input'); } };
    return ok(`hi from ${m}`);
  };
  const g = createGoogleAi({ env: { GEMINI_API_KEY: 'k' }, fetchImpl, now: () => 0 });
  const out = await g.chat([{ role: 'user', content: 'x' }], { tier: 'smart' });
  assert.equal(out.model, 'gemini-3-pro-preview');
});
