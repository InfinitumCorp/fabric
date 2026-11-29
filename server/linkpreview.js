// Fetches the title and description of one https page for a link card.
// The address is resolved first and private, loopback and link-local answers are refused,
// including after a redirect. Nothing but the title, description and hostname is kept.

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const TITLE = /<title[^>]*>([^<]{1,200})<\/title>/i;
const META = /<meta[^>]+(?:name|property)=["'](?:og:title|og:description|description)["'][^>]+content=["']([^"']{1,400})["'][^>]*>/gi;

function ipv4Private(ip) {
  const p = ip.split('.').map((n) => Number(n));
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0 && p[2] === 2) return true;
  if (a === 198 && (b === 18 || b === 51 || b === 100)) return true;
  if (a === 203 && b === 0 && p[2] === 113) return true;
  if (a >= 224) return true;
  return false;
}

export function isPublicAddress(ip) {
  const v = isIP(ip);
  if (v === 4) return !ipv4Private(ip);
  if (v !== 6) return false;
  const s = ip.toLowerCase();
  if (s === '::1' || s.startsWith('fc') || s.startsWith('fd') || s.startsWith('fe80')) return false;
  if (s.startsWith('::ffff:')) return isPublicAddress(s.slice(7));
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

function textOf(html) {
  const title = TITLE.exec(html)?.[1]?.replace(/\s+/g, ' ').trim().slice(0, 140) || '';
  let description = '';
  for (const m of html.matchAll(META)) {
    const value = m[1].replace(/\s+/g, ' ').trim();
    if (/og:title/i.test(m[0]) && value) return { title: value.slice(0, 140), description };
    if (!description && /description/i.test(m[0])) description = value.slice(0, 280);
  }
  return { title, description };
}

/**
 * @param {string} raw
 * @param {{ lookupImpl?: Function, fetchImpl?: Function, now?: number }} [opts]
 */
export async function fetchPreview(raw, { lookupImpl = lookup, fetchImpl = globalThis.fetch } = {}) {
  let url;
  try { url = new URL(String(raw)); } catch { throw Object.assign(new Error('That link is not a web address.'), { status: 400 }); }
  if (url.protocol !== 'https:' || url.username || url.password) throw Object.assign(new Error('Link previews are https only.'), { status: 400 });
  if (!hostAllowed(url.hostname)) throw Object.assign(new Error('That address is not previewed.'), { status: 400 });
  const ip = await resolvePublic(url.hostname, lookupImpl).catch(() => null);
  if (!ip) throw Object.assign(new Error('That address is not previewed.'), { status: 400 });
  const res = await fetchImpl(url, { redirect: 'manual', headers: { accept: 'text/html' }, signal: AbortSignal.timeout(4000) });
  if (res.status >= 300 && res.status < 400) throw Object.assign(new Error('Redirects are not previewed.'), { status: 400 });
  if (!res.ok) throw Object.assign(new Error('That page did not answer.'), { status: 502 });
  const html = await res.text();
  const { title, description } = textOf(html.slice(0, 65536));
  if (!title) throw Object.assign(new Error('That page has no title.'), { status: 422 });
  return { title, ...(description ? { description } : {}), site: url.hostname };
}
