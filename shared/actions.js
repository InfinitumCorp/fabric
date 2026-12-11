// Message actions: replies, forwards, edits, deletions and reactions.
//
// All of them travel inside the end-to-end encryption like an ordinary message, so the relay
// learns nothing new. A reply or forward is a text message with extra fields; edit, delete and
// react are `{ kind: 'action', act, target, ... }` payloads that change a message already in the
// thread. Only the author of a message may edit or delete it for everyone; anyone in the chat may
// react, with at most one reaction per person.
//
// v0.20 adds pinned messages (`pin`, anyone in the chat), polls (a text message with a `poll`
// field; `vote` by anyone in the chat, `close` by its author) and disappearing messages (a `ttl`
// field in seconds). Older clients ignore actions and fields they don't know: they see a poll as
// its plain-text fallback, and keep disappearing messages.
//
// v0.21 adds events (an `event` field; `rsvp` by anyone in the chat, `cancel` by its author, see
// shared/events.js) and stickers (an image message with `sticker: true`).
//
// v0.22 adds quiz mode to polls: an optional `quiz` field holding the index of the right option
// (one answer only). Older clients ignore it and show the plain-text fallback, as with any poll.

import { eventOf, applyRsvp } from './events.js';

export const MAX_TEXT = 4000;
export const MAX_QUOTE = 200;
export const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
/** Does the text hold an https link to this host? */
function linksTo(text, site) {
  for (const [u] of String(text).matchAll(/https:\/\/[^\s<>"']+/g)) {
    try { if (new URL(u.replace(/[).,]+$/, '')).hostname.toLowerCase() === String(site || '').toLowerCase()) return true; } catch { /* not a URL */ }
  }
  return false;
}

const ACTS = new Set(['edit', 'delete', 'react', 'pin', 'vote', 'close', 'rsvp', 'cancel']);
export const MAX_POLL_OPTIONS = 10;
export const MAX_POLL_Q = 300;
export const MAX_POLL_OPTION = 100;
/** Disappearing-message timers, in seconds (0 = off). */
export const TTL_CHOICES = [0, 3600, 86400, 7 * 86400, 30 * 86400, 90 * 86400];
export const ttlLabel = (s) => ({ 0: 'Off', 3600: '1 hour', 86400: '1 day', [7 * 86400]: '1 week', [30 * 86400]: '1 month', [90 * 86400]: '90 days' })[s] || 'Off';
export const isTtl = (s) => Number.isInteger(s) && s > 0 && TTL_CHOICES.includes(s);
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

const clip = (s, n) => String(s ?? '').slice(0, n);

/** A reaction is a short emoji-like string: up to 8 code points, no letters, digits or spaces. */
export function isReaction(s) {
  if (typeof s !== 'string' || !s || [...s].length > 8) return false;
  return !/[\p{L}\p{N}\s<>]/u.test(s);
}

/** The quote carried by a reply, built from the message being answered. */
export function quoteOf(m) {
  if (!m || !ID_RE.test(m.id)) return null;
  return { id: m.id, from: String(m.from), text: m.deleted ? '' : clip(m.text, MAX_QUOTE) };
}

/** A received quote, checked and trimmed; null when absent or malformed. */
export function replyOf(payload) {
  const r = payload?.reply;
  if (!r || typeof r !== 'object' || !ID_RE.test(r.id) || typeof r.from !== 'string') return null;
  return { id: r.id, from: clip(r.from, 64), text: clip(r.text, MAX_QUOTE) };
}

/** Fields a text payload may carry besides the text itself. */
export function extrasOf(payload) {
  const out = {};
  const reply = replyOf(payload);
  if (reply) out.reply = reply;
  if (payload?.fwd === true) out.forwarded = true;
  if (payload?.silent === true) out.silent = true; // sent without sound: no alert on arrival
  const poll = pollOf(payload);
  if (poll) out.poll = poll;
  if (isTtl(payload?.ttl)) out.ttl = payload.ttl;
  const event = eventOf(payload);
  if (event) out.event = event;
  if (payload?.sticker === true && payload?.media?.type === 'image') out.sticker = true;
  return out;
}

/** A poll carried by a message, checked and trimmed; null when absent or malformed. */
export function pollOf(payload) {
  const p = payload?.poll;
  if (!p || typeof p !== 'object' || !Array.isArray(p.options)) return null;
  const q = clip(p.q, MAX_POLL_Q).trim();
  const options = p.options.slice(0, MAX_POLL_OPTIONS).map((o) => clip(o, MAX_POLL_OPTION).trim());
  if (!q || options.length < 2 || options.some((o) => !o) || new Set(options).size !== options.length) return null;
  // A quiz is a one-answer poll with a right option (Telegram's quiz mode). multi wins over a
  // stray quiz index; an out-of-range index is dropped so the poll still works.
  const quiz = Number.isInteger(p.quiz) && p.quiz >= 0 && p.quiz < options.length && p.multi !== true ? p.quiz : undefined;
  return { q, options, ...(p.multi === true ? { multi: true } : {}), ...(quiz !== undefined ? { quiz } : {}) };
}

/** The text older clients show for a poll. */
export function pollFallback(poll) {
  return `📊 ${poll.q}\n${poll.options.map((o, i) => `${i + 1}. ${o}`).join('\n')}\n(A ${poll.quiz != null ? 'quiz' : 'poll'}: update FabriC++ to ${poll.quiz != null ? 'answer' : 'vote'}.)`;
}

/** Votes counted for display: { counts: [n per option], voters, mine: [indexes], closed }. */
export function pollSummary(m, me) {
  const counts = (m?.poll?.options || []).map(() => 0);
  let voters = 0;
  for (const choices of Object.values(m?.votes || {})) {
    voters++;
    for (const i of choices) if (i < counts.length) counts[i]++;
  }
  const mine = m?.votes?.[me] || [];
  const closed = Boolean(m?.pollClosed);
  const quiz = Number.isInteger(m?.poll?.quiz) ? m.poll.quiz : null;
  const answered = quiz !== null && mine.length > 0;
  return {
    counts, voters, mine, closed,
    // Quiz extras: null for an ordinary poll. Your own result shows as soon as you answer;
    // the right answer shows for everyone once the quiz ends (as in Telegram).
    quiz,
    quizCorrect: answered ? mine[0] === quiz : null,
    quizRevealed: answered || closed ? quiz : null,
  };
}

/** Disappearing messages whose time is up are removed. Returns the number removed. */
export function expireThread(thread, now = Date.now()) {
  if (!Array.isArray(thread)) return 0;
  let n = 0;
  for (let i = thread.length - 1; i >= 0; i--) {
    const m = thread[i];
    if (!isTtl(m.ttl)) continue;
    // the timer runs from the sender's stamp, but never from later than this device got the message
    // (`got`): a sender whose clock is ahead must not keep a disappearing message here longer
    const ts = Number(m.ts);
    const start = Number.isFinite(m.got) ? (Number.isFinite(ts) ? Math.min(ts, m.got) : m.got) : ts;
    if (!Number.isFinite(start) || start + m.ttl * 1000 <= now) { thread.splice(i, 1); n++; }
  }
  return n;
}

/** Build an action payload. `peer` is set only on copies sent to my own other devices. */
export function actionPayload(act, target, { text, emoji, peer, on, choices, going } = {}) {
  if (!ACTS.has(act) || !ID_RE.test(target)) throw new Error('bad action');
  const p = { kind: 'action', act, target };
  if (act === 'edit') p.text = clip(text, MAX_TEXT);
  if (act === 'react') p.emoji = emoji ? String(emoji) : '';
  if (act === 'pin') p.on = Boolean(on);
  if (act === 'vote') p.choices = Array.isArray(choices) ? choices : [];
  if (act === 'rsvp') p.going = typeof going === 'string' ? going : '';
  if (peer) p.peer = peer;
  return p;
}

/**
 * Apply an action from `actor` to a thread (an array of messages, changed in place).
 * Returns the changed message, or null when the action is invalid, not allowed, or its target
 * isn't here (any of which is ignored silently, like a message that can't be decrypted).
 */
export function applyAction(thread, actor, payload, ts = Date.now()) {
  if (!Array.isArray(thread) || payload?.kind !== 'action' || !ACTS.has(payload.act)) return null;
  const m = thread.find((x) => x.id === payload.target && x.from !== '@system');
  if (!m) return null;
  if (payload.act === 'react') {
    if (m.deleted) return null;
    const e = payload.emoji;
    if (e !== '' && !isReaction(e)) return null;
    m.reactions ??= {};
    if (e === '') delete m.reactions[actor]; else m.reactions[actor] = e;
    if (!Object.keys(m.reactions).length) delete m.reactions;
    return m;
  }
  if (payload.act === 'pin') { // anyone in the chat pins or unpins, for everyone in it
    if (m.deleted) return null;
    if (payload.on === true) m.pinned = ts; else if (payload.on === false) delete m.pinned; else return null;
    return m;
  }
  if (payload.act === 'vote') { // one ballot per person, replaced on each vote; [] takes it back
    if (m.deleted || !m.poll || m.pollClosed || !Array.isArray(payload.choices)) return null;
    const n = m.poll.options.length;
    const c = [...new Set(payload.choices)];
    if (c.some((i) => !Number.isInteger(i) || i < 0 || i >= n) || (!m.poll.multi && c.length > 1)) return null;
    m.votes ??= {};
    if (c.length) m.votes[actor] = c.sort((a, b) => a - b); else delete m.votes[actor];
    if (!Object.keys(m.votes).length) delete m.votes;
    return m;
  }
  if (payload.act === 'rsvp') return applyRsvp(m, actor, payload.going) ? m : null; // one answer per person
  if (m.from !== actor) return null; // only the author edits, deletes, closes a poll or cancels an event for everyone
  if (payload.act === 'cancel') {
    if (m.deleted || !m.event || m.evCancelled) return null;
    m.evCancelled = ts;
    return m;
  }
  if (payload.act === 'close') {
    if (m.deleted || !m.poll || m.pollClosed) return null;
    m.pollClosed = ts;
    return m;
  }
  if (payload.act === 'edit') {
    if (m.deleted) return null;
    const text = clip(payload.text, MAX_TEXT);
    if (!text.trim()) return null;
    m.text = text;
    m.edited = ts;
    delete m.tr; delete m.sentTr; // an old translation no longer matches
    // the link card stays only while the text still links to its site: an edit that took the link
    // out must not keep showing it to everyone
    if (m.preview && !linksTo(text, m.preview.site)) delete m.preview;
    return m;
  }
  // delete for everyone: keep a tombstone so the conversation still reads in order
  m.deleted = ts;
  m.text = '';
  delete m.tr; delete m.sentTr; delete m.reactions; delete m.edited;
  delete m.poll; delete m.votes; delete m.pollClosed; delete m.pinned;
  delete m.event; delete m.rsvp; delete m.evCancelled; delete m.sticker;
  // what the message carried goes too, not just its text: the photo or file, a shared location or
  // contact, the quote it replied to, a voice note's transcript, a link card (shared/wa.js fields)
  delete m.media; delete m.loc; delete m.card; delete m.reply; delete m.transcript; delete m.preview;
  delete m.emoji; delete m.once; delete m.note; delete m.opened;
  return m;
}

/** Reactions grouped for display: [{ emoji, count, mine }], most used first. */
export function reactionSummary(m, me) {
  const by = new Map();
  for (const [who, e] of Object.entries(m?.reactions || {})) {
    const g = by.get(e) || { emoji: e, count: 0, mine: false };
    g.count++;
    if (who === me) g.mine = true;
    by.set(e, g);
  }
  return [...by.values()].sort((a, b) => b.count - a.count);
}
