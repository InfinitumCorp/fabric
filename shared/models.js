// The open models FabriC++ runs on the device where the browser has no built-in one (Firefox,
// Safari, mobile, Chrome without Gemini Nano). They run with Transformers.js (ONNX Runtime on
// WebGPU or WebAssembly) inside a worker. The relay serves the code and passes the model files
// through from the model source, caching them, and only for the models and files listed here.
// Pure data and functions, used by the relay, the page and the tests.

/** Opus-MT translation models that exist as ONNX ("from-to"; Japanese is "jap" on the English side). */
const OPUS_PAIRS = [
  'es-en', 'fr-en', 'de-en', 'it-en', 'ru-en', 'zh-en', 'ja-en', 'nl-en', 'ar-en', 'ko-en', 'hi-en',
  'tr-en', 'uk-en', 'pl-en', 'sv-en', 'vi-en', 'id-en',
  'en-es', 'en-fr', 'en-de', 'en-it', 'en-ru', 'en-zh', 'en-jap', 'en-nl', 'en-ar', 'en-hi', 'en-uk',
  'en-sv', 'en-vi', 'en-id',
];
const code = (c) => (c === 'jap' ? 'ja' : c);
const PAIRS = new Map(OPUS_PAIRS.map((p) => { const [a, b] = p.split('-'); return [`${code(a)}>${code(b)}`, `Xenova/opus-mt-${p}`]; }));
// Portuguese, Romanian and Catalan have no single-pair ONNX model; the multilingual Romance ones
// cover them (same size). Galician is left out: into it, the model mixes in Portuguese and Spanish.
for (const l of ['pt', 'ro', 'ca']) {
  PAIRS.set(`${l}>en`, 'Xenova/opus-mt-ROMANCE-en');
  PAIRS.set(`en>${l}`, 'Xenova/opus-mt-en-ROMANCE');
}
// Into English only, through the many-to-English model (same size, no target token), for languages
// it reads correctly: checked sentence by sentence. Slovak, Danish, Norwegian, Latvian, Greek,
// Hungarian, Persian and Swahili are left out: it changed what those sentences meant.
for (const l of ['cs', 'fi', 'hr', 'sr', 'sl', 'bg', 'lt', 'et', 'he', 'th']) PAIRS.set(`${l}>en`, 'Xenova/opus-mt-mul-en');
// English into Turkish and Polish: no single-pair ONNX model, so the English-to-many one (same size)
PAIRS.set('en>tr', 'Xenova/opus-mt-en-mul');
PAIRS.set('en>pl', 'Xenova/opus-mt-en-mul');

/**
 * Models with several target languages need the target as a token at the start of the input. The
 * worker puts the token's id in front itself: Transformers.js would otherwise split ">>pt<<" into
 * ordinary pieces, and the model would answer in whichever Romance language it liked.
 */
const TARGET_TOKEN = {
  'Xenova/opus-mt-en-ROMANCE': { pt: '>>pt<<', ro: '>>ro<<', ca: '>>ca<<' },
  'Xenova/opus-mt-en-mul': { tr: '>>tur<<', pl: '>>pol<<' },
};
/** The token a model needs to translate into `to`, or null when it has one target only. */
export const targetToken = (model, to) => TARGET_TOKEN[model]?.[to] || null;

/** The target token of each step of translationRoute(from, to): steps before the last go into English. */
export function routeTokens(from, to) {
  const route = translationRoute(from, to) || [];
  return route.map((model, i) => targetToken(model, i === route.length - 1 ? to : 'en'));
}

/** The small instruct model for summaries and suggested replies (multilingual, ~0.5 GB). */
export const ASSISTANT_MODEL = 'onnx-community/Qwen2.5-0.5B-Instruct';
/** WebGPU with 16-bit floats gets the 4-bit model; everything else the 8-bit one on WebAssembly. */
export const ASSISTANT_DTYPE = { webgpu: 'q4f16', wasm: 'q8' };
export const ASSISTANT_SIZE_MB = { webgpu: 483, wasm: 512 };
export const TRANSLATION_SIZE_MB = 113; // per language direction (8-bit encoder + decoder)

/**
 * Below this much RAM (as navigator.deviceMemory reports it) the open assistant is not offered:
 * ~0.5 GB of weights take about twice that while running, and a tab that runs out of memory is
 * killed, which in the Android app takes the whole page with it. Translation models are small
 * enough to stay.
 */
export const ASSISTANT_MIN_MEMORY_GB = 4;

/**
 * Whether the open assistant fits this device. `deviceMemory` is navigator.deviceMemory: GB rounded
 * to a power of two (Chromium only). Unknown (other browsers, desktop apps that hide it) means try.
 */
export function assistantFits(deviceMemory) {
  return !(typeof deviceMemory === 'number' && deviceMemory > 0 && deviceMemory < ASSISTANT_MIN_MEMORY_GB);
}

/** Languages a translation can start from or end in (through English when there's no direct model). */
export const TRANSLATION_LANGS = [...new Set([...PAIRS.keys()].flatMap((k) => k.split('>')))].sort();

/**
 * Languages text in `from` can be translated into. Not every language in TRANSLATION_LANGS works
 * as a target: Korean, Czech, Thai and others only have models into English.
 */
export function translationTargets(from) {
  return TRANSLATION_LANGS.filter((l) => l !== from && translationRoute(from, l)?.length > 0);
}

/**
 * The models to run, in order, to translate `from` → `to`: [] when nothing to do, one model for a
 * direct pair, two through English, or null when there's no way.
 */
export function translationRoute(from, to) {
  if (!from || !to) return null;
  if (from === to) return [];
  const direct = PAIRS.get(`${from}>${to}`);
  if (direct) return [direct];
  const a = PAIRS.get(`${from}>en`);
  const b = PAIRS.get(`en>${to}`);
  return a && b ? [a, b] : null;
}

const COMMON_FILES = new Set([
  'config.json', 'generation_config.json', 'tokenizer.json', 'tokenizer_config.json',
  'special_tokens_map.json', 'chat_template.jinja', 'chat_template.json',
]);
const FILES_BY_KIND = {
  translation: new Set(['onnx/encoder_model_quantized.onnx', 'onnx/decoder_model_merged_quantized.onnx']),
  assistant: new Set(['onnx/model_q4f16.onnx', 'onnx/model_quantized.onnx']),
};

/** 'translation' | 'assistant' | null */
export function modelKind(id) {
  if (id === ASSISTANT_MODEL) return 'assistant';
  return [...PAIRS.values()].includes(id) ? 'translation' : null;
}

/** Every model the relay may pass through. */
export const MODEL_IDS = [...new Set([...PAIRS.values()]), ASSISTANT_MODEL].sort();

/** The files of one model the relay may pass through (not all exist at the source). */
export function modelFiles(id) {
  const kind = modelKind(id);
  return kind ? [...COMMON_FILES, ...FILES_BY_KIND[kind]].sort() : [];
}

/** May the relay pass this model file through? (Only listed models, only the files they need.) */
export function allowedModelFile(id, file) {
  const kind = modelKind(id);
  if (!kind || typeof file !== 'string') return false;
  return COMMON_FILES.has(file) || FILES_BY_KIND[kind].has(file);
}

/**
 * Sentences (and lines), at most 40, for the translator: Opus-MT tends to drop everything after
 * the first sentence of an input, so each goes through on its own.
 */
export function sentences(text) {
  const out = [];
  for (const line of String(text).split(/\n+/)) {
    out.push(...(line.match(/[^.!?。！？]+(?:[.!?。！？]+["'”’)]*|$)/g) || []).map((s) => s.trim()).filter(Boolean));
  }
  return out.length ? out.slice(0, 40) : [String(text)];
}
