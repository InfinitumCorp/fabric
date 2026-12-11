// Private number lookup: find which phone numbers belong to FabriC++ accounts without telling the
// relay the numbers. RFC 9497 OPRF over ristretto255-SHA512 (@noble/curves, MIT, Paul Miller; see
// THIRD_PARTY_NOTICES.md).
//
//   1. The device blinds each number and sends only the blinded points (number_oprf). The relay
//      raises them to its secret key without learning the numbers, and the device unblinds:
//      out = OPRF(key, number), 64 bytes. Without the relay's help no one can compute `out`, and
//      that help is rate-limited, so the small space of phone numbers can't be walked offline.
//   2. The device asks for the 16-bit buckets its outputs fall in (number_bucket). Each entry in a
//      bucket is a 16-byte tag and the account's handle sealed with AES-GCM under a key that only
//      `out` gives. The device keeps the entries whose tag matches and opens their handles.
//
// What the relay learns from a lookup: how many numbers, and a 16-bit prefix of each one's tag.
// Not the numbers, not which entries matched. Someone fetching every bucket gets tags and sealed
// handles, nothing they can read. The relay computes each linked number's tag once, when the owner
// proves the number, from the number it is verifying then; it never stores the number.

const inBrowser = typeof globalThis.document !== 'undefined' || typeof globalThis.WorkerGlobalScope !== 'undefined';
const { ristretto255_oprf } = await import(inBrowser ? '/vendor/noble/curves/ed25519.js' : '@noble/curves/ed25519.js');
const { oprf } = ristretto255_oprf;

export const E164 = /^\+[1-9]\d{6,14}$/;
const HANDLE = /^@[a-z0-9_]{2,24}\.veil$/;
export const PREFIX_HEX = 4;         // bucket = first 16 bits of the tag
export const PREFIX_RE = /^[0-9a-f]{4}$/;
export const TAG_RE = /^[0-9a-f]{32}$/;
const KEY_INFO = new TextEncoder().encode('fabric-number-oprf v1');
const AAD = new TextEncoder().encode('fabric-number-handle v1');
const subtle = globalThis.crypto.subtle;

const input = (number) => new TextEncoder().encode(`fabric-number|${number}`);
const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
const toB64 = (u8) => { let s = ''; for (const b of u8) s += String.fromCharCode(b); return btoa(s); };
const fromB64 = (s) => { const r = atob(s); const u = new Uint8Array(r.length); for (let i = 0; i < r.length; i++) u[i] = r.charCodeAt(i); return u; };

/** Tag (hex, 16 bytes) and handle key (32 bytes) from one OPRF output. */
const split = (out) => ({ tag: hex(out.subarray(0, 16)), key: out.slice(32, 64) });
export const prefixOf = (tag) => tag.slice(0, PREFIX_HEX);

// ---------- relay side ----------

/** The relay's OPRF secret key from a 32-byte seed (derived from the number pepper). */
export const oprfKey = (seed) => oprf.deriveKeyPair(seed, KEY_INFO).secretKey;

/** One blinded point (base64) evaluated with the relay's key, or null when it is not a valid point. */
export function evaluate(secretKey, blindedB64) {
  try { return toB64(oprf.blindEvaluate(secretKey, fromB64(String(blindedB64)))); } catch { return null; }
}

/** At link time: the tag and the sealed handle the relay stores for a verified number. */
export async function entryFor(secretKey, number, handle) {
  const b = oprf.blind(input(number));
  const { tag, key } = split(oprf.finalize(input(number), b.blind, oprf.blindEvaluate(secretKey, b.blinded)));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const k = await subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: AAD }, k, new TextEncoder().encode(handle)));
  const sealed = new Uint8Array(iv.length + ct.length);
  sealed.set(iv);
  sealed.set(ct, iv.length);
  return { tag, sealed: toB64(sealed) };
}

// ---------- device side ----------

/** Blind numbers for number_oprf: [{ number, blind, blinded (base64) }]. */
export const blindNumbers = (numbers) => numbers.map((number) => {
  const b = oprf.blind(input(number));
  return { number, blind: b.blind, blinded: toB64(b.blinded) };
});

/** Unblind the relay's answers: [{ number, tag, key }]. */
export const finishBlinded = (items, evaluated) => items.map((it, i) => ({
  number: it.number, ...split(oprf.finalize(input(it.number), it.blind, fromB64(String(evaluated[i])))),
}));

/** Open a sealed handle with the key from this number's OPRF output; null when it isn't this number's. */
export async function openHandle(key, sealedB64) {
  try {
    const s = fromB64(String(sealedB64));
    const k = await subtle.importKey('raw', key, 'AES-GCM', false, ['decrypt']);
    const pt = await subtle.decrypt({ name: 'AES-GCM', iv: s.subarray(0, 12), additionalData: AAD }, k, s.subarray(12));
    return new TextDecoder().decode(pt);
  } catch { return null; }
}

/**
 * The whole lookup over a relay connection. `request(msg)` sends one request and resolves with the
 * reply. Resolves like number_lookup did: { type: 'number_lookup', results: { number: handle | null } }.
 * Numbers linked before private lookup existed have no tag until their owner verifies again; while
 * the relay still holds such links it says so (`legacy`), and only the numbers not found privately
 * are then asked the old way.
 */
export async function privateLookup(request, numbers) {
  const list = [...new Set(numbers.map(String))];
  const results = Object.fromEntries(list.map((n) => [n, null]));
  const valid = list.filter((n) => E164.test(n));
  if (!valid.length) return { type: 'number_lookup', results };
  const items = blindNumbers(valid);
  const r1 = await request({ type: 'number_oprf', blinded: items.map((i) => i.blinded) });
  if (!Array.isArray(r1.evaluated) || r1.evaluated.length !== items.length) throw new Error('the relay answered the lookup wrongly');
  const outs = finishBlinded(items, r1.evaluated);
  const r2 = await request({ type: 'number_bucket', prefixes: [...new Set(outs.map((o) => prefixOf(o.tag)))] });
  for (const o of outs) {
    const bucket = r2.buckets && Object.hasOwn(r2.buckets, prefixOf(o.tag)) ? r2.buckets[prefixOf(o.tag)] : null;
    for (const entry of Array.isArray(bucket) ? bucket : []) {
      if (!Array.isArray(entry)) continue; // a malformed entry from the relay is skipped, not thrown on
      const [tag, sealed] = entry;
      if (tag !== o.tag) continue;
      const handle = await openHandle(o.key, sealed);
      if (handle && HANDLE.test(handle)) { results[o.number] = handle; break; }
    }
  }
  const missing = valid.filter((n) => !results[n]);
  if (r2.legacy && missing.length) {
    const r3 = await request({ type: 'number_lookup', numbers: missing });
    // only a handle-shaped string counts: anything else from the relay is "not found"
    for (const n of missing) { const h = r3.results?.[n]; results[n] = typeof h === 'string' && HANDLE.test(h) ? h : null; }
  }
  return { type: 'number_lookup', results };
}
