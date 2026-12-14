// Fetches the title and description of one https page for a link card.
// The name is resolved once and private, loopback and link-local answers are refused; the page is
// then fetched from that same address (the name only goes into TLS and the Host header), so a DNS
// server can't answer "public" for the check and "loopback" for the connection. Redirects are not
// followed, and at most 64 KB of the page is read. Nothing but the title, description and hostname
// is kept.

import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const MAX_BODY = 65536;

// The page is whatever a stranger's server sends, and it is parsed on the relay's only thread, so
// every scan must stay linear: a tag scan stops at the next tag of the same kind, and an
// attribute name is only tried from its first character.
const TITLE = /<title\b(?:(?!<title\b)[^>])*>([^<]{1,600})<\/title>/i;
const META_OPEN = /<meta\b/gi;
const NEXT_META = /<meta\b/iy;
const MAX_TAG = 2000;
const ATTR = /(?<![-a-z0-9_:.])([a-z_:][-a-z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', middot: '·', bull: '•', copy: '©', reg: '®', trade: '™' };

/** Decodes the HTML character references a title or description commonly uses; unknown ones stay as they are. */
export function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});/gi, (whole, ref) => {
    if (ref[0] !== '#') return NAMED[ref.toLowerCase()] ?? whole;
    const cp = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
    // no NUL, C0/C1 controls (other than tab/newline, which become spaces later), surrogates or out-of-range code points
    if (!Number.isInteger(cp) || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return '';
    if (cp < 0x20 && cp !== 9 && cp !== 10 && cp !== 13) return '';
    if (cp >= 0x7f && cp <= 0x9f) return '';
    return String.fromCodePoint(cp);
  });
}

const clean = (s, max) => decodeEntities(s).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * The attribute text of each <meta> tag. A ">" inside a quoted value does not end the tag; if a
 * quote is never closed, the tag ends at its first ">" instead.
 */
function* metaTags(html) {
  for (const open of html.matchAll(META_OPEN)) {
    const start = open.index + open[0].length;
    const limit = Math.min(html.length, start + MAX_TAG + 1);
    let quote = '', afterEquals = false, firstGt = -1, end = -1;
    for (let i = start; i < limit; i++) {
      const c = html[i];
      if (c === '<') {
        NEXT_META.lastIndex = i;
        if (NEXT_META.test(html)) break;
      }
      if (c === '>') {
        if (firstGt < 0) firstGt = i;
        if (!quote) { end = i; break; }
      } else if (quote) {
        if (c === quote) quote = '';
      } else if (afterEquals && (c === '"' || c === "'")) {
        quote = c;
        afterEquals = false;
      } else if (c === '=') {
        afterEquals = true;
      } else if (!/\s/.test(c)) {
        afterEquals = false;
      }
    }
    if (end < 0) end = firstGt;
    if (end > start) yield html.slice(start, end);
  }
}

function attrsOf(inner) {
  const out = {};
  for (const m of inner.matchAll(ATTR)) {
    const k = m[1].toLowerCase();
    if (!(k in out)) out[k] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return out;
}

function ipv4Private(ip) {
  const p = ip.split('.').map((n) => Number(n));
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0 && (p[2] === 0 || p[2] === 2)) return true; // IETF protocol assignments, TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true;                 // benchmarking 198.18.0.0/15
  if (a === 198 && b === 51 && p[2] === 100) return true;               // TEST-NET-2
  if (a === 203 && b === 0 && p[2] === 113) return true;
  if (a >= 224) return true;
  return false;
}

/** An IPv6 address as eight 16-bit groups (with a trailing dotted IPv4 part folded in). */
function groups6(ip) {
  let s = ip.toLowerCase().replace(/%.*$/, '');
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    const p = v4[1].split('.').map(Number);
    s = s.slice(0, -v4[1].length) + `${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`;
  }
  const [head, tail] = s.split('::');
  const a = head ? head.split(':') : [];
  const b = tail !== undefined && tail ? tail.split(':') : [];
  const mid = tail !== undefined ? Array(8 - a.length - b.length).fill('0') : [];
  return [...a, ...mid, ...b].map((x) => parseInt(x, 16));
}
const v4of = (g, i) => `${g[i] >> 8}.${g[i] & 255}.${g[i + 1] >> 8}.${g[i + 1] & 255}`;

export function isPublicAddress(ip) {
  const v = isIP(ip);
  if (v === 4) return !ipv4Private(ip);
  if (v !== 6) return false;
  const g = groups6(ip);
  if (g.length !== 8 || g.some((x) => !Number.isInteger(x) || x < 0 || x > 0xffff)) return false;
  const zeros = (n) => g.slice(0, n).every((x) => x === 0);
  if (zeros(5) && g[5] === 0xffff) return isPublicAddress(v4of(g, 6)); // IPv4-mapped
  if (zeros(6)) return false;                                         // ::, ::1, IPv4-compatible
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return isPublicAddress(v4of(g, 6)); // NAT64
  if (g[0] === 0x64 && g[1] === 0xff9b) return false;                 // local-use NAT64
  if (g[0] === 0x2002) return isPublicAddress(v4of(g, 1));            // 6to4
  if (g[0] === 0x2001 && g[1] === 0) return false;                    // Teredo
  if (g[0] === 0x2001 && g[1] === 0xdb8) return false;                // documentation
  if (g[0] === 0x100 && zeros(4)) return false;                       // discard
  if ((g[0] & 0xfe00) === 0xfc00) return false;                       // unique local
  if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return false; // link-local, site-local
  if ((g[0] & 0xff00) === 0xff00) return false;                       // multicast
  return true;
}

function hostAllowed(host) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.localhost')) return false;
  if (isIP(h)) return isPublicAddress(h);
  return /^[a-z0-9.-]+$/.test(h);
}

async function resolvePublic(host, lookupImpl) {
  if (isIP(host)) return isPublicAddress(host) ? host : null;
  const answers = await lookupImpl(host, { all: true, verbatim: true });
  const list = Array.isArray(answers) ? answers : [answers];
  if (!list.length || list.some((a) => !a?.address || !isPublicAddress(a.address))) return null;
  return list[0].address;
}

/**
 * Title and description of a page: og:title wins over <title>, og:description over a plain
 * description; attributes may come in any order and either quote style; character references
 * are decoded (the client shows the result as text, never as markup).
 */
export function textOf(html) {
  let ogTitle = '', ogDescription = '', description = '';
  for (const inner of metaTags(String(html))) {
    const a = attrsOf(inner);
    const key = String(a.property || a.name || '').toLowerCase();
    if (!a.content || !['og:title', 'og:description', 'description'].includes(key)) continue;
    if (key === 'og:title' && !ogTitle) ogTitle = clean(a.content, 140);
    else if (key === 'og:description' && !ogDescription) ogDescription = clean(a.content, 280);
    else if (key === 'description' && !description) description = clean(a.content, 280);
  }
  const title = ogTitle || clean(TITLE.exec(html)?.[1] || '', 140);
  return { title, description: ogDescription || description };
}

// TextDecoder, or null for a label it does not know.
function decoderFor(label) {
  try { return new TextDecoder(label); } catch { return null; }
}
const CHARSET = /(?<![-a-z0-9_])charset\s*=\s*["']?([a-z0-9_.:-]{1,40})/i;

/** The charset a page names in <meta charset> or <meta http-equiv="content-type">, or ''. */
function metaCharset(bytes) {
  for (const inner of metaTags(bytes.toString('latin1'))) {
    const a = attrsOf(inner);
    const name = a.charset || (String(a['http-equiv']).toLowerCase() === 'content-type' ? CHARSET.exec(a.content || '')?.[1] : '');
    // a tag that could be read byte by byte is not UTF-16, whatever it says
    if (name) return /^utf-?16/i.test(name) ? 'utf-8' : name;
  }
  return '';
}

/**
 * The page as text: a byte order mark wins, then the Content-Type charset, then the page's own
 * <meta>; UTF-8 when none of them names an encoding that is known.
 */
export function decodePage(bytes, contentType = '') {
  let bom = '';
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) bom = 'utf-8';
  else if (bytes[0] === 0xff && bytes[1] === 0xfe) bom = 'utf-16le';
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) bom = 'utf-16be';
  const decoder = (bom && decoderFor(bom))
    || decoderFor(CHARSET.exec(String(contentType))?.[1] || '')
    || decoderFor(metaCharset(bytes))
    || new TextDecoder();
  return decoder.decode(bytes);
}

/**
 * One request to one address, already checked: the hostname goes only into TLS (SNI and the
 * certificate check) and the Host header, so nothing is resolved again. Answers like fetch
 * ({ status, ok, text() }, plus the raw bytes() and contentType), with at most 64 KB of body. Plain http only when `allowHttp` (local
 * development webhooks).
 */
export function pinnedRequest(url, { address, method = 'GET', headers = {}, body = null, signal, allowHttp = false } = {}) {
  const family = isIP(address);
  if (!family) return Promise.reject(new Error('no address'));
  const secure = url.protocol === 'https:';
  if (!secure && !(allowHttp && url.protocol === 'http:')) return Promise.reject(new Error('https only'));
  return new Promise((resolve, reject) => {
    const req = (secure ? https : http).request(url, {
      method, headers, signal,
      ...(secure && !isIP(url.hostname) ? { servername: url.hostname } : {}),
      lookup: (_host, opts, cb) => (opts?.all ? cb(null, [{ address, family }]) : cb(null, address, family)),
    }, (res) => {
      const chunks = [];
      let n = 0;
      const bytes = async () => Buffer.concat(chunks).subarray(0, MAX_BODY);
      const done = () => resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, contentType: res.headers['content-type'] || '', bytes, text: async () => (await bytes()).toString('utf8') });
      res.on('data', (c) => { if (n >= MAX_BODY) return; chunks.push(c); n += c.length; if (n >= MAX_BODY) res.destroy(); });
      res.on('end', done);
      res.on('close', done);
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body ?? undefined);
  });
}

/** pinnedRequest for a GET over https. */
export const pinnedGet = (url, opts = {}) => pinnedRequest(url, { ...opts, method: 'GET', allowHttp: false });

/**
 * @param {string} raw
 * @param {{ lookupImpl?: Function, fetchImpl?: Function }} [opts] fetchImpl(url, { address, headers, signal })
 *   must connect to `address` (pinnedGet does).
 */
export async function fetchPreview(raw, { lookupImpl = lookup, fetchImpl = pinnedGet } = {}) {
  let url;
  try { url = new URL(String(raw)); } catch { throw Object.assign(new Error('That link is not a web address.'), { status: 400 }); }
  if (url.protocol !== 'https:' || url.username || url.password) throw Object.assign(new Error('Link previews are https only.'), { status: 400 });
  if (!hostAllowed(url.hostname)) throw Object.assign(new Error('That address is not previewed.'), { status: 400 });
  const ip = await resolvePublic(url.hostname, lookupImpl).catch(() => null);
  if (!ip) throw Object.assign(new Error('That address is not previewed.'), { status: 400 });
  let res;
  try {
    res = await fetchImpl(url, { address: ip, redirect: 'manual', headers: { accept: 'text/html', 'user-agent': 'FabriC++ link preview' }, signal: AbortSignal.timeout(4000) });
  } catch { throw Object.assign(new Error('That page did not answer.'), { status: 502 }); }
  if (res.status >= 300 && res.status < 400) throw Object.assign(new Error('Redirects are not previewed.'), { status: 400 });
  if (!res.ok) throw Object.assign(new Error('That page did not answer.'), { status: 502 });
  const html = (res.bytes ? decodePage(await res.bytes(), res.contentType) : String(await res.text())).slice(0, MAX_BODY);
  const { title, description } = textOf(html);
  if (!title) throw Object.assign(new Error('That page has no title.'), { status: 422 });
  return { title, ...(description ? { description } : {}), site: url.hostname };
}
