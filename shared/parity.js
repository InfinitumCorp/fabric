// Rules for the messenger features that sit on top of the existing chats, spaces and phone lookup.
// Pure checks. The page and the relay both use them.

import { isValidHandle } from './crypto.js';
import { freshTyping } from './chat.js';

export const LIVE_MS = 8 * 3600e3;
export const SLOW_MAX = 3600;
export const PRIVACY = ['everyone', 'contacts', 'nobody'];
export const REPORTS = ['spam', 'abuse', 'other'];
export const COMMUNITY_ID_RE = /^c[A-Za-z0-9_-]{8,32}$/;

const clip = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, n);

/** A live pin is still moving when its until-time is ahead. */
export function liveOpen(loc, now = Date.now()) {
  return Boolean(loc?.live && Number(loc.until) > now);
}

/** Members wait `seconds` between posts. Owners and admins do not. */
export function slowAllows(lastAt, now, seconds, staff) {
  const s = Number(seconds) || 0;
  if (!(s > 0) || staff) return true;
  if (!Number.isFinite(lastAt)) return true;
  return now - lastAt >= s * 1000;
}

export function cleanSlow(n) {
  const s = Number(n);
  if (!Number.isInteger(s) || s < 0 || s > SLOW_MAX) return null;
  return s;
}

export function privacyOf(s) {
  return PRIVACY.includes(s) ? s : 'contacts';
}

/** Whether this device may tell `who` that we are online. `who` is 'contact' or 'stranger'. */
export function mayRevealPresence(setting, who) {
  const mode = privacyOf(setting);
  if (mode === 'nobody') return false;
  if (mode === 'everyone') return true;
  return who === 'contact';
}

export function presenceOf(p) {
  if (!p || (p.state !== 'online' && p.state !== 'offline')) return null;
  const at = Number(p.at);
  if (!Number.isFinite(at)) return null;
  return { state: p.state, at: Math.round(at) };
}

export const freshRecording = freshTyping;

export function reportOf({ handle, category, note } = {}) {
  if (!isValidHandle(handle)) return null;
  if (!REPORTS.includes(category)) return null;
  return { handle, category, note: clip(note, 500) };
}

export function communityName(s) {
  const name = clip(s, 64);
  return name || null;
}

const E164 = /^\+[1-9]\d{6,14}$/;
/** Numbers a person typed or picked, cleaned, at most 30, duplicates dropped. */
export function numberList(text) {
  const out = [];
  const seen = new Set();
  for (const part of String(text || '').split(/[,;\n]+/)) {
    const digits = part.replace(/\D/g, '');
    const n = digits ? `+${digits}` : '';
    if (!E164.test(n) || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
    if (out.length >= 30) break;
  }
  return out;
}

// ---------- contact matching ----------
// "From my contacts" in Find people by number. The contact book is read on the device; names never
// leave it, and numbers go out only blinded (shared/numberlookup.js), in batches the relay accepts.

/** The relay lets an account look up 200 numbers a day (server/links.js), so a book is cut there. */
export const CONTACT_MATCH_MAX = 200;
const COUNTRY_RE = /^\+[1-9]\d{0,2}$/;

/**
 * One number as written in a contact book, in E.164, or null. International forms (+, 00, and 011
 * from North America) are taken as written; national ones get `defaultCountry`, the trunk prefix
 * dropped (0, or 8 in +7). Under +1 a national number must have 10 digits, so a foreign number
 * saved without its country code is left out rather than guessed at.
 */
export function contactNumber(raw, defaultCountry = '+1') {
  const s = String(raw ?? '').replace(/\(0\)/g, '').trim();
  if (!s || /[*#]/.test(s)) return null;
  const digits = s.replace(/\D/g, '');
  let n = null;
  if (s.startsWith('+')) n = `+${digits}`;
  else if (digits.startsWith('00')) n = `+${digits.slice(2)}`;
  else if (defaultCountry === '+1' && digits.startsWith('011')) n = `+${digits.slice(3)}`;
  else if (!COUNTRY_RE.test(String(defaultCountry))) return null;
  else if (defaultCountry === '+1') {
    if (digits.length === 10) n = `+1${digits}`;
    else if (digits.length === 11 && digits.startsWith('1')) n = `+${digits}`;
  } else {
    let national = digits;
    if (defaultCountry === '+7' && national.length === 11 && national.startsWith('8')) national = national.slice(1);
    else if (national.startsWith('0')) national = national.slice(1);
    if (national.length >= 6) n = `${defaultCountry}${national}`;
  }
  return n && E164.test(n) ? n : null;
}

/**
 * A picked contact book ([{ name, tel }], each a string or a list, as the Contact Picker API and the
 * Android shell give it) as [{ number, name }]: valid numbers only, each once (the first name wins),
 * at most CONTACT_MATCH_MAX.
 */
export function contactNumbers(contacts, defaultCountry = '+1') {
  const out = [];
  const seen = new Set();
  const list = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);
  for (const c of Array.isArray(contacts) ? contacts : []) {
    if (!c || typeof c !== 'object') continue;
    const name = clip(list(c.name).find((x) => clip(x, 64)) ?? '', 64);
    for (const tel of list(c.tel)) {
      const number = contactNumber(tel, defaultCountry);
      if (!number || seen.has(number)) continue;
      seen.add(number);
      out.push({ number, name });
      if (out.length >= CONTACT_MATCH_MAX) return out;
    }
  }
  return out;
}

/** `items` in runs of at most `size`. */
export function chunks(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** A recording signal uses the same freshness window as typing, and is not a typing signal. */
export function activityLabel(kind) {
  if (kind === 'recording') return 'recording a voice message…';
  if (kind === 'typing') return 'typing…';
  return '';
}
