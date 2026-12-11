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
  // the clock was set back by more than the wait: the last post looks to be from the future, and
  // waiting for the clock to pass it would block this member for as long as the clock was off
  if (lastAt - now > s * 1000) return true;
  return now - lastAt >= s * 1000;
}

export function cleanSlow(n) {
  // a number or digits only: Number(null), Number('') and Number([]) are 0, which would switch slow mode off
  const s = typeof n === 'number' ? n : typeof n === 'string' && /^[0-9]{1,5}$/.test(n) ? Number(n) : NaN;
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

/** A recording signal uses the same freshness window as typing, and is not a typing signal. */
export function activityLabel(kind) {
  if (kind === 'recording') return 'recording a voice message…';
  if (kind === 'typing') return 'typing…';
  return '';
}
