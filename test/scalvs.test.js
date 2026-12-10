import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createRelay } from '../server/relay.js';
import { runTask, calc, parseDuration, fmtDuration, MAX_REMINDERS } from '../server/scalvs-tasks.js';
import Anthropic from '@anthropic-ai/sdk';
import { createAi, aiFromEnv, DEFAULT_MODEL, idleSweeper } from '../server/scalvs-ai.js';
import { SCALVS_HANDLE } from '../server/scalvs.js';
import { generateUserIdentity, generateSigningKey, ownershipProof } from '../shared/crypto.js';
import { SessionManager, emptyStore } from '../shared/session.js';
import { signDeviceList, newDeviceId, deviceAddr, findDevice } from '../shared/devices.js';
import { seal } from '../shared/sealed.js';

// ---------- task engine ----------
function reminders() {
  const list = [];
  return { list: () => list, add: (at, text) => list.push({ at, text }), clear: () => list.splice(0).length };
}
const ctx = (extra = {}) => ({ handle: '@amy.veil', now: 0, reminders: reminders(), ai: null, ...extra });

test('calc: arithmetic without eval, precedence, functions, nothing else', () => {
  assert.equal(calc('2+3*4'), 14);
  assert.equal(calc('2*(3+4)^2'), 98);
  assert.equal(calc('2^3^2'), 512, 'right-associative powers');
  assert.equal(calc('-2^2'), -4);
  assert.equal(calc('sqrt(16) + abs(-3)'), 7);
  assert.equal(calc('10 % 4'), 2);
  assert.equal(calc('1,000 * 3'), 3000);
  assert.equal(calc('6 × 7 ÷ 2'), 21);
  assert.ok(Math.abs(calc('pi') - Math.PI) < 1e-12);
  for (const bad of ['process.exit()', '2+', '(1', 'constructor', '1/0', 'alert(1)', '', 'constructor(5)+1', 'toString(1)', '__proto__']) assert.throws(() => calc(bad), bad);
  assert.throws(() => calc('('.repeat(150) + '1' + ')'.repeat(150)), 'deep nesting is refused');
});

test('durations: units, words, combinations', () => {
  assert.deepEqual(parseDuration('20m to call Ana'), { ms: 20 * 60_000, rest: 'to call ana', used: 4 });
  assert.equal(parseDuration('1h30m stretch').ms, 90 * 60_000);
  assert.equal(parseDuration('2 hours and 5 minutes x').ms, (125) * 60_000);
  assert.equal(parseDuration('call Ana'), null);
  assert.equal(fmtDuration(90 * 60_000 + 5000), '1h 30m 5s');
});

test('tasks: built-ins run here, unknown ones go to the AI hook only when there is one', async () => {
  assert.equal((await runTask('calc 2+2', ctx())).reply, '2+2 = 4');
  assert.equal((await runTask('7*6', ctx())).reply, '7*6 = 42', 'a bare sum is a calc task');
  assert.equal((await runTask('/ping', ctx())).reply, 'pong');
  assert.match((await runTask('time UTC', ctx())).reply, /1970/);
  assert.match((await runTask('time Not/AZone', ctx())).reply, /don't know the time zone/);
  assert.match((await runTask('roll 3d6', ctx())).reply, /^🎲 \d+ \+ \d+ \+ \d+ = \d+$/);
  assert.match((await runTask('uuid', ctx())).reply, /^[0-9a-f-]{36}$/);
  assert.equal((await runTask('password 32', ctx())).reply.length, 32);
  const help = (await runTask('help', ctx())).reply;
  assert.match(help, /calc/);
  assert.doesNotMatch(help, /Anthropic/, 'no AI note when AI tasks are off');
  assert.match((await runTask('help', ctx({ ai: async () => '' }))).reply, /Anthropic/, 'the AI note says where AI tasks go');

  const off = await runTask('write a haiku about rain', ctx());
  assert.equal(off.kind, 'unknown');
  const asked = [];
  const on = await runTask('write a haiku about rain', ctx({ ai: async (t) => { asked.push(t); return 'Rain on the window'; } }));
  assert.deepEqual(on, { reply: 'Rain on the window', kind: 'ai' });
  assert.deepEqual(asked, ['write a haiku about rain']);
  const failed = await runTask('plan my week', ctx({ ai: async () => { throw new Error('boom'); } }));
  assert.equal(failed.kind, 'ai_error');
  assert.doesNotMatch(failed.reply, /boom/, 'internal errors are not shown');

  // model output is cleaned like everything else that reaches the page
  assert.equal((await runTask('x?', ctx({ ai: async () => 'ok‮ evil\u0007' }))).reply, 'ok evil');
});

test('reminders: set, list, cancel, limits', async () => {
  const c = ctx({ now: 1000 });
  assert.match((await runTask('remind me in 20m to call Ana', c)).reply, /in 20m I'll remind you: call Ana/);
  // lower-casing 'İ' gives two characters: the reminder's text is still cut where the duration ends
  assert.match((await runTask('remind me in 5m to fly to İstanbul', ctx({ now: 1000 }))).reply, /in 5m I'll remind you: fly to İstanbul$/);
  assert.deepEqual(c.reminders.list(), [{ at: 1000 + 20 * 60_000, text: 'call Ana' }]);
  assert.match((await runTask('reminders', c)).reply, /in 20m: call Ana/);
  assert.match((await runTask('remind me in 8 days to x', c)).reply, /up to 7 days/);
  assert.match((await runTask('remind me to x', c)).reply, /Try:/);
  for (let i = 1; i < MAX_REMINDERS; i++) await runTask(`remind ${i}m x`, c);
  assert.match((await runTask('remind 5m one too many', c)).reply, /already have/);
  assert.equal((await runTask('cancel reminders', c)).reply, `Cancelled ${MAX_REMINDERS} reminders.`);
});

test('AI tasks: one Claude call each, chat history resent unchanged, daily cap, refusals', async () => {
  const calls = [];
  let answer = { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'Sure.' }] };
  const client = { beta: { messages: { create: async (req) => { calls.push(structuredClone(req)); return answer; } } } };
  let t = 0;
  const ai = createAi({ client, dailyPerUser: 3, now: () => t, log: () => {} });
  assert.equal(await ai.ask('@amy.veil', 'hello'), 'Sure.');
  assert.equal(await ai.ask('@amy.veil', 'and then?'), 'Sure.');
  assert.equal(calls[0].model, 'claude-opus-5-5');
  assert.equal(calls[0].fallbacks, 'default');
  assert.deepEqual(calls[1].messages.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.deepEqual(calls[1].messages[1].content, answer.content, 'the assistant turn is replayed as returned (thinking included)');
  assert.equal((await ai.ask('@ben.veil', 'hi'), calls[2].messages.length), 1, 'chats are per person');
  answer = { stop_reason: 'refusal', content: [] };
  assert.match(await ai.ask('@amy.veil', 'x'), /can't help/);
  await assert.rejects(ai.ask('@amy.veil', 'over the cap'), (e) => /today's 3 AI tasks/.test(e.userMessage));
  t += 24 * 3600_000;
  answer = { stop_reason: 'end_turn', content: [{ type: 'text', text: 'New day.' }] };
  assert.equal(await ai.ask('@amy.veil', 'again'), 'New day.');
  assert.equal(calls.at(-1).messages.length, 1, 'an idle chat starts over');
});

test('AI tasks: settings from the environment, API errors, empty replies, a long chat starting over', async () => {
  assert.equal(aiFromEnv({}), null, 'off without a key');
  assert.equal(aiFromEnv({ ANTHROPIC_API_KEY: 'k', FABRIC_SCALVS_AI: '0' }), null, 'turned off');
  assert.deepEqual(aiFromEnv({ ANTHROPIC_API_KEY: 'k' }), { apiKey: 'k', model: DEFAULT_MODEL, dailyPerUser: 50 });
  assert.deepEqual(aiFromEnv({ ANTHROPIC_API_KEY: 'a', FABRIC_SCALVS_AI_KEY: 'b', FABRIC_SCALVS_MODEL: 'claude-sonnet-5-5', FABRIC_SCALVS_AI_DAILY: '0' }),
    { apiKey: 'b', model: 'claude-sonnet-5-5', dailyPerUser: 50 }, 'own key first; a zero cap falls back to the default');
  assert.equal(aiFromEnv({ ANTHROPIC_API_KEY: 'k', FABRIC_SCALVS_AI_DAILY: '7' }).dailyPerUser, 7);

  const logs = [];
  let fail = null;
  let answer = { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }] };
  const calls = [];
  const client = { beta: { messages: { create: async (req) => { calls.push(req); if (fail) throw fail; return answer; } } } };
  const ai = createAi({ client, dailyPerUser: 100, log: (m) => logs.push(m) });
  assert.match(await ai.ask('@amy.veil', 'hm'), /nothing useful/, 'no text in the reply');

  fail = new Anthropic.RateLimitError(429, { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }, 'slow down', new Headers());
  await assert.rejects(ai.ask('@amy.veil', 'x'), (e) => /busy/.test(e.userMessage));
  fail = new Anthropic.AuthenticationError(401, { type: 'error', error: { type: 'authentication_error', message: 'bad key' } }, 'bad key', new Headers());
  await assert.rejects(ai.ask('@amy.veil', 'x'), (e) => e === fail && !e.userMessage);
  fail = new Anthropic.InternalServerError(500, { type: 'error', error: { type: 'api_error', message: 'oops' } }, 'oops', new Headers());
  await assert.rejects(ai.ask('@amy.veil', 'x'));
  fail = new Error('ECONNRESET');
  await assert.rejects(ai.ask('@amy.veil', 'x'));
  assert.deepEqual(logs, ['[scalvs] AI key rejected; check FABRIC_SCALVS_AI_KEY', '[scalvs] AI error 500', '[scalvs] AI unreachable: ECONNRESET']);
  assert.ok(!logs.some((l) => l.includes('slow down') || l.includes('x')), 'no message text in the log');

  // eight turns are kept; the request after them starts a fresh chat
  fail = null;
  answer = { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] };
  ai.forget('@amy.veil');
  for (let i = 0; i < 8; i++) await ai.ask('@amy.veil', `turn ${i}`);
  assert.equal(calls.at(-1).messages.length, 15, 'seven earlier turns resent');
  await ai.ask('@amy.veil', 'turn 8');
  assert.equal(calls.at(-1).messages.length, 17, 'all eight kept turns resent');
  await ai.ask('@amy.veil', 'turn 9');
  assert.equal(calls.at(-1).messages.length, 1, 'then it starts over');
});

// ---------- end to end over a relay ----------
function client(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const inbox = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    const i = waiters.findIndex((w) => w.pred(m));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(m); else inbox.push(m);
  });
  const next = (pred, ms = 5000) => {
    const i = inbox.findIndex(pred);
    if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const w = { pred, resolve };
      waiters.push(w);
      setTimeout(() => { const j = waiters.indexOf(w); if (j >= 0) { waiters.splice(j, 1); reject(new Error('timeout waiting for message')); } }, ms);
    });
  };
  let ref = 0;
  const send = (o) => ws.send(JSON.stringify(o));
  const ask = async (o, type) => {
    const r = String(++ref);
    send({ ...o, ref: r });
    const m = await next((x) => x.ref === r && (x.type === type || x.type === 'error'));
    if (m.type === 'error') throw new Error(m.error);
    return m;
  };
  return { ws, next, send, ask, close: () => ws.close() };
}

async function newAccount(handle) {
  const acct = await generateSigningKey();
  const dev = { id: newDeviceId(), keys: await generateUserIdentity() };
  const list = await signDeviceList(acct.privateJwk, {
    handle, version: 1, account: acct.publicJwk,
    devices: [{ id: dev.id, name: 'Laptop', dh: dev.keys.dh.publicJwk, sig: dev.keys.sig.publicJwk, addedAt: 1 }],
  });
  return { handle, dev, list };
}

async function signIn(port, a) {
  const c = client(port);
  const hello = await c.next((m) => m.type === 'hello');
  c.send({ type: 'register', handle: a.handle, deviceId: a.dev.id, list: a.list, proof: await ownershipProof(a.dev.keys.dh.privateJwk, hello.relayKey, hello.nonce) });
  const reg = await c.next((m) => m.type === 'registered' || m.type === 'error');
  if (reg.type === 'error') return { c, error: reg.error };
  const sm = new SessionManager({ handle: a.handle, deviceId: a.dev.id, identity: a.dev.keys, store: a.store ??= emptyStore(), fetchBundle: async (addr) => (await c.ask({ type: 'bundle', addr }, 'bundle')).bundle });
  const count = await c.next((m) => m.type === 'prekey_count');
  const up = await sm.maintainPreKeys(count.count, { forceSpk: !count.hasSpk });
  if (up) { c.send({ type: 'upload_prekeys', ...up }); await c.next((m) => m.type === 'prekey_count'); }
  return { c, sm };
}

/** What the browser does: text to every device of +scalvs, then read deliveries until a text comes back. */
async function textScalvs(port, me, text, { sealedWith = null } = {}) {
  const { c, sm } = me.session;
  const { list } = await c.ask({ type: 'lookup', handle: SCALVS_HANDLE }, 'directory');
  for (const d of list.payload.devices) {
    const env = await sm.encrypt(deviceAddr(SCALVS_HANDLE, d.id), { kind: 'text', text });
    if (sealedWith) {
      const sealed = await seal({ envelope: env, recipientDh: d.dh, senderDh: me.dev.keys.dh.privateJwk });
      await c.ask({ type: 'sealed_send', to: SCALVS_HANDLE, toDevice: d.id, key: sealedWith, id: env.id + 's', sealed }, 'sealed_ack');
    } else {
      c.send({ type: 'send', envelope: env });
      await c.next((m) => m.type === 'ack' && m.id === env.id);
    }
  }
  const kinds = [];
  for (;;) {
    const { envelope } = await c.next((m) => m.type === 'deliver');
    assert.equal(envelope.from, SCALVS_HANDLE);
    const dev = findDevice(list.payload, envelope.fromDevice);
    const payload = await sm.decrypt(envelope, { dh: dev.dh, sig: dev.sig });
    c.send({ type: 'got', id: envelope.id });
    kinds.push(payload.kind);
    if (payload.kind === 'text') return { ...payload, kinds };
  }
}

test('Scalvs end to end: text +scalvs, it runs the task and replies, end-to-end encrypted', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvs-'));
  const stateFile = path.join(dir, 'scalvs.json');
  const asked = [];
  const ai = { ask: async (handle, text) => { asked.push([handle, text]); return `AI did: ${text}`; } };
  let relay = await createRelay({ port: 0, dataFile: path.join(dir, 'fabric.db'), log: () => {}, scalvs: { stateFile, ai } });
  t.after(async () => { await relay.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await relay.scalvsReady;
  const port = relay.port;

  const status = await (await fetch(`${relay.url}/api/scalvs`)).json();
  assert.deepEqual(status, { enabled: true, handle: SCALVS_HANDLE, ai: true });

  const amy = await newAccount('@amy.veil');
  amy.session = await signIn(port, amy);

  await t.test('a built-in task: reply in the same thread, with a read receipt and typing first', async () => {
    const r = await textScalvs(port, amy, 'calc 2*(3+4)');
    assert.equal(r.text, '2*(3+4) = 14');
    assert.deepEqual(r.kinds, ['receipt', 'typing', 'text']);
    assert.match(r.dk, /^[A-Za-z0-9_-]{22}$/, 'Scalvs hands out its delivery key, so the app can send to it sealed');
    amy.scalvsKey = r.dk;
  });

  await t.test('an AI task goes to the AI hook with who asked; the relay never sees the text', async () => {
    const r = await textScalvs(port, amy, 'summarise: the meeting moved to Friday');
    assert.equal(r.text, 'AI did: summarise: the meeting moved to Friday');
    assert.deepEqual(asked, [['@amy.veil', 'summarise: the meeting moved to Friday']]);
    const db = fs.readFileSync(path.join(dir, 'fabric.db'));
    assert.ok(!db.includes('meeting moved'), 'only ciphertext on the relay');
    assert.ok(!fs.readFileSync(stateFile, 'utf8').includes('meeting moved'), 'and no task text in Scalvs\'s own state');
  });

  await t.test('sealed sender: the relay does not learn who wrote to Scalvs; Scalvs still knows and replies', async () => {
    const r = await textScalvs(port, amy, 'ping', { sealedWith: amy.scalvsKey });
    assert.equal(r.text, 'pong');
  });

  await t.test('nobody else can register +scalvs.veil', async () => {
    const squatter = await newAccount(SCALVS_HANDLE);
    const { c, error } = await signIn(port, squatter);
    assert.equal(error, 'handle taken', 'Scalvs already holds it'); // and before it signs in: 'handle reserved' (below)
    c.close();
  });

  await t.test('Scalvs keeps its keys and sessions across a relay restart', async () => {
    const before = relay.scalvs.accountKey;
    amy.session.c.close();
    await relay.close();
    relay = await createRelay({ port: 0, dataFile: path.join(dir, 'fabric.db'), log: () => {}, scalvs: { stateFile, ai } });
    await relay.scalvsReady;
    assert.deepEqual(relay.scalvs.accountKey, before);
    amy.session = await signIn(relay.port, amy); // amy's ratchet store carries over too
    const r = await textScalvs(relay.port, amy, 'remind me in 1h to stretch');
    assert.equal(r.text, "OK, in 1h I'll remind you: stretch");
    const r2 = await textScalvs(relay.port, amy, 'reminders');
    assert.match(r2.text, /stretch/);
  });

  await t.test('Scalvs with lost keys gets +scalvs.veil back on restart', async () => {
    const before = relay.scalvs.accountKey;
    amy.session.c.close();
    await relay.close();
    fs.rmSync(stateFile); // the keys are gone: Scalvs makes new ones
    relay = await createRelay({ port: 0, dataFile: path.join(dir, 'fabric.db'), log: () => {}, scalvs: { stateFile, ai } });
    const signedIn = await Promise.race([relay.scalvsReady.then(() => true), new Promise((r) => setTimeout(() => r(false), 10_000))]);
    assert.ok(signedIn, 'the new Scalvs signs in instead of hitting "handle taken"');
    assert.notDeepEqual(relay.scalvs.accountKey, before);
    const squatter = await newAccount(SCALVS_HANDLE);
    const { c, error } = await signIn(relay.port, squatter);
    assert.equal(error, 'handle taken', 'and the address is still not up for grabs');
    c.close();
  });
});

test('Scalvs: one slow AI answer does not hold up other people', { timeout: 30_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvs-'));
  let release;
  const gate = new Promise((r) => { release = r; });
  const ai = { ask: async (_handle, text) => { await gate; return `AI did: ${text}`; } };
  const relay = await createRelay({ port: 0, dataFile: path.join(dir, 'fabric.db'), log: () => {}, scalvs: { stateFile: path.join(dir, 'scalvs.json'), ai } });
  t.after(async () => { release(); await relay.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await relay.scalvsReady;
  const amy = await newAccount('@amyslow.veil');
  amy.session = await signIn(relay.port, amy);
  const ben = await newAccount('@benfast.veil');
  ben.session = await signIn(relay.port, ben);
  t.after(() => { amy.session.c.close(); ben.session.c.close(); });
  const slow = textScalvs(relay.port, amy, 'write me a long poem');
  await new Promise((r) => setTimeout(r, 300)); // amy's task is now waiting on the AI
  const fast = await textScalvs(relay.port, ben, 'calc 6*7');
  assert.equal(fast.text, '6*7 = 42', 'ben is answered while amy waits');
  release();
  assert.equal((await slow).text, 'AI did: write me a long poem');
});

test('Scalvs off: the handle stays reserved and the API says so', async (t) => {
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {} });
  t.after(() => relay.close());
  assert.deepEqual(await (await fetch(`${relay.url}/api/scalvs`)).json(), { enabled: false, handle: null, ai: false });
  const { c, error } = await signIn(relay.port, await newAccount(SCALVS_HANDLE));
  assert.equal(error, 'handle reserved');
  c.close();
});

// ---------- AI tasks on an open model on the relay host ----------
import http from 'node:http';
import { createLocalAi, ensureModelFiles } from '../server/scalvs-local.js';

test('open-model AI tasks: no key, short history per chat, daily cap, help says they stay encrypted', async () => {
  const seen = [];
  let t = 0;
  const ai = createLocalAi({ dir: null, source: null, dailyPerUser: 3, now: () => t, log: () => {}, generate: async (messages) => { seen.push(messages); return `reply ${seen.length}`; } });
  assert.equal(await ai.ask('@amy.veil', 'one'), 'reply 1');
  assert.equal(await ai.ask('@amy.veil', 'two'), 'reply 2');
  assert.deepEqual(seen[1].map((m) => m.role), ['system', 'user', 'assistant', 'user']);
  assert.equal(seen[1][2].content, 'reply 1');
  assert.equal((await ai.ask('@ben.veil', 'hi'), seen[2].length), 2, 'chats are per person');
  await ai.ask('@amy.veil', 'three');
  await assert.rejects(ai.ask('@amy.veil', 'four'), (e) => /today's 3 AI tasks/.test(e.userMessage));
  const help = (await runTask('help', ctx({ ai: async () => '', aiNote: ai.note }))).reply;
  assert.match(help, /end-to-end encrypted/);
  assert.doesNotMatch(help, /Anthropic/);
});

test('open-model AI tasks: a task refused because the model is not ready does not count against the day', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvs-noload-'));
  const dir = path.join(tmp, 'not-a-dir');
  fs.writeFileSync(dir, ''); // the model folder can't be made: loading fails at once
  try {
    const ai = createLocalAi({ dir, source: 'http://127.0.0.1:9', dailyPerUser: 2, log: () => {} });
    for (let i = 0; i < 4; i++) await assert.rejects(ai.ask('@amy.veil', 'hi'), (e) => /still downloading/.test(e.userMessage), `try ${i + 1}`);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('open-model files: missing ones are fetched, a cut-off download resumes with a Range request', async (t) => {
  const body = Buffer.from('x'.repeat(10_000));
  const ranges = [];
  let cut = true;
  const server = http.createServer((req, res) => {
    if (!req.url.endsWith('/onnx/model_uint8.onnx')) { res.writeHead(200, { 'content-length': 2 }); return res.end('{}'); }
    ranges.push(req.headers.range || null);
    const m = /^bytes=(\d+)-$/.exec(req.headers.range || '');
    const from = m ? Number(m[1]) : 0;
    res.writeHead(m ? 206 : 200, { 'content-length': body.length - from });
    if (cut) { cut = false; res.write(body.subarray(0, 4000)); return setTimeout(() => res.destroy(), 20); } // connection drops part-way
    res.end(body.subarray(from));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvs-models-'));
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const source = `http://127.0.0.1:${server.address().port}`;
  assert.equal(await ensureModelFiles({ dir, source, model: 'org/m', tries: 3 }), 5);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'org/m/onnx/model_uint8.onnx')), body);
  assert.deepEqual(ranges, [null, 'bytes=4000-']);
  assert.equal(await ensureModelFiles({ dir, source, model: 'org/m' }), 0, 'nothing fetched twice');
});

test('open-model files are pinned: the pinned commit, and nothing kept or loaded that does not match', async (t) => {
  const { localPins, LOCAL_FILES } = await import('../server/scalvs-local.js');
  const { createHash } = await import('node:crypto');
  const REV = 'a'.repeat(40);
  const content = Object.fromEntries(LOCAL_FILES.map((f) => [f, Buffer.from(`contents of ${f}`)]));
  const urls = [];
  let evil = false;
  const server = http.createServer((req, res) => {
    urls.push(req.url);
    const file = req.url.split(`/resolve/${REV}/`)[1];
    const body = file && content[file] ? (evil ? Buffer.from('tampered!') : content[file]) : null;
    if (!body) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-length': body.length });
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalvs-pins-'));
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const source = `http://127.0.0.1:${server.address().port}`;
  const sha = (b) => createHash('sha256').update(b).digest('hex');
  const pins = new Map(LOCAL_FILES.map((f) => [f, { sha256: sha(content[f]), size: content[f].length, revision: REV }]));
  const model = 'org/m';
  const dest = (f) => path.join(dir, model, f);

  // the source serves something else: refused, nothing kept
  evil = true;
  await assert.rejects(ensureModelFiles({ dir, source, model, pins, tries: 1 }), /does not match its pinned SHA-256/);
  assert.equal(fs.existsSync(dest('config.json')), false);
  assert.equal(fs.existsSync(`${dest('config.json')}.part`), false);

  evil = false;
  assert.equal(await ensureModelFiles({ dir, source, model, pins }), LOCAL_FILES.length);
  assert.ok(urls.every((u) => u.includes(`/resolve/${REV}/`)), 'always the pinned commit');
  urls.length = 0;
  assert.equal(await ensureModelFiles({ dir, source, model, pins }), 0, 'matching files are not fetched again');
  assert.deepEqual(urls, []);

  // a file changed on disk is fetched again before the model is loaded
  fs.writeFileSync(dest('tokenizer.json'), 'changed');
  assert.equal(await ensureModelFiles({ dir, source, model, pins }), 1);
  assert.deepEqual(fs.readFileSync(dest('tokenizer.json')), content['tokenizer.json']);

  // a file pins don't cover is refused rather than fetched unchecked
  await assert.rejects(ensureModelFiles({ dir, source, model, pins, files: ['other.json'] }), /no pin/);

  // the real pins: every file at one commit, the shared ones the same as the browser's
  const real = JSON.parse(fs.readFileSync(new URL('../server/model-pins.json', import.meta.url), 'utf8'));
  const lp = localPins(real);
  const qwen = real.models['onnx-community/Qwen2.5-0.5B-Instruct'];
  assert.deepEqual([...lp.keys()], LOCAL_FILES);
  for (const [f, p] of lp) {
    assert.equal(p.revision, qwen.revision, f);
    if (qwen.files[f]) assert.equal(p.sha256, qwen.files[f].sha256, f);
  }
  assert.throws(() => localPins({ models: {} }), /no commit/);
});

test('AI chats idle past the limit and quota counters from earlier days are dropped', () => {
  let t = Date.UTC(2026, 11, 10, 12);
  const chats = new Map([['old', { at: t - 2 * 3600_000 }], ['fresh', { at: t - 60_000 }]]);
  const used = new Map([['old', { day: '2026-12-09', n: 3 }], ['fresh', { day: '2026-12-10', n: 1 }]]);
  const sweep = idleSweeper(chats, used, () => t, 3600_000);
  sweep();
  assert.deepEqual([...chats.keys()], ['fresh']);
  assert.deepEqual([...used.keys()], ['fresh']);
  chats.set('x', { at: 0 }); t += 1000; sweep();
  assert.ok(chats.has('x'), 'at most one sweep a minute');
  t += 60_000; sweep();
  assert.ok(!chats.has('x'));
});

test('AI chat sweep keeps running after the clock is set back, and drops chats stamped far ahead', () => {
  let t = Date.UTC(2026, 11, 10, 12);
  const chats = new Map([['ahead', { at: t + 2 * 3600_000 }], ['fresh', { at: t - 60_000 }]]);
  const sweep = idleSweeper(chats, new Map(), () => t, 3600_000);
  sweep();
  assert.deepEqual([...chats.keys()], ['fresh']);
  t -= 3 * 3600_000; // clock stepped back 3 h
  chats.set('old', { at: t - 2 * 3600_000 });
  sweep();
  assert.ok(!chats.has('old'), 'a clock set back does not hold off the sweep');
});
