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
const HANDLE_MAX = 64;
const REASON_MAX = 200;
const SUSPEND_DAYS_MAX = 3650;
// the app says it is online every minute (background tabs may run late); silence this long means it isn't
const ONLINE_FOR = 3 * 60_000;

export function createSocial({ store, now = () => Date.now() }) {
  const db = store.db;
  db.exec(`
CREATE TABLE IF NOT EXISTS reports (id TEXT PRIMARY KEY, at INTEGER NOT NULL, reporter TEXT NOT NULL, target TEXT NOT NULL, category TEXT NOT NULL, note TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS reports_by_reporter ON reports (reporter, at);
CREATE TABLE IF NOT EXISTS presence (handle TEXT PRIMARY KEY, visibility TEXT NOT NULL, at INTEGER NOT NULL, state TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS suspensions (handle TEXT PRIMARY KEY, at INTEGER NOT NULL, until INTEGER, reason TEXT NOT NULL, report TEXT);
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
    // a closed app or a lost connection sends no "offline": an old "online" is only a last-seen time
    const state = row.state === 'online' && now() - row.at < ONLINE_FOR ? 'online' : 'offline';
    return { handle, visible: true, at: row.at, state };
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

  /**
   * Operator suspension: the account can't sign in until it is lifted or `days` run out (no
   * `days` means until lifted). Suspending again replaces the earlier term. `report` links the
   * report that led to it and, if that report is still open, closes it as actioned.
   */
  function suspend(handle, { reason = '', days, report: reportId } = {}) {
    if (typeof handle !== 'string' || !handle || handle.length > HANDLE_MAX) throw Object.assign(new Error('handle: an address'), { status: 400 });
    let until = null;
    if (days !== undefined && days !== null && days !== '') {
      const d = Number(days);
      if (!(d > 0 && d <= SUSPEND_DAYS_MAX)) throw Object.assign(new Error(`days: 1 to ${SUSPEND_DAYS_MAX}, or leave out for until lifted`), { status: 400 });
      until = now() + Math.round(d * DAY_MS);
    }
    if (reportId !== undefined && reportId !== null && (typeof reportId !== 'string' || !REPORT_ID_RE.test(reportId))) throw Object.assign(new Error('report: a report id'), { status: 400 });
    if (reportId) {
      const r = q('SELECT target FROM reports WHERE id = ?').get(reportId);
      if (!r) throw Object.assign(new Error('no such report'), { status: 404 });
      if (r.target !== handle) throw Object.assign(new Error('that report is about another account'), { status: 400 });
    }
    const t = now();
    const why = String(reason ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, REASON_MAX);
    q('INSERT INTO suspensions (handle, at, until, reason, report) VALUES (?, ?, ?, ?, ?) ON CONFLICT (handle) DO UPDATE SET at = excluded.at, until = excluded.until, reason = excluded.reason, report = excluded.report')
      .run(handle, t, until, why, reportId || null);
    if (reportId) q('UPDATE reports SET resolved_at = ?, resolution = ? WHERE id = ? AND resolved_at IS NULL').run(t, 'actioned', reportId);
    return { handle, at: t, until, reason: why, report: reportId || null };
  }

  /** Lift a suspension. Lifting one that isn't there is not an error. */
  function unsuspend(handle) {
    if (typeof handle !== 'string' || !handle || handle.length > HANDLE_MAX) throw Object.assign(new Error('handle: an address'), { status: 400 });
    return { handle, lifted: q('DELETE FROM suspensions WHERE handle = ?').run(handle).changes > 0 };
  }

  /** The current suspension, or null. One that ran out is removed on the way. */
  function suspension(handle) {
    if (typeof handle !== 'string' || !handle) return null;
    const row = q('SELECT handle, at, until, reason, report FROM suspensions WHERE handle = ?').get(handle);
    if (!row) return null;
    if (row.until !== null && row.until <= now()) {
      q('DELETE FROM suspensions WHERE handle = ? AND until = ?').run(handle, row.until);
      return null;
    }
    return { ...row };
  }

  /** Active suspensions, newest first. */
  function listSuspensions({ limit = 50 } = {}) {
    const n = Math.min(Math.max(Math.trunc(Number(limit)) || 50, 1), LIST_MAX);
    const t = now();
    q('DELETE FROM suspensions WHERE until IS NOT NULL AND until <= ?').run(t);
    return { suspensions: q('SELECT handle, at, until, reason, report FROM suspensions ORDER BY at DESC, handle LIMIT ?').all(n).map((r) => ({ ...r })) };
  }

  return { report, setPresence, getPresence, listReports, resolveReport, suspend, unsuspend, suspension, listSuspensions };
}
