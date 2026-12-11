// Scalvs AI tasks on an open model, on the relay host: no API key, and the message never leaves the
// machine, so AI tasks stay end-to-end encrypted to Scalvs like built-in ones.
//
// The model is the same small open instruct model the app runs on devices (shared/models.js,
// Qwen2.5-0.5B-Instruct, Apache-2.0), in its unsigned 8-bit build: the signed 8-bit build the
// browser uses produces nonsense on ONNX Runtime's CPU backend in Node. Files are fetched once into
// the relay's model cache (FABRIC_MODEL_DIR) with resumable downloads, then loaded from disk only.
// Like the files the relay passes to browsers, each is pinned: fetched from one commit, and kept only
// when its size and SHA-256 match (server/model-pins.json, plus the 8-bit build pinned below).
// It answers simple tasks (short drafts, rewording, one-line facts); for more, set an Anthropic key.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pipeline as streamPipeline } from 'node:stream/promises';
import { ASSISTANT_MODEL } from '../shared/models.js';
import { nodeFetch } from './models.js';
import { idleSweeper } from './scalvs-ai.js';

export const LOCAL_FILES = ['config.json', 'generation_config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_uint8.onnx'];
const HISTORY_TURNS = 3;          // user+assistant pairs remembered per chat (a small model loses the thread fast)
const HISTORY_IDLE_MS = 3600_000;
const MAX_NEW_TOKENS = 300;

// The one file only this needs (browsers use other builds), at the commit model-pins.json pins the
// model to. From the source's X-Linked-ETag (the LFS SHA-256) at that commit.
const UINT8 = 'onnx/model_uint8.onnx';
const UINT8_PIN = { sha256: 'a60dddb6546365b8e16f06a372b4d70b060c28d25fb38c6e756ec76db2966efb', size: 512096636 };
const PINS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'model-pins.json');

/** Pins for LOCAL_FILES from model-pins.json (the same shape): Map of file -> { sha256, size, revision }. */
export function localPins(json, model = ASSISTANT_MODEL) {
  const m = json?.models?.[model];
  if (!m || !/^[0-9a-f]{40}$/.test(m.revision || '')) throw new Error(`model-pins.json has no commit for ${model}`);
  const map = new Map();
  for (const file of LOCAL_FILES) {
    const pin = file === UINT8 ? UINT8_PIN : m.files?.[file];
    if (!pin || !/^[0-9a-f]{64}$/.test(pin.sha256) || !Number.isSafeInteger(pin.size)) throw new Error(`no pin for ${model}/${file}`);
    map.set(file, { sha256: pin.sha256, size: pin.size, revision: m.revision });
  }
  return map;
}

async function matches(file, pin) {
  if (fs.statSync(file).size !== pin.size) return false;
  const h = createHash('sha256');
  for await (const c of fs.createReadStream(file)) h.update(c);
  return h.digest('hex') === pin.sha256;
}

const SYSTEM = 'You are Scalvs, a task assistant inside the FabriC++ messenger. Do the task the person texts you. '
  + 'Reply in plain text, briefly. If you are not sure of a fact, say so.';

export function localAiFromEnv(env = process.env, root = '.') {
  if (env.FABRIC_SCALVS_LOCAL === '0') return null;
  return {
    local: true,
    dir: env.FABRIC_MODEL_DIR || path.join(root, 'data', 'models'),
    source: (env.FABRIC_MODEL_SOURCE || 'https://huggingface.co').replace(/\/$/, ''),
    dailyPerUser: Math.max(1, Number(env.FABRIC_SCALVS_AI_DAILY) || 50),
    pins: env.FABRIC_MODEL_PINS === '0' ? null : localPins(JSON.parse(fs.readFileSync(PINS_FILE, 'utf8'))),
  };
}

/**
 * Download whatever model files are missing, resuming a file cut off part-way (Range requests).
 * With `pins` (localPins), files come from the pinned commit, a download that doesn't match is
 * thrown away, and a file already on disk that doesn't match is fetched again.
 * Returns the number of files fetched.
 */
export async function ensureModelFiles({ dir, source, model = ASSISTANT_MODEL, files = LOCAL_FILES, pins = null, fetchImpl = nodeFetch, tries = 8, log = () => {} }) {
  let fetched = 0;
  for (const file of files) {
    const dest = path.join(dir, model, file);
    const pin = pins?.get(file) || null;
    if (pins && !pin) throw new Error(`no pin for ${model}/${file}`);
    if (fs.existsSync(dest)) {
      if (!pin || await matches(dest, pin)) continue;
      log(`[scalvs] ${model}/${file} does not match its pin; fetching it again`);
      fs.rmSync(dest);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const part = `${dest}.part`;
    const url = `${source}/${model}/resolve/${pin?.revision || 'main'}/${file}`;
    for (let attempt = 1; ; attempt++) {
      const have = fs.existsSync(part) ? fs.statSync(part).size : 0;
      try {
        const res = await fetchImpl(url, { headers: have ? { range: `bytes=${have}-` } : {} });
        if (res.status === 416) break; // already complete
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const resumed = res.status === 206;
        await streamPipeline(res.body, fs.createWriteStream(part, { flags: resumed ? 'a' : 'w' }));
        const want = Number(res.headers.get('content-length') || 0) + (resumed ? have : 0);
        if (want && fs.statSync(part).size !== want) throw new Error('download cut short');
        break;
      } catch (e) {
        if (attempt >= tries) throw new Error(`could not download ${file}: ${e.message}`);
        log(`[scalvs] model download interrupted (${e.message}); resuming`);
        await new Promise((r) => setTimeout(r, Math.min(30_000, 500 * 2 ** attempt)));
      }
    }
    if (pin && !(await matches(part, pin))) {
      fs.rmSync(part, { force: true });
      throw new Error(`${model}/${file} from ${source} does not match its pinned SHA-256; not kept`);
    }
    fs.renameSync(part, dest);
    fetched++;
  }
  return fetched;
}

/** Load the tokenizer and model from disk; returns generate(messages) → text. */
async function loadGenerator({ dir, model = ASSISTANT_MODEL }) {
  const { AutoTokenizer, AutoModelForCausalLM, env } = await import('@huggingface/transformers');
  env.localModelPath = dir;
  env.allowLocalModels = true;
  env.allowRemoteModels = false; // files come from ensureModelFiles, never fetched behind our back
  const tok = await AutoTokenizer.from_pretrained(model);
  const lm = await AutoModelForCausalLM.from_pretrained(model, { dtype: 'uint8', device: 'cpu' });
  return async (messages) => {
    const inputs = tok.apply_chat_template(messages, { add_generation_prompt: true, return_dict: true });
    const out = await lm.generate({ ...inputs, max_new_tokens: MAX_NEW_TOKENS, do_sample: false, repetition_penalty: 1.1 });
    const n = inputs.input_ids.dims.at(-1);
    return tok.decode(out.slice(null, [n, null])[0], { skip_special_tokens: true }).trim();
  };
}

/**
 * Same shape as createAi in scalvs-ai.js: { ask(handle, text), warm(), note, model }.
 * `generate` replaces the real model (tests).
 */
export function createLocalAi({ dir, source, pins = null, dailyPerUser = 50, generate = null, fetchImpl, log = console.log, now = Date.now }) {
  let ready = generate ? Promise.resolve(generate) : null;
  let queue = Promise.resolve(); // one generation at a time: they share the CPU
  const chats = new Map();
  const used = new Map();
  const sweep = idleSweeper(chats, used, now, HISTORY_IDLE_MS);

  function warm() {
    ready ??= (async () => {
      const t = now();
      const n = await ensureModelFiles({ dir, source, pins, fetchImpl, log });
      if (n) log(`[scalvs] downloaded the open model (${n} files)`);
      const g = await loadGenerator({ dir });
      log(`[scalvs] open model ready in ${Math.round((now() - t) / 1000)}s`);
      return g;
    })();
    ready.catch((e) => { log(`[scalvs] open model unavailable: ${e.message}`); ready = null; }); // try again on the next task
    return ready;
  }

  function quota(handle) {
    const day = new Date(now()).toISOString().slice(0, 10);
    const u = used.get(handle);
    if (!u || u.day !== day) { used.set(handle, { day, n: 1 }); return true; }
    if (u.n >= dailyPerUser) return false;
    u.n++;
    return true;
  }

  async function ask(handle, text) {
    sweep();
    if (!quota(handle)) throw Object.assign(new Error('quota'), { userMessage: `You've used today's ${dailyPerUser} AI tasks. Built-in tasks still work; AI tasks reset at midnight UTC.` });
    let g;
    try { g = await warm(); } catch {
      // nothing ran: asking again while the model downloads must not use up the day's tasks
      const u = used.get(handle);
      if (u && u.n > 0) u.n--;
      throw Object.assign(new Error('model unavailable'), { userMessage: 'My AI model is still downloading or failed to load. Built-in tasks work meanwhile; try again in a few minutes.' });
    }
    let chat = chats.get(handle);
    if (!chat || now() - chat.at > HISTORY_IDLE_MS) chat = { at: now(), turns: [] };
    const messages = [{ role: 'system', content: SYSTEM }, ...chat.turns, { role: 'user', content: text }];
    const run = queue.then(() => g(messages));
    queue = run.catch(() => {});
    const reply = (await run) || 'I had nothing useful to say to that. Try rephrasing the task.';
    chat.turns = [...chat.turns, { role: 'user', content: text }, { role: 'assistant', content: reply }].slice(-HISTORY_TURNS * 2);
    chat.at = now();
    chats.set(handle, chat);
    return reply;
  }

  return {
    ask, warm, model: ASSISTANT_MODEL,
    note: 'AI tasks run on an open model on this relay\'s own machine: nothing leaves it, so they stay end-to-end encrypted to Scalvs. It handles short, simple tasks.',
  };
}
