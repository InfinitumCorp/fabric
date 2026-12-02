// On-device AI beyond Chrome: the open models (Transformers.js in a worker), the language
// detector for browsers without one, translation routes, and the relay passing model files
// through (only listed ones) and caching them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectLanguage } from '../shared/langdetect.js';
import { translationRoute, allowedModelFile, modelKind, ASSISTANT_MODEL, TRANSLATION_LANGS, assistantFits, targetToken, routeTokens, sentences } from '../shared/models.js';
import { translateFrom } from '../shared/ai.js';
import { createHash } from 'node:crypto';
import { modelsFromEnv, pinMap } from '../server/models.js';
import { MODEL_IDS, modelFiles } from '../shared/models.js';
import { createRelay } from '../server/relay.js';

const top = (t) => detectLanguage(t)[0];
/** The cache is written after the response ends; under load that can take a moment. */
async function appears(file, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) if (fs.existsSync(file)) return true;
  return fs.existsSync(file);
}

test('language detection without a built-in detector', () => {
  const cases = {
    'Hola, ¿cómo estás? Nos vemos mañana': 'es',
    'Bonjour, comment ça va ? On se voit demain': 'fr',
    'Hallo, wie geht es dir? Wir sehen uns morgen': 'de',
    'Ciao, come stai? Ci vediamo domani': 'it',
    'Hey, how are you? See you tomorrow': 'en',
    'Hoi, hoe gaat het? Tot morgen': 'nl',
    'Merhaba, nasılsın? Yarın görüşürüz': 'tr',
    'Cześć, jak się masz? Do zobaczenia jutro': 'pl',
    'Xin chào, bạn có khỏe không? Hẹn gặp lại ngày mai': 'vi',
    'Bună, ce mai faci? Ne vedem mâine': 'ro',
    'Mulțumesc pentru ajutor, pe mâine': 'ro',
    'Hola, com estàs? Ens veiem demà': 'ca',
    'Bon dia, gràcies per tot. Fins aviat': 'ca',
    'Привет, как дела? Увидимся завтра': 'ru',
    'Привіт, як справи? Побачимося завтра, їжак': 'uk',
    '你好，我们明天见': 'zh',
    'こんにちは、また明日ね': 'ja',
    '안녕하세요, 내일 봐요': 'ko',
    'مرحبا، كيف حالك؟': 'ar',
    'नमस्ते, आप कैसे हैं?': 'hi',
    'שלום, מה שלומך? נתראה מחר': 'he',
    'สวัสดีครับ พรุ่งนี้เจอกัน': 'th',
  };
  for (const [text, lang] of Object.entries(cases)) {
    const r = top(text);
    assert.equal(r.detectedLanguage, lang, text);
    // sure enough that the translation code acts on it
    assert.ok(translateFrom(detectLanguage(text), lang === 'en' ? 'de' : 'en', {}, text), `confident: ${text}`);
  }
  assert.equal(top('').detectedLanguage, 'und');
  assert.equal(top('12345 !!!').detectedLanguage, 'und');
  assert.equal(top('xyzzy plugh').detectedLanguage, 'und', 'no known words: unsure');
  assert.equal(translateFrom(detectLanguage('ok'), 'de', {}, 'ok'), null, 'too short to act on');
});

test('translation routes: direct, through English, or none', () => {
  assert.deepEqual(translationRoute('es', 'en'), ['Xenova/opus-mt-es-en']);
  assert.deepEqual(translationRoute('en', 'ja'), ['Xenova/opus-mt-en-jap']);
  assert.deepEqual(translationRoute('fr', 'de'), ['Xenova/opus-mt-fr-en', 'Xenova/opus-mt-en-de']);
  assert.deepEqual(translationRoute('de', 'de'), []);
  assert.equal(translationRoute('en', 'ko'), null, 'no English→Korean model');
  assert.equal(translationRoute('xx', 'en'), null);
  assert.ok(TRANSLATION_LANGS.includes('ja') && !TRANSLATION_LANGS.includes('jap'));

  assert.equal(modelKind('Xenova/opus-mt-es-en'), 'translation');
  assert.equal(modelKind(ASSISTANT_MODEL), 'assistant');
  assert.equal(modelKind('someone/else'), null);
  assert.ok(allowedModelFile('Xenova/opus-mt-es-en', 'onnx/decoder_model_merged_quantized.onnx'));
  assert.ok(allowedModelFile('Xenova/opus-mt-es-en', 'tokenizer.json'));
  assert.ok(!allowedModelFile('Xenova/opus-mt-es-en', 'onnx/decoder_model.onnx'), 'not the full-size weights');
  assert.ok(allowedModelFile(ASSISTANT_MODEL, 'onnx/model_q4f16.onnx'));
  assert.ok(!allowedModelFile(ASSISTANT_MODEL, 'onnx/model.onnx'));
  assert.ok(!allowedModelFile('evil/model', 'config.json'));
});

test('relay: model files passed through and cached, only listed ones; WebAssembly allowed, nothing else', async (t) => {
  assert.equal(modelsFromEnv({ FABRIC_MODELS: '0' }), null);
  assert.throws(() => modelsFromEnv({ FABRIC_MODEL_SOURCE: 'ftp://x' }), /http/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-models-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fetched = [];
  const body = Buffer.alloc(300_000, 7);
  const fetchImpl = async (url, opts) => {
    fetched.push([url, opts.method]);
    if (url.endsWith('/missing.json')) return new Response('no', { status: 404 });
    if (opts.headers?.range) return new Response(body.subarray(0, 1), { status: 206, headers: { 'content-range': `bytes 0-0/${body.length}` } });
    if (url.endsWith('config.json')) return new Response('{"model_type":"marian"}', { headers: { 'content-length': '23' } });
    return new Response(body, { headers: { 'content-length': String(body.length) } });
  };
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {}, models: { source: 'https://models.example.test', dir }, modelFetch: fetchImpl });
  t.after(() => relay.close());
  const base = `http://127.0.0.1:${relay.port}`;

  const page = await fetch(base + '/');
  const csp = page.headers.get('content-security-policy');
  assert.match(csp, /script-src 'self' 'wasm-unsafe-eval';/);
  assert.match(csp, /connect-src 'self' https:\/\/api2\.amplitude\.com https:\/\/api\.amplitude\.com;/, 'models come from this origin only; Amplitude is the only other host');
  assert.equal(page.headers.get('cross-origin-embedder-policy'), 'credentialless');
  assert.deepEqual(await (await fetch(base + '/api/models')).json(), { available: true });

  // the runtime comes from node_modules, through this origin
  const lib = await fetch(base + '/vendor/transformers.js');
  assert.equal(lib.status, 200);
  assert.match(lib.headers.get('content-type'), /javascript/);
  await lib.arrayBuffer();
  const wasm = await fetch(base + '/vendor/ort/ort-wasm-simd-threaded.asyncify.wasm');
  assert.equal(wasm.status, 200);
  assert.equal(wasm.headers.get('content-type'), 'application/wasm');
  await wasm.arrayBuffer();
  assert.equal((await fetch(base + '/vendor/ort/../../package.json')).status, 404);

  const url = (m, f) => `${base}/models/${m}/resolve/main/${f}`;
  const onnx = url('Xenova/opus-mt-es-en', 'onnx/encoder_model_quantized.onnx');
  const first = await fetch(onnx);
  assert.equal(first.status, 200);
  assert.equal(Buffer.from(await first.arrayBuffer()).length, body.length);
  assert.deepEqual(fetched[0], ['https://models.example.test/Xenova/opus-mt-es-en/resolve/main/onnx/encoder_model_quantized.onnx', 'GET']);
  assert.ok(await appears(path.join(dir, 'Xenova/opus-mt-es-en/onnx/encoder_model_quantized.onnx')), 'cached on disk');
  const again = await fetch(onnx);
  assert.equal(Buffer.from(await again.arrayBuffer()).length, body.length);
  assert.equal(fetched.length, 1, 'second device served from the cache');
  assert.match(again.headers.get('cache-control'), /immutable/);

  // the size probe Transformers.js sends first: answered from the cache, or passed through (not cached)
  const probe = await fetch(onnx, { headers: { range: 'bytes=0-0' } });
  assert.equal(probe.status, 206);
  assert.equal(probe.headers.get('content-range'), `bytes 0-0/${body.length}`);
  assert.equal((await probe.arrayBuffer()).byteLength, 1);
  const mid = await fetch(onnx, { headers: { range: 'bytes=10-19' } });
  assert.equal(mid.status, 206);
  assert.equal((await mid.arrayBuffer()).byteLength, 10);
  assert.equal((await fetch(onnx, { headers: { range: `bytes=${body.length}-` } })).status, 416);
  const decoder = url('Xenova/opus-mt-es-en', 'onnx/decoder_model_merged_quantized.onnx');
  const remote = await fetch(decoder, { headers: { range: 'bytes=0-0' } });
  assert.equal(remote.status, 206);
  assert.equal(remote.headers.get('content-range'), `bytes 0-0/${body.length}`);
  assert.equal((await remote.arrayBuffer()).byteLength, 1);
  assert.ok(!fs.existsSync(path.join(dir, 'Xenova/opus-mt-es-en/onnx/decoder_model_merged_quantized.onnx')), 'a probe caches nothing');
  assert.equal(fetched.length, 2, 'one upstream request for the probe');
  fetched.pop();
  assert.equal((await (await fetch(url('Xenova/opus-mt-es-en', 'config.json'))).json()).model_type, 'marian');
  assert.equal((await fetch(url('Xenova/opus-mt-es-en', 'onnx/decoder_model.onnx'))).status, 404, 'unlisted file');
  assert.equal((await fetch(url('someone/else', 'config.json'))).status, 404, 'unlisted model');
  assert.equal((await fetch(`${base}/models/Xenova/opus-mt-es-en/resolve/main/..%2F..%2Fsecret`)).status, 404);
  assert.equal((await fetch(`${base}/models/Xenova/opus-mt-es-en/resolve/v1/config.json`)).status, 404, 'main only');
  assert.equal(fetched.length, 2, 'refused requests never reach the source');

  const off = await createRelay({ port: 0, dataFile: null, log: () => {}, models: null });
  t.after(() => off.close());
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${off.port}/api/models`)).json(), { available: false });
  assert.equal((await fetch(`http://127.0.0.1:${off.port}/models/Xenova/opus-mt-es-en/resolve/main/config.json`)).status, 404);
});

test('relay: model files pinned by SHA-256; anything else is cut off and never cached', async (t) => {
  // the shipped pin list covers every listed model and parses
  const shipped = modelsFromEnv({}, '.').pins;
  for (const id of MODEL_IDS) assert.ok(modelFiles(id).some((f) => shipped.has(`${id}/${f}`)), `${id} is pinned`);
  assert.equal(modelsFromEnv({ FABRIC_MODEL_PINS: '0' }).pins, null);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-pins-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const good = Buffer.alloc(200_000, 3);
  const sha = (b) => createHash('sha256').update(b).digest('hex');
  const id = 'Xenova/opus-mt-es-en';
  const rev = 'ab'.repeat(20);
  const pins = pinMap({ models: { [id]: { revision: rev, files: {
    'onnx/encoder_model_quantized.onnx': { sha256: sha(good), size: good.length },
    'onnx/decoder_model_merged_quantized.onnx': { sha256: sha(good), size: good.length },
    'config.json': { sha256: sha(good), size: good.length },
  } } } });
  let serve = good;
  const fetched = [];
  const fetchImpl = async (url) => {
    fetched.push(url);
    if (url.endsWith('config.json')) return new Response(Buffer.alloc(10), { headers: { 'content-length': '10' } });
    return new Response(serve, { headers: { 'content-length': String(serve.length) } });
  };
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {}, models: { source: 'https://models.example.test', dir, pins }, modelFetch: fetchImpl });
  t.after(() => relay.close());
  const url = (f) => `http://127.0.0.1:${relay.port}/models/${id}/resolve/main/${f}`;
  const cached = (f) => path.join(dir, id, f);
  const settle = () => new Promise((r) => setTimeout(r, 50));

  // the pinned bytes: served, cached, then served from the cache
  const enc = 'onnx/encoder_model_quantized.onnx';
  assert.deepEqual(Buffer.from(await (await fetch(url(enc))).arrayBuffer()), good);
  assert.ok(await appears(cached(enc)), 'cached');
  assert.equal(Buffer.from(await (await fetch(url(enc))).arrayBuffer()).length, good.length);
  assert.equal(fetched.length, 1);
  assert.equal(fetched[0], `https://models.example.test/${id}/resolve/${rev}/${enc}`, 'from the pinned commit');

  // same size, different bytes: the device never gets the whole file, and nothing is cached
  serve = Buffer.alloc(good.length, 9);
  const dec = 'onnx/decoder_model_merged_quantized.onnx';
  // (the connection drops before the last byte: at the headers or partway through the body)
  await assert.rejects(fetch(url(dec)).then((r) => r.arrayBuffer()), 'cut off before the last byte');
  await settle();
  assert.ok(!fs.existsSync(cached(dec)), 'not cached');

  // a different size is refused before anything is sent
  assert.equal((await fetch(url('config.json'))).status, 502);
  // a listed file with no pin (not at the source) is answered without asking the source
  const before = fetched.length;
  assert.equal((await fetch(url('tokenizer.json'))).status, 404);
  assert.equal(fetched.length, before);

  // a cached file changed on disk is removed and fetched again (checked once per process)
  serve = good;
  fs.writeFileSync(cached(enc), Buffer.alloc(good.length, 1));
  const fresh = await createRelay({ port: 0, dataFile: null, log: () => {}, models: { source: 'https://models.example.test', dir, pins }, modelFetch: fetchImpl });
  t.after(() => fresh.close());
  const again = await fetch(`http://127.0.0.1:${fresh.port}/models/${id}/resolve/main/${enc}`);
  assert.deepEqual(Buffer.from(await again.arrayBuffer()), good);
  await settle();
  assert.deepEqual(fs.readFileSync(cached(enc)), good, 'the good bytes replaced it');
});

test('the open assistant is only offered where it fits in memory', () => {
  for (const gb of [0.25, 0.5, 1, 2]) assert.equal(assistantFits(gb), false, `${gb} GB`);
  for (const gb of [4, 8]) assert.equal(assistantFits(gb), true, `${gb} GB`);
  // unknown (Firefox, Safari, hidden): try, as before
  for (const v of [undefined, null, 0, NaN, '2']) assert.equal(assistantFits(v), true, String(v));
});

test('Portuguese both ways through the Romance models, with the target token only where needed', async () => {
  assert.deepEqual(translationRoute('pt', 'en'), ['Xenova/opus-mt-ROMANCE-en']);
  assert.deepEqual(translationRoute('en', 'pt'), ['Xenova/opus-mt-en-ROMANCE']);
  assert.deepEqual(translationRoute('ru', 'pt'), ['Xenova/opus-mt-ru-en', 'Xenova/opus-mt-en-ROMANCE']);
  assert.ok(TRANSLATION_LANGS.includes('pt'));
  assert.equal(targetToken('Xenova/opus-mt-en-ROMANCE', 'pt'), '>>pt<<');
  assert.equal(targetToken('Xenova/opus-mt-ROMANCE-en', 'en'), null);
  assert.equal(targetToken('Xenova/opus-mt-en-de', 'de'), null);
  assert.deepEqual(routeTokens('ru', 'pt'), [null, '>>pt<<']);
  assert.deepEqual(routeTokens('pt', 'de'), [null, null]);
  assert.deepEqual(routeTokens('en', 'ro'), ['>>ro<<']);
  assert.deepEqual(routeTokens('ca', 'de'), [null, null]);
  assert.deepEqual(translationRoute('ro', 'en'), ['Xenova/opus-mt-ROMANCE-en']);
  assert.ok(TRANSLATION_LANGS.includes('ro') && TRANSLATION_LANGS.includes('ca') && !TRANSLATION_LANGS.includes('gl'));
  // pinned like every other model, and only the files a translation needs
  const pins = JSON.parse(fs.readFileSync(new URL('../server/model-pins.json', import.meta.url), 'utf8')).models;
  // English into Turkish and Polish through the English-to-many model, which needs a token each
  assert.deepEqual(translationRoute('en', 'tr'), ['Xenova/opus-mt-en-mul']);
  assert.deepEqual(routeTokens('en', 'tr'), ['>>tur<<']);
  assert.deepEqual(routeTokens('de', 'pl'), [null, '>>pol<<']);
  assert.deepEqual(translationRoute('tr', 'en'), ['Xenova/opus-mt-tr-en'], 'the other way keeps its own model');
  // into English only through the many-to-English model, then on through English
  assert.deepEqual(translationRoute('cs', 'en'), ['Xenova/opus-mt-mul-en']);
  assert.deepEqual(translationRoute('he', 'de'), ['Xenova/opus-mt-mul-en', 'Xenova/opus-mt-en-de']);
  assert.deepEqual(routeTokens('th', 'pt'), [null, '>>pt<<']);
  assert.equal(translationRoute('en', 'cs'), null, 'no model into Czech');
  assert.equal(translationRoute('sk', 'en'), null, 'left out: wrong meanings');
  for (const id of ['Xenova/opus-mt-ROMANCE-en', 'Xenova/opus-mt-en-ROMANCE', 'Xenova/opus-mt-en-mul', 'Xenova/opus-mt-mul-en']) {
    assert.match(pins[id].revision, /^[0-9a-f]{40}$/);
    assert.ok(pins[id].files['onnx/encoder_model_quantized.onnx'] && pins[id].files['onnx/decoder_model_merged_quantized.onnx'], id);
    assert.equal(modelKind(id), 'translation');
  }
});

test('the translator gets one sentence at a time', () => {
  assert.deepEqual(sentences('Good morning. See you tomorrow?'), ['Good morning.', 'See you tomorrow?']);
  assert.deepEqual(sentences('He said "stop!" Then left.\nNew line'), ['He said "stop!"', 'Then left.', 'New line']);
  assert.deepEqual(sentences('你好。明天见！'), ['你好。', '明天见！']);
  assert.deepEqual(sentences('Wait... what?!'), ['Wait...', 'what?!']);
  assert.deepEqual(sentences('no punctuation at all'), ['no punctuation at all']);
  assert.deepEqual(sentences(''), ['']);
  assert.equal(sentences('a. '.repeat(100)).length, 40, 'at most 40');
});

test('translation targets: only languages there is a model into', async () => {
  const { translationTargets, translationRoute, TRANSLATION_LANGS } = await import('../shared/models.js');
  const fromEn = translationTargets('en');
  for (const l of ['ko', 'cs', 'th', 'he', 'fi', 'bg']) {
    assert.ok(TRANSLATION_LANGS.includes(l), `${l} can be read`);
    assert.ok(!fromEn.includes(l), `${l} has no model into it`);
  }
  for (const l of ['ru', 'es', 'pt', 'tr', 'pl', 'ja', 'zh']) assert.ok(fromEn.includes(l), l);
  assert.ok(!fromEn.includes('en'));
  // from a language with a model into English only, through English
  assert.ok(translationTargets('cs').includes('ru'));
  assert.ok(!translationTargets('cs').includes('ko'));
  for (const from of TRANSLATION_LANGS) for (const to of translationTargets(from)) assert.ok(translationRoute(from, to)?.length, `${from}>${to}`);
});
