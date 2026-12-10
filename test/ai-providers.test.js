import test from 'node:test';
import assert from 'node:assert/strict';
import { validateEntry, loadEntries, createAiRegistry } from '../server/ai-providers.js';

const res = (status, body, headers = {}) => ({ ok: status < 300, status, headers: new Headers(headers), json: async () => body, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
const MISTRAL = { name: 'mistral', kind: 'openai', baseUrl: 'https://api.mistral.ai/v1/', apiKeyEnv: 'MISTRAL_API_KEY', smart: ['large'], fast: ['small'], priority: 20 };
const env = (extra = {}) => ({ MISTRAL_API_KEY: 'mk-1', ...extra });

test('parse and validate entries; bad entries are skipped with one warning each', () => {
  const e = env({ AI_PROVIDERS_JSON: JSON.stringify([MISTRAL, { name: 'x', kind: 'nope' }, { ...MISTRAL, name: 'off', enabled: false }, { ...MISTRAL, name: 'nokey', apiKeyEnv: 'MISSING_KEY' }, { name: 'a', kind: 'openai', baseUrl: 'ftp://h', smart: ['m'] }, { name: 'e', kind: 'openai', baseUrl: 'http://h/v1' }]) });
  const { entries, warnings } = loadEntries(e);
  assert.deepEqual(entries.map((x) => x.name), ['mistral']);
  assert.equal(entries[0].baseUrl, 'https://api.mistral.ai/v1');
  assert.equal(warnings.length, 4);
  assert.deepEqual(loadEntries({ AI_PROVIDERS_JSON: '{nope' }).warnings, ['AI_PROVIDERS_JSON: not valid JSON, ignored']);
  assert.equal(loadEntries({ AI_PROVIDERS_FILE: 'p.json' }, () => JSON.stringify([{ name: 'ollama', kind: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', smart: 'auto' }])).entries[0].apiKey, '', 'local server needs no key');
});

test('literal keys are rejected and never echoed', () => {
  const secret = 'sk-live-ABCDEFGHIJKLMNOPQRSTUV';
  for (const bad of [{ ...MISTRAL, apiKey: secret }, { ...MISTRAL, apiKeyEnv: secret }, { ...MISTRAL, headers: { Authorization: `Bearer ${secret}` } }, { ...MISTRAL, baseUrl: `https://u:${secret}@h/v1` }, { ...MISTRAL, baseUrl: `https://h/v1?key=${secret}` }]) {
    const v = validateEntry(bad, env());
    assert.equal(v.ok, false);
    assert.ok(!JSON.stringify(v).includes(secret));
  }
  assert.equal(validateEntry(MISTRAL, env()).ok, true);
});

test('priority orders providers around Google (10); AI_PROVIDER_ORDER overrides', () => {
  const g = { chat: async () => ({ text: 'g', model: 'gm' }), models: async () => ({}), available: () => true };
  const json = JSON.stringify([{ ...MISTRAL, name: 'late', priority: 30 }, { ...MISTRAL, name: 'early', priority: 5 }, { ...MISTRAL, name: 'mid', priority: 20 }]);
  assert.deepEqual(createAiRegistry({ env: env({ AI_PROVIDERS_JSON: json }), google: g }).providers, ['early', 'google', 'mid', 'late']);
  assert.deepEqual(createAiRegistry({ env: env({ AI_PROVIDERS_JSON: json, AI_PROVIDER_ORDER: 'late,google' }), google: g }).providers, ['late', 'google', 'early', 'mid']);
  assert.equal(createAiRegistry({ env: {}, google: null }), null);
});

test('openai adapter: bearer header, auto discovery, thought stripping', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/models')) return res(200, { data: [{ id: 'text-embedding-3' }, { id: 'chat-a' }, { id: 'chat-b' }] });
    return res(200, { choices: [{ message: { content: '<think>x</think>Hello' } }] });
  };
  const r = createAiRegistry({ env: env({ AI_PROVIDERS_JSON: JSON.stringify([{ ...MISTRAL, smart: 'auto' }]) }), google: null, fetchImpl });
  const out = await r.chat([{ role: 'user', content: 'hi' }], { tier: 'smart' });
  assert.deepEqual([out.text, out.model, out.provider], ['Hello', 'chat-a', 'mistral']);
  const post = calls.at(-1);
  assert.equal(post.url, 'https://api.mistral.ai/v1/chat/completions');
  assert.equal(post.init.headers.authorization, 'Bearer mk-1');
  assert.ok(!post.url.includes('mk-1') && !post.init.body.includes('mk-1'));
});

test('anthropic adapter: x-api-key, version header, system split out, text blocks joined', async () => {
  let seen;
  const fetchImpl = async (url, init) => { seen = { url, init }; return res(200, { content: [{ type: 'text', text: 'Hi ' }, { type: 'tool_use' }, { type: 'text', text: 'there' }] }); };
  const entry = { name: 'claude', kind: 'anthropic', apiKeyEnv: 'ANTHROPIC_KEY', fast: ['claude-haiku-5-5'] };
  const r = createAiRegistry({ env: { ANTHROPIC_KEY: 'ak', AI_PROVIDERS_JSON: JSON.stringify([entry]) }, google: null, fetchImpl });
  const out = await r.chat([{ role: 'system', content: 'be brief' }, { role: 'user', content: 'yo' }]);
  assert.equal(out.text, 'Hi there');
  assert.equal(seen.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(seen.init.headers['x-api-key'], 'ak');
  assert.equal(seen.init.headers['anthropic-version'], '2023-06-01');
  const b = JSON.parse(seen.init.body);
  assert.deepEqual([b.system, b.messages], ['be brief', [{ role: 'user', content: 'yo' }]]);
});

test('failover: a failing custom provider hands over to the next; all failing throws failover', async () => {
  const fetchImpl = async (url, init) => (url.includes('bad.test') ? res(503, 'high demand') : res(200, { choices: [{ message: { content: 'from ' + JSON.parse(init.body).model } }] }));
  const json = JSON.stringify([{ ...MISTRAL, name: 'bad', baseUrl: 'https://bad.test/v1', priority: 1, smart: ['b1', 'b2'] }, { ...MISTRAL, name: 'good', baseUrl: 'https://good.test/v1', priority: 2, smart: ['g1'] }]);
  const logs = [];
  const r = createAiRegistry({ env: env({ AI_PROVIDERS_JSON: json }), google: null, fetchImpl, log: (m) => logs.push(m) });
  const out = await r.chat([], { tier: 'smart' });
  assert.deepEqual([out.provider, out.text], ['good', 'from g1']);
  assert.ok(logs.some((m) => /bad failed/.test(m)) && !logs.join('').includes('mk-1'));
  const dead = createAiRegistry({ env: env({ AI_PROVIDERS_JSON: json }), google: null, fetchImpl: async () => res(500, 'x') });
  await assert.rejects(dead.chat([], { tier: 'smart' }), (e) => e.failover === true);
});

test('openai adapter: content as a list of parts is joined; parts that are not text and null content are empty', async () => {
  const replies = [
    { choices: [{ message: { content: [{ type: 'text', text: 'Hel' }, { type: 'image_url', image_url: {} }, { type: 'text', text: 'lo' }] } }] },
    { choices: [{ message: { content: null } }] },
    { choices: [{ message: { content: [{ type: 'image_url' }] } }] },
  ];
  let n = 0;
  const fetchImpl = async () => res(200, replies[n++]);
  const json = JSON.stringify([{ ...MISTRAL, fast: ['a', 'b', 'c'] }]);
  const reg = createAiRegistry({ env: env({ AI_PROVIDERS_JSON: json }), google: null, fetchImpl });
  assert.deepEqual(await reg.chat([{ role: 'user', content: 'hi' }]), { text: 'Hello', model: 'a', provider: 'mistral' });
  await assert.rejects(reg.chat([{ role: 'user', content: 'hi' }]), (e) => e.failover === true && /empty reply/.test(e.message));
});

test('auto model list stamped ahead of a clock that was set back is fetched again', async () => {
  let t = 10_000_000;
  let lists = 0;
  const fetchImpl = async (url) => {
    if (url.endsWith('/models')) { lists++; return res(200, { data: [{ id: `chat-${lists}` }] }); }
    return res(200, { choices: [{ message: { content: 'ok' } }] });
  };
  const r = createAiRegistry({ env: env({ AI_PROVIDERS_JSON: JSON.stringify([{ ...MISTRAL, smart: 'auto' }]) }), google: null, fetchImpl, now: () => t });
  assert.equal((await r.chat([{ role: 'user', content: 'hi' }], { tier: 'smart' })).model, 'chat-1');
  await r.chat([{ role: 'user', content: 'hi' }], { tier: 'smart' });
  assert.equal(lists, 1); // cached
  t -= 2 * 3600e3; // clock set back two hours
  assert.equal((await r.chat([{ role: 'user', content: 'hi' }], { tier: 'smart' })).model, 'chat-2');
});
