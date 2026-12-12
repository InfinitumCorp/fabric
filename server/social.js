// Reports and last-seen. A report is a category and a short note, never a message body.
// Last seen is stored only when the person set visibility to everyone. Contacts and nobody
// stay on the devices, inside end-to-end encrypted presence messages.

import { randomBytes } from 'node:crypto';
import { reportOf, privacyOf } from '../shared/parity.js';

const DAY_MS = 24 * 3600_000;
const REPORTS_PER_DAY = 50; // per reporting account
const RESOLUTIONS = new Set(['dismissed', 'actioned']);
const REPORT_ID_RE = /^[A-Za-z0-9_-]{16}$/;
const LIST_MAX = 200;

export function createSocial({ store, now = () => Date.now() }) {
  const db = store.db;
  db.exec(`
CREATE TABLE IF NOT EXISTS reports (id TEXT PRIMARY KEY, at INTEGER NOT NULL, reporter TEXT NOT NULL, target TEXT NOT NULL, category TEXT NOT NULL, note TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS reports_by_reporter ON reports (reporter, at);
CREATE TABLE IF NOT EXISTS presence (handle TEXT PRIMARY KEY, visibility TEXT NOT NULL, at INTEGER NOT NULL, state TEXT NOT NULL);
`);
  // older databases predate the operator review columns
  const cols = new Set(db.prepare('PRAGMA table_info(reports)').all().map((c) => c.name));
  if (!cols.has('resolved_at')) db.exec('ALTER TABLE reports ADD COLUMN resolved_at INTEGER');
  if (!cols.has('resolution')) db.exec('ALTER TABLE reports ADD COLUMN resolution TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS reports_open ON reports (resolved_at, at)');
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
    // already reported today and still waiting for review: one row is enough. Once the operator
    // has dealt with it, a new report is a new incident and gets its own row.
    const again = q('SELECT id FROM reports WHERE reporter = ? AND target = ? AND category = ? AND at > ? AND at <= ? AND resolved_at IS NULL').get(me, row.handle, row.category, since, t);
    if (again) return { id: again.id };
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

  /**
   * Operator review queue. Newest first; open only unless `all` is set. `target` narrows to one
   * account. Reporter handles are included because the operator needs them to spot report abuse.
   */
  function listReports({ all = false, target, limit = 50, before } = {}) {
    const n = Math.min(Math.max(Math.trunc(Number(limit)) || 50, 1), LIST_MAX);
    const where = [];
    const args = [];
    if (!all) where.push('resolved_at IS NULL');
    if (target !== undefined && target !== null && target !== '') { where.push('target = ?'); args.push(String(target).slice(0, 64)); }
    const b = Number(before);
    if (before !== undefined && before !== null && before !== '' && Number.isFinite(b)) { where.push('at < ?'); args.push(b); }
    const sql = `SELECT id, at, reporter, target, category, note, resolved_at AS resolvedAt, resolution FROM reports${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY at DESC, id LIMIT ?`;
    const reports = q(sql).all(...args, n).map((r) => ({ ...r }));
    const open = q('SELECT COUNT(*) AS n FROM reports WHERE resolved_at IS NULL').get().n;
    return { reports, open };
  }

  /** Close a report as dismissed or actioned. Resolving twice keeps the first outcome. */
  function resolveReport(id, resolution) {
    if (typeof id !== 'string' || !REPORT_ID_RE.test(id)) throw Object.assign(new Error('id: a report id'), { status: 400 });
    if (!RESOLUTIONS.has(resolution)) throw Object.assign(new Error('resolution: dismissed or actioned'), { status: 400 });
    const row = q('SELECT resolved_at, resolution FROM reports WHERE id = ?').get(id);
    if (!row) throw Object.assign(new Error('no such report'), { status: 404 });
    if (row.resolved_at !== null) return { id, resolvedAt: row.resolved_at, resolution: row.resolution, already: true };
    const t = now();
    q('UPDATE reports SET resolved_at = ?, resolution = ? WHERE id = ? AND resolved_at IS NULL').run(t, resolution, id);
    return { id, resolvedAt: t, resolution };
  }

  return { report, setPresence, getPresence, listReports, resolveReport };
}
