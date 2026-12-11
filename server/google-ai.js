// Google Gemini API free tier (AI Studio key, no Vertex, nothing paid) as the first AI route.
//
// GEMINI_API_KEY (or GOOGLE_API_KEY) belongs to an AI Studio project on theinfinitumcorp@gmail.com.
// Models are never hard-coded: the model list is fetched (cached ~6 h) and ranked into a smart tier
// ("best": Gemini 4, Flash, Pro, Gemma, Flash-Lite) and a fast tier ("auto": Flash-Lite, Gemma, Flash). A model that
// answers 429/403/404/5xx or times out is cooled down and the next one is tried; when every Google
// model fails the caller falls through to its other providers. Free-tier quota is per Google
// project and shared by all Infinitum products, so failover has to be quick.
//
// The Gemini API does not serve Russia. A "User location is not supported" 400 is treated as a
// fail-over error and the whole Google host rests for an hour; nothing here routes around it.
// Never send end-to-end-encrypted content or keys through this module.

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
const LIST_TTL_MS = 6 * 3600_000;
const GEO_COOLDOWN_MS = 3600_000;
const DEFAULT_COOLDOWN_MS = 60_000;
const STATIC_FALLBACK = ['gemini-flash-latest', 'gemini-flash-lite-latest'];
const ZERO_QUOTA_COOLDOWN_MS = 24 * 3600_000; // free tier has no quota for this model (Pro): do not retry today
const EXCLUDE = /embed|tts|image|nano-banana|lyria|omni|transcribe|audio|live|robotics|computer-use|antigravity|deep-research|customtools|imagen|veo|aqa|learnlm|native/i;
export const isZeroQuota = (text) => /limit:\s*0|check your plan and billing|quota exceeded for metric.*free/i.test(text);

/** Drop a leading <thought>...</thought> / <think>...</think> block (Gemma 4 emits one). */
export function stripThought(text) {
  return String(text ?? '').replace(/^\s*<(thought|think)>[\s\S]*?<\/\1>\s*/i, '');
}

/** Streaming form of stripThought: push(chunk) returns text safe to show; end() flushes. */
export function createThoughtStripper() {
  let buf = '', state = 'start', tag = '';
  const OPEN = /^\s*<(thought|think)>/i;
  return {
    push(chunk) {
      if (state === 'pass') return chunk;
      buf += chunk;
      if (state === 'start') {
        const m = buf.match(OPEN);
        if (m) { state = 'in'; buf = buf.slice(m[0].length); tag = m[1].toLowerCase(); }
        else if (/^\s*(<[a-z/]*)?$/i.test(buf) && buf.length < 12) return ''; // might still become an opening tag
        else { state = 'pass'; const o = buf; buf = ''; return o; }
      }
      const close = new RegExp(`</${tag}>\\s*`, 'i').exec(buf);
      if (!close) return '';
      state = 'pass';
      const rest = buf.slice(close.index + close[0].length);
      buf = '';
      return rest;
    },
    end() { const o = state === 'start' ? buf : ''; buf = ''; return o; },
  };
}

export function googleKey(env = process.env) {
  return env.GEMINI_API_KEY || env.GOOGLE_API_KEY || '';
}

/** "gemini-2.5-flash-lite" -> { family, version, stable } or null when it is not a chat model we use. */
export function parseModelId(id) {
  const s = String(id || '').replace(/^models\//, '');
  if (EXCLUDE.test(s)) return null;
  let family = null;
  if (/^gemini-4-/.test(s)) family = 'gemini4'; // gemini-4-<element>: no pro/flash word
  else if (/^gemini-.*flash-lite/.test(s)) family = 'flash-lite';
  else if (/^gemini-.*flash/.test(s)) family = 'flash';
  else if (/^gemini-.*pro/.test(s)) family = 'pro';
  else if (/^gemma-/.test(s)) family = 'gemma';
  if (!family) return null;
  const v = (s.match(/(\d+(?:\.\d+)?)/) || [])[1];
  const size = family === 'gemma' ? Number((s.match(/(\d+)b/i) || [])[1]) || 0 : 0;
  return { id: s, family, version: v ? Number(v) : 0, size, stable: !/preview|exp|latest|-\d{2}-\d{2}$/.test(s) };
}

const byNewest = (a, b) => (b.version - a.version) || (b.stable - a.stable) || (b.size - a.size) || (a.id < b.id ? -1 : 1);

/** Rank a model list (the `models` array from GET /v1beta/models) into { smart, fast } id lists. */
export function rankModels(models) {
  const parsed = (models || [])
    .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
    .map((m) => parseModelId(m.name || m.id)).filter(Boolean);
  const tier = (fam) => parsed.filter((p) => p.family === fam).sort(byNewest).map((p) => p.id);
  const g4 = tier('gemini4'), pro = tier('pro'), flash = tier('flash'), lite = tier('flash-lite');
  const [gemmaBig, ...gemmaRest] = tier('gemma');
  const uniq = (a) => [...new Set(a.filter(Boolean))];
  return {
    smart: uniq([...g4, ...flash, ...pro, gemmaBig, ...lite, ...gemmaRest]),
    fast: uniq([...lite, ...gemmaRest, gemmaBig, ...flash]),
  };
}

const isGeo = (status, text) => status === 400 && /location is not supported/i.test(text);

/**
 * @param {object} o { apiKey, env, fetchImpl, now, log }
 * @returns {{ chat(messages, opts): Promise<{text, model}>, models(): Promise<object>, ... } | null} null without a key.
 */
export function createGoogleAi({ apiKey, env = process.env, fetchImpl = globalThis.fetch, now = Date.now, log = () => {}, timeoutMs = 30_000 } = {}) {
  const key = apiKey ?? googleKey(env);
  if (!key) return null;
  const cooled = new Map(); // model id (or '*' for the host) -> until
  let list = null;          // { at, ranked }

  const isCooled = (id) => (cooled.get(id) ?? 0) > now() || (cooled.get('*') ?? 0) > now();
  const cool = (id, ms) => cooled.set(id, now() + ms);

  async function ranked() {
    // (a list stamped ahead of the clock, before it was set back, counts as stale)
    if (list && now() - list.at >= 0 && now() - list.at < LIST_TTL_MS) return list.ranked;
    let r = null;
    try {
      const res = await fetchImpl(`${BASE}/models?pageSize=200`, { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) {
        const j = await res.json();
        r = rankModels(j.models);
      } else if (isGeo(res.status, await res.text().catch(() => ''))) {
        cool('*', GEO_COOLDOWN_MS);
      }
    } catch { /* fall through to overrides */ }
    if (!r || (!r.smart.length && !r.fast.length)) {
      let fb = STATIC_FALLBACK;
      try { const j = JSON.parse(env.GEMINI_MODELS_JSON || 'null'); if (Array.isArray(j) && j.length) fb = j.map(String); } catch { /* keep static */ }
      r = { smart: fb, fast: [...fb].reverse() };
      list = { at: now() - LIST_TTL_MS + 60_000, ranked: r }; // retry the list in a minute
      return r;
    }
    list = { at: now(), ranked: r };
    return r;
  }

  /** Candidate model ids for a tier, pinned model first. */
  async function candidates(tier) {
    const pin = tier === 'smart' ? env.GEMINI_SMART_MODEL : env.GEMINI_FAST_MODEL;
    const r = await ranked();
    return [...new Set([pin, ...r[tier]].filter(Boolean))];
  }

  /**
   * One chat completion through the OpenAI-compatible endpoint, trying ranked models in turn.
   * Throws an error with .failover = true when every Google model failed (caller falls through).
   */
  async function chat(messages, { tier = 'fast', maxTokens = 1500, extra = {} } = {}) {
    if ((cooled.get('*') ?? 0) > now()) throw Object.assign(new Error('google host cooling'), { failover: true });
    let last = null;
    for (const model of await candidates(tier)) {
      if (isCooled(model)) continue;
      let res, text = '';
      try {
        res = await fetchImpl(`${BASE}/openai/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
          body: JSON.stringify({ model, messages, max_tokens: maxTokens, ...extra }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) text = await res.text().catch(() => '');
      } catch (e) { cool(model, DEFAULT_COOLDOWN_MS); last = e; continue; }
      if (res.ok) {
        const j = await res.json().catch(() => null); // a cut-off or non-JSON body: try the next model
        const out = j?.choices?.[0]?.message?.content;
        const clean = stripThought(out).trim();
        if (clean) return { text: clean, model };
        last = new Error('empty reply'); cool(model, DEFAULT_COOLDOWN_MS); continue;
      }
      if (isGeo(res.status, text)) { cool('*', GEO_COOLDOWN_MS); log('[google-ai] not served from this location; using the other providers for an hour'); last = new Error('geo'); break; }
      if (res.status === 429 || res.status === 403 || res.status === 404 || res.status >= 500 || /RESOURCE_EXHAUSTED/.test(text)) {
        const ra = Number(res.headers?.get?.('retry-after'));
        const zero = res.status === 429 && isZeroQuota(text);
        cool(model, zero ? ZERO_QUOTA_COOLDOWN_MS : Number.isFinite(ra) && ra > 0 ? ra * 1000 : DEFAULT_COOLDOWN_MS); // 503 "high demand": ~60 s
        last = new Error(`google ${res.status}`);
        continue;
      }
      last = new Error(`google ${res.status}`); // 400/401 etc.: this model will not work, try the next
      cool(model, DEFAULT_COOLDOWN_MS);
    }
    throw Object.assign(last || new Error('no google models available'), { failover: true });
  }

  return { chat, models: ranked, available: () => (cooled.get('*') ?? 0) <= now() };
}

export const GOOGLE_NOTE = 'AI tasks leave end-to-end encryption: Scalvs sends that message to Google\'s Gemini API (free tier; Google may use it to improve its products), or to the fallback model if that is busy. Built-in tasks never leave this relay.';
