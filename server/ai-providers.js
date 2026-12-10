// Pluggable AI provider registry: add any LLM by configuration alone.
//
// AI_PROVIDERS_JSON (or a file named by AI_PROVIDERS_FILE) holds a JSON array of entries:
//   {"name":"mistral","kind":"openai","baseUrl":"https://api.mistral.ai/v1","apiKeyEnv":"MISTRAL_API_KEY",
//    "smart":["mistral-large-latest"],"fast":["mistral-small-latest"],"priority":20,"headers":{},"enabled":true}
// kind: "openai" (any OpenAI-compatible server), "anthropic" (Messages API) or "gemini" (server/google-ai.js).
// smart / fast: a list tried in order, or "auto" (discover through GET /models). The key is read from the
// env var named in apiKeyEnv and is never stored in the JSON, never logged. A bad entry is skipped with
// one warning. The registry has the same shape as createGoogleAi() ({ chat, available, models }), so it
// drops into withGoogleFirst(); when every provider fails chat() throws { failover: true } and the caller
// falls through to its existing route. Messages are the neutral { role, content } list; there is no
// streaming or tool-call path in this repo's AI tasks, so none is mapped.

import { readFileSync } from 'node:fs';
import { createGoogleAi, googleKey, stripThought, isZeroQuota } from './google-ai.js';

const KINDS = new Set(['openai', 'anthropic', 'gemini']);
const LIST_TTL_MS = 6 * 3600_000;
const COOLDOWN_MS = 60_000;
const ZERO_QUOTA_MS = 24 * 3600_000;
const NON_CHAT = /embed|tts|image|audio|live|whisper|moderation|rerank|transcribe|imagen|veo|dall-e/i;
const SECRET_FIELD = /^(api_?key|key|token|secret|password|authorization|bearer)$/i;
const SECRET_HEADER = /^(authorization|x-api-key|api-key|x-goog-api-key|proxy-authorization)$/i;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const KEYISH = /^(sk|gsk|xai|pk|rk)[-_]|^AIza/;

/** Validate one entry. Returns { ok: true, entry } or { ok: false, reason } (reasons never include secrets). */
export function validateEntry(raw, env = process.env) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'not an object' };
  const name = String(raw.name || '');
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(name)) return { ok: false, reason: 'bad or missing name' };
  const bad = (r) => ({ ok: false, reason: `${name}: ${r}` });
  if (Object.keys(raw).some((k) => SECRET_FIELD.test(k))) return bad('a literal key is not allowed; use apiKeyEnv');
  if (!KINDS.has(raw.kind)) return bad('kind must be openai, anthropic or gemini');
  const envName = raw.apiKeyEnv == null ? '' : String(raw.apiKeyEnv);
  if (envName && (!ENV_NAME.test(envName) || KEYISH.test(envName))) return bad('apiKeyEnv must be an environment variable name, not a key');
  let baseUrl = raw.baseUrl ? String(raw.baseUrl).replace(/\/+$/, '') : '';
  if (raw.kind === 'anthropic' && !baseUrl) baseUrl = 'https://api.anthropic.com/v1';
  if (raw.kind !== 'gemini') {
    let u; try { u = new URL(baseUrl); } catch { return bad('baseUrl must be a URL'); }
    if (!/^https?:$/.test(u.protocol) || u.username || u.password || /key|token|secret/i.test(u.search)) return bad('baseUrl must be plain http(s) with no credentials');
  }
  const headers = {};
  for (const [k, v] of Object.entries(raw.headers || {})) {
    if (SECRET_HEADER.test(k)) return bad(`header ${k} may not be set here; use apiKeyEnv`);
    headers[k] = String(v);
  }
  const list = (v) => (v === 'auto' ? 'auto' : Array.isArray(v) ? v.map(String).filter(Boolean) : []);
  const smart = list(raw.smart), fast = list(raw.fast);
  if (raw.kind !== 'gemini' && !smart.length && !fast.length) return bad('smart or fast needs a model list or "auto"');
  const apiKey = envName ? env[envName] || '' : '';
  if (envName && !apiKey) return bad(`${envName} is not set`);
  const priority = Number.isFinite(Number(raw.priority)) ? Number(raw.priority) : 50;
  return { ok: true, entry: { name, kind: raw.kind, baseUrl, apiKey, headers, smart, fast, priority, enabled: raw.enabled !== false } };
}

/** Parse AI_PROVIDERS_JSON / AI_PROVIDERS_FILE into validated entries; problems come back as warnings. */
export function loadEntries(env = process.env, read = (f) => readFileSync(f, 'utf8')) {
  const warnings = [], entries = [];
  const sources = [];
  if (env.AI_PROVIDERS_JSON) sources.push(['AI_PROVIDERS_JSON', () => env.AI_PROVIDERS_JSON]);
  if (env.AI_PROVIDERS_FILE) sources.push(['AI_PROVIDERS_FILE', () => read(env.AI_PROVIDERS_FILE)]);
  for (const [label, get] of sources) {
    let arr;
    try { arr = JSON.parse(get()); } catch { warnings.push(`${label}: not valid JSON, ignored`); continue; }
    if (!Array.isArray(arr)) { warnings.push(`${label}: must be a JSON array, ignored`); continue; }
    for (const raw of arr) {
      const v = validateEntry(raw, env);
      if (!v.ok) warnings.push(`${label}: skipped ${v.reason}`);
      else if (entries.some((e) => e.name === v.entry.name)) warnings.push(`${label}: skipped duplicate name ${v.entry.name}`);
      else if (v.entry.enabled) entries.push(v.entry);
    }
  }
  return { entries, warnings };
}

// OpenAI-compatible servers answer content as a string, as a list of parts ([{ type: 'text', text }]),
// or as null (a tool call); only text counts, so a list is never shown as "[object Object]".
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (typeof b === 'string' ? b : b?.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('') : '');

const sysSplit = (messages) => ({
  system: messages.filter((m) => m.role === 'system').map((m) => String(m.content)).join('\n') || undefined,
  turns: messages.filter((m) => m.role !== 'system').map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content ?? '') })),
});

/** One configured provider (kind openai or anthropic) with per-model cooldowns and optional /models discovery. */
export function createHttpProvider(entry, { fetchImpl = globalThis.fetch, now = Date.now, timeoutMs = 30_000 } = {}) {
  const anth = entry.kind === 'anthropic';
  const headers = () => ({
    'content-type': 'application/json',
    ...(anth ? { 'x-api-key': entry.apiKey, 'anthropic-version': '2023-06-01' } : entry.apiKey ? { authorization: `Bearer ${entry.apiKey}` } : {}),
    ...entry.headers,
  });
  const cooled = new Map();
  let found = null;
  const cool = (m, ms) => cooled.set(m, now() + ms);

  async function discover() {
    // (a list stamped ahead of the clock, before it was set back, counts as stale)
    if (found && now() - found.at >= 0 && now() - found.at < LIST_TTL_MS) return found.ids;
    let ids = [];
    try {
      const res = await fetchImpl(`${entry.baseUrl}/models`, { headers: headers(), signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) ids = ((await res.json()).data || []).map((m) => String(m.id || m.name || '')).filter((id) => id && !NON_CHAT.test(id));
    } catch { /* no list: the provider just has no auto models */ }
    found = { at: now() - (ids.length ? 0 : LIST_TTL_MS - 60_000), ids };
    return ids;
  }
  async function models(tier) {
    const own = entry[tier], other = entry[tier === 'smart' ? 'fast' : 'smart'];
    const pick = own === 'auto' || (!own.length && other === 'auto') ? await discover() : own.length ? own : other;
    return [...new Set(pick)];
  }
  async function chat(messages, { tier = 'fast', maxTokens = 1500 } = {}) {
    let last = null;
    for (const model of await models(tier)) {
      if ((cooled.get(model) ?? 0) > now()) continue;
      let res, text = '';
      try {
        const { system, turns } = sysSplit(messages);
        const body = anth ? { model, max_tokens: maxTokens, system, messages: turns } : { model, max_tokens: maxTokens, messages };
        res = await fetchImpl(`${entry.baseUrl}/${anth ? 'messages' : 'chat/completions'}`, { method: 'POST', headers: headers(), body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) text = await res.text().catch(() => '');
      } catch (e) { cool(model, COOLDOWN_MS); last = e; continue; }
      if (res.ok) {
        const j = await res.json().catch(() => null);
        const out = textOf(anth ? j?.content : j?.choices?.[0]?.message?.content);
        const clean = stripThought(out).trim();
        if (clean) return { text: clean, model };
        last = new Error('empty reply'); cool(model, COOLDOWN_MS); continue;
      }
      const ra = Number(res.headers?.get?.('retry-after'));
      cool(model, res.status === 429 && isZeroQuota(text) ? ZERO_QUOTA_MS : Number.isFinite(ra) && ra > 0 ? Math.min(ra, 3600) * 1000 : COOLDOWN_MS);
      last = new Error(`${entry.name} ${res.status}`);
    }
    throw last || new Error(`${entry.name}: no models available`);
  }
  return { name: entry.name, priority: entry.priority, chat, models: async () => ({ smart: await models('smart'), fast: await models('fast') }) };
}

/**
 * Registry over the built-in Google provider (priority 10) and every configured entry.
 * AI_PROVIDER_ORDER (comma list of names) overrides priority. Returns null when nothing is configured.
 */
export function createAiRegistry({ env = process.env, google = undefined, fetchImpl = globalThis.fetch, now = Date.now, log = () => {}, read } = {}) {
  const { entries, warnings } = loadEntries(env, read);
  warnings.forEach((w) => log(`[ai-providers] ${w}`));
  const g = google === undefined ? createGoogleAi({ env, fetchImpl, now, log }) : google;
  const list = g ? [{ name: 'google', priority: 10, chat: (m, o) => g.chat(m, o), models: () => g.models(), available: () => g.available() }] : [];
  for (const e of entries) {
    try {
      if (e.kind === 'gemini') {
        const k = e.apiKey || googleKey(env);
        const p = k && createGoogleAi({ apiKey: k, env, fetchImpl, now, log });
        if (p) list.push({ name: e.name, priority: e.priority, chat: (m, o) => p.chat(m, o), models: () => p.models(), available: () => p.available() });
        else log(`[ai-providers] skipped ${e.name}: no Gemini key`);
      } else list.push({ ...createHttpProvider(e, { fetchImpl, now }), available: () => true });
    } catch { log(`[ai-providers] skipped ${e.name}: could not be set up`); }
  }
  if (!list.length) return null;
  const order = String(env.AI_PROVIDER_ORDER || '').split(',').map((s) => s.trim()).filter(Boolean);
  const rank = (p) => (order.includes(p.name) ? order.indexOf(p.name) - 1e6 : p.priority);
  const sorted = list.map((p, i) => [p, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([p]) => p);
  return {
    providers: sorted.map((p) => p.name),
    available: () => sorted.some((p) => p.available()),
    models: async () => Object.fromEntries(await Promise.all(sorted.map(async (p) => [p.name, await p.models().catch(() => null)]))),
    async chat(messages, opts = {}) {
      let last = null;
      for (const p of sorted) {
        if (!p.available()) continue;
        try { return { ...(await p.chat(messages, opts)), provider: p.name }; } catch (e) { last = e; log(`[ai-providers] ${p.name} failed (${String(e.message).slice(0, 80)}); trying the next`); }
      }
      throw Object.assign(last || new Error('no AI provider available'), { failover: true });
    },
  };
}
