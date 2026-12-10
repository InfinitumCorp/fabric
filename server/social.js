// Reports and last-seen. A report is a category and a short note, never a message body.
// Last seen is stored only when the person set visibility to everyone. Contacts and nobody
// stay on the devices, inside end-to-end encrypted presence messages.

import { randomBytes } from 'node:crypto';
import { reportOf, privacyOf } from '../shared/parity.js';

const DAY_MS = 24 * 3600_000;
const REPORTS_PER_DAY = 50; // per reporting account

export function createSocial({ store, now = () => Date.now() }) {
  const db = store.db;
  db.exec(`
CREATE TABLE IF NOT EXISTS reports (id TEXT PRIMARY KEY, at INTEGER NOT NULL, reporter TEXT NOT NULL, target TEXT NOT NULL, category TEXT NOT NULL, note TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS reports_by_reporter ON reports (reporter, at);
CREATE TABLE IF NOT EXISTS presence (handle TEXT PRIMARY KEY, visibility TEXT NOT NULL, at INTEGER NOT NULL, state TEXT NOT NULL);
`);
  const q = (sql) => db.prepare(sql);

  function report(me, msg) {
    const row = reportOf({ handle: msg.handle, category: msg.category, note: msg.note });
    if (!row) throw Object.assign(new Error('Say who and pick spam, abuse or other.'), { status: 400 });
    if (row.handle === me) throw Object.assign(new Error('You can’t report yourself.'), { status: 400 });
    const t = now();
    const since = t - DAY_MS;
    // "today" is the last 24 hours up to now: reports stamped ahead (the clock was set back since)
    // would otherwise hold this account at the cap for as long as the clock was off
    if (q('SELECT COUNT(*) AS n FROM reports WHERE reporter = ? AND at > ? AND at <= ?').get(me, since, t).n >= REPORTS_PER_DAY) {
      throw Object.assign(new Error('You’ve sent a lot of reports today. Try again tomorrow.'), { status: 429 });
    }
    const again = q('SELECT id FROM reports WHERE reporter = ? AND target = ? AND category = ? AND at > ? AND at <= ?').get(me, row.handle, row.category, since, t);
    if (again) return { id: again.id }; // already reported today: one row is enough
    const id = randomBytes(12).toString('base64url');
    q('INSERT INTO reports (id, at, reporter, target, category, note) VALUES (?, ?, ?, ?, ?, ?)').run(id, t, me, row.handle, row.category, row.note);
    return { id };
  }

  function setPresence(me, msg) {
    const visibility = privacyOf(msg.visibility);
    const state = msg.state === 'offline' ? 'offline' : 'online';
    if (visibility !== 'everyone') {
      q('DELETE FROM presence WHERE handle = ?').run(me);
      return { visibility, public: false };
    }
    q('INSERT INTO presence (handle, visibility, at, state) VALUES (?, ?, ?, ?) ON CONFLICT (handle) DO UPDATE SET visibility = excluded.visibility, at = excluded.at, state = excluded.state')
      .run(me, visibility, now(), state);
    return { visibility, public: true };
  }

  function getPresence(handle) {
    const row = q('SELECT at, state FROM presence WHERE handle = ? AND visibility = ?').get(String(handle), 'everyone');
    if (!row) return { handle, visible: false };
    return { handle, visible: true, at: row.at, state: row.state };
  }

  return { report, setPresence, getPresence };
}
