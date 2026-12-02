// Buyer side of the data economy: licensed buyers get daily totals across the accounts that opted
// in to a purpose, never anything about one account.
//
// Off unless FABRIC_DATA_SALES=1. Then, for each finished UTC day (before the raw per-day counts
// are pruned two days later), the relay makes one release per purpose and keeps only that:
//   - each account's count for the day is clipped to FABRIC_DATA_CLIP (default 50), so one
//     account moves a total by at most that much;
//   - both numbers get Laplace noise for epsilon-differential privacy (FABRIC_DATA_EPSILON per
//     day and purpose, default 1, split evenly between the two numbers);
//   - a day with fewer than FABRIC_DATA_K contributors after noise (default 20) is suppressed
//     (k-anonymity: small groups are never released).
// Each day is noised once and stored, so asking again returns the same numbers: averaging many
// answers can't strip the noise. Accounts that withdrew consent before the release are left out.
//
// FABRIC_DATA_BREAKDOWN=platform also releases each day split by the app the counts came from
// (web, android, desktop, ios), under the same daily budget: the totals and the breakdown get half
// of FABRIC_DATA_EPSILON each, and each account is filed under one app per day (the one it counted
// most on), so the cells are disjoint and together cost only that half (parallel composition).
// Every cell is suppressed under k on its own. Buyers ask for it with by=platform.
//
// Buyers are added by the operator with a licence reference, the purposes they may buy and an
// end date; each gets a token shown once (only its hash is kept). Every download is recorded in
// the hash-chained ledger (buyer, licence, purpose, days), so releases can be audited.

import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { PURPOSES } from '../shared/economy.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS data_releases (purpose TEXT NOT NULL, day TEXT NOT NULL, contributors INTEGER, events INTEGER,
  suppressed INTEGER NOT NULL, epsilon REAL NOT NULL, k INTEGER NOT NULL, clip INTEGER NOT NULL, made_at INTEGER NOT NULL, PRIMARY KEY (purpose, day));
CREATE TABLE IF NOT EXISTS data_release_cells (purpose TEXT NOT NULL, day TEXT NOT NULL, cell TEXT NOT NULL, contributors INTEGER, events INTEGER,
  suppressed INTEGER NOT NULL, epsilon REAL NOT NULL, k INTEGER NOT NULL, clip INTEGER NOT NULL, made_at INTEGER NOT NULL, PRIMARY KEY (purpose, day, cell));
CREATE TABLE IF NOT EXISTS data_buyers (id TEXT PRIMARY KEY, name TEXT NOT NULL, licence TEXT NOT NULL, purposes TEXT NOT NULL,
  token_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
`;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;
const MAX_DAYS = 366;
const utcDay = (t) => new Date(t).toISOString().slice(0, 10);
const sha = (s) => createHash('sha256').update(s).digest('hex');

/** The apps a count can come from. */
export const PLATFORMS = ['web', 'android', 'desktop', 'ios'];

/** Which app a connection is, from its User-Agent (the shells add FabricAndroid/, FabricDesktop/ or FabriciOS/). */
export function platformOf(userAgent) {
  const ua = String(userAgent || '');
  if (/\bFabricAndroid\//.test(ua)) return 'android';
  if (/\bFabricDesktop\//.test(ua)) return 'desktop';
  if (/\bFabriciOS\//.test(ua)) return 'ios';
  return 'web';
}

export function dataSalesFromEnv(env = process.env) {
  if (env.FABRIC_DATA_SALES !== '1') return null;
  const num = (v, d) => (v === undefined || v === '' ? d : Number(v));
  const k = num(env.FABRIC_DATA_K, 20), epsilon = num(env.FABRIC_DATA_EPSILON, 1), clip = num(env.FABRIC_DATA_CLIP, 50);
  if (!Number.isInteger(k) || k < 2) throw new Error('FABRIC_DATA_K must be a whole number, 2 or more');
  if (!(epsilon > 0 && epsilon <= 10)) throw new Error('FABRIC_DATA_EPSILON must be above 0 and at most 10');
  if (!Number.isInteger(clip) || clip < 1) throw new Error('FABRIC_DATA_CLIP must be a positive whole number');
  const by = env.FABRIC_DATA_BREAKDOWN || '';
  if (by && by !== 'platform') throw new Error('FABRIC_DATA_BREAKDOWN: platform, or leave it unset');
  return by ? { k, epsilon, clip, breakdown: by } : { k, epsilon, clip };
}

/** Laplace(0, b) from a uniform in (-1/2, 1/2), drawn from the system's CSPRNG. */
export function laplace(b, rand = () => (randomBytes(6).readUIntBE(0, 6) + 0.5) / 2 ** 48) {
  const u = rand() - 0.5;
  return -b * Math.sign(u) * Math.log(1 - 2 * Math.abs(u));
}

/**
 * One day's release for one purpose. `counts` are the accounts' counts that day (consenting only).
 * Contributors change by at most 1 per account, events by at most `clip`: each gets epsilon/2.
 */
export function releaseOf(counts, { k, epsilon, clip }, noise = laplace) {
  const clipped = counts.map((n) => Math.min(Math.max(0, n), clip)).filter((n) => n > 0);
  const contributors = Math.max(0, Math.round(clipped.length + noise(1 / (epsilon / 2))));
  const events = Math.max(0, Math.round(clipped.reduce((a, b) => a + b, 0) + noise(clip / (epsilon / 2))));
  if (contributors < k) return { contributors: null, events: null, suppressed: true };
  return { contributors, events, suppressed: false };
}

export function createDataSales({ store, cfg, log = () => {}, now = () => Date.now(), noise = laplace }) {
  const db = store.db;
  db.exec(SCHEMA);
  const q = (sql) => db.prepare(sql);

  // with a breakdown, totals and cells share the day's budget half and half
  const part = cfg.breakdown ? { ...cfg, epsilon: cfg.epsilon / 2 } : cfg;

  /** Make the releases for finished days whose raw counts are still kept (yesterday and the day before). */
  function releaseFinishedDays() {
    const t = now();
    let made = 0;
    for (const day of [utcDay(t - 86_400_000), utcDay(t - 2 * 86_400_000)]) {
      for (const purpose of Object.keys(PURPOSES)) {
        const consents = (h) => Boolean(store.getConsent(h)?.[purpose]);
        if (!q('SELECT 1 FROM data_releases WHERE purpose = ? AND day = ?').get(purpose, day)) {
          const rows = q('SELECT handle, n FROM daily WHERE purpose = ? AND day = ?').all(purpose, day);
          const r = releaseOf(rows.filter((x) => consents(x.handle)).map((x) => x.n), part, noise);
          // OR IGNORE: another relay process on the same database may have just made this one
          made += q('INSERT OR IGNORE INTO data_releases (purpose, day, contributors, events, suppressed, epsilon, k, clip, made_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
            .run(purpose, day, r.contributors, r.events, r.suppressed ? 1 : 0, part.epsilon, cfg.k, cfg.clip, t).changes;
        }
        if (cfg.breakdown && !q('SELECT 1 FROM data_release_cells WHERE purpose = ? AND day = ?').get(purpose, day)) {
          made += releaseCells(purpose, day, consents, t);
        }
      }
    }
    if (made) log(`[data] ${made} daily releases made`);
    return made;
  }

  /** One account, one cell: the app it counted most on that day, with its whole count for the day. */
  function releaseCells(purpose, day, consents, t) {
    const rows = q('SELECT handle, platform, n FROM daily_platform WHERE purpose = ? AND day = ?').all(purpose, day);
    const best = new Map(); // handle -> { platform, n, total }
    for (const r of rows) {
      if (!PLATFORMS.includes(r.platform) || !consents(r.handle)) continue;
      const b = best.get(r.handle);
      if (!b) best.set(r.handle, { platform: r.platform, n: r.n, total: r.n });
      else {
        b.total += r.n;
        if (r.n > b.n || (r.n === b.n && r.platform < b.platform)) Object.assign(b, { platform: r.platform, n: r.n });
      }
    }
    let made = 0;
    for (const cell of PLATFORMS) {
      const counts = [...best.values()].filter((b) => b.platform === cell).map((b) => b.total);
      const r = releaseOf(counts, part, noise);
      made += q('INSERT OR IGNORE INTO data_release_cells (purpose, day, cell, contributors, events, suppressed, epsilon, k, clip, made_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(purpose, day, cell, r.contributors, r.events, r.suppressed ? 1 : 0, part.epsilon, cfg.k, cfg.clip, t).changes;
    }
    return made;
  }

  function addBuyer({ id, name, licence, purposes, expiresAt }) {
    if (!ID_RE.test(String(id))) throw Object.assign(new Error('id: 2-40 lowercase letters, digits, - or _'), { status: 400 });
    if (typeof name !== 'string' || !name.trim() || name.length > 120) throw Object.assign(new Error('name: 1-120 characters'), { status: 400 });
    if (typeof licence !== 'string' || !licence.trim() || licence.length > 200) throw Object.assign(new Error('licence: the signed licence reference, 1-200 characters'), { status: 400 });
    if (!Array.isArray(purposes) || !purposes.length || purposes.some((p) => !PURPOSES[p])) throw Object.assign(new Error(`purposes: some of ${Object.keys(PURPOSES).join(', ')}`), { status: 400 });
    if (!(Number.isFinite(expiresAt) && expiresAt > now())) throw Object.assign(new Error('expiresAt: epoch milliseconds in the future'), { status: 400 });
    const token = `fdb_${randomBytes(24).toString('base64url')}`;
    q(`INSERT INTO data_buyers (id, name, licence, purposes, token_hash, expires_at, revoked, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, licence = excluded.licence, purposes = excluded.purposes,
         token_hash = excluded.token_hash, expires_at = excluded.expires_at, revoked = 0`)
      .run(id, name.trim(), licence.trim(), JSON.stringify([...new Set(purposes)]), sha(token), expiresAt, now());
    store.appendLedger({ kind: 'data_buyer', buyer: id, licence: licence.trim(), purposes: [...new Set(purposes)], expiresAt });
    return { id, token }; // the token is shown here only
  }

  function revokeBuyer(id) {
    const n = q('UPDATE data_buyers SET revoked = 1 WHERE id = ?').run(String(id)).changes;
    if (n) store.appendLedger({ kind: 'data_buyer_revoked', buyer: String(id) });
    return Boolean(n);
  }

  const buyers = () => q('SELECT id, name, licence, purposes, expires_at AS expiresAt, revoked, created_at AS createdAt FROM data_buyers ORDER BY id').all()
    .map((b) => ({ ...b, purposes: JSON.parse(b.purposes), revoked: Boolean(b.revoked), active: !b.revoked && b.expiresAt > now() }));

  function buyerOf(authHeader) {
    const m = /^Bearer (fdb_[A-Za-z0-9_-]{32})$/.exec(String(authHeader || ''));
    if (!m) return null;
    const h = Buffer.from(sha(m[1]));
    const row = q('SELECT * FROM data_buyers WHERE token_hash = ?').get(sha(m[1]));
    if (!row || !timingSafeEqual(Buffer.from(row.token_hash), h)) return null;
    return row;
  }

  /** A licensed buyer's download: released days in a range, recorded in the ledger. */
  function aggregate(authHeader, { purpose, from, to, by }) {
    const b = buyerOf(authHeader);
    if (!b) return { status: 401, body: { error: 'buyer token unknown' } };
    if (b.revoked || b.expires_at <= now()) return { status: 403, body: { error: 'licence revoked or expired' } };
    if (!PURPOSES[purpose]) return { status: 400, body: { error: `purpose: one of ${Object.keys(PURPOSES).join(', ')}` } };
    if (!JSON.parse(b.purposes).includes(purpose)) return { status: 403, body: { error: 'not licensed for this purpose' } };
    if (!DAY_RE.test(String(from)) || !DAY_RE.test(String(to)) || from > to) return { status: 400, body: { error: 'from and to: YYYY-MM-DD, from first' } };
    if ((Date.parse(to) - Date.parse(from)) / 86_400_000 >= MAX_DAYS) return { status: 400, body: { error: `at most ${MAX_DAYS} days at a time` } };
    if (by != null && by !== '' && (by !== 'platform' || !cfg.breakdown)) return { status: 400, body: { error: cfg.breakdown ? 'by: platform, or leave it out' : 'this relay releases totals only' } };
    if (by === 'platform') return cellsFor(b, purpose, from, to);
    const rows = q('SELECT day, contributors, events, suppressed, epsilon, k, clip FROM data_releases WHERE purpose = ? AND day >= ? AND day <= ? ORDER BY day')
      .all(purpose, from, to);
    const days = rows.map((r) => (r.suppressed ? { day: r.day, suppressed: true } : { day: r.day, contributors: r.contributors, events: r.events }));
    store.appendLedger({ kind: 'data_release', buyer: b.id, licence: b.licence, purpose, from, to, days: rows.length });
    const method = rows.length ? { epsilon: rows[0].epsilon, k: rows[0].k, clip: rows[0].clip } : { epsilon: part.epsilon, k: cfg.k, clip: cfg.clip };
    return {
      status: 200,
      body: {
        purpose, from, to, days,
        method: { ...method, noise: 'Laplace, per day; contributors and events get epsilon/2 each', suppression: 'days with fewer than k contributors after noise' },
      },
    };
  }

  function cellsFor(b, purpose, from, to) {
    const rows = q('SELECT day, cell, contributors, events, suppressed, epsilon, k, clip FROM data_release_cells WHERE purpose = ? AND day >= ? AND day <= ? ORDER BY day, cell')
      .all(purpose, from, to);
    const byDay = new Map();
    for (const r of rows) {
      if (!byDay.has(r.day)) byDay.set(r.day, { day: r.day, platforms: {} });
      byDay.get(r.day).platforms[r.cell] = r.suppressed ? { suppressed: true } : { contributors: r.contributors, events: r.events };
    }
    store.appendLedger({ kind: 'data_release', buyer: b.id, licence: b.licence, purpose, from, to, by: 'platform', days: byDay.size });
    const m = rows[0] || { ...part };
    return {
      status: 200,
      body: {
        purpose, from, to, by: 'platform', days: [...byDay.values()],
        method: {
          epsilon: m.epsilon, k: m.k, clip: m.clip,
          noise: 'Laplace, per day and app; contributors and events get epsilon/2 each',
          cells: 'each account is counted under the one app it used most that day',
          suppression: 'each app with fewer than k contributors after noise',
        },
      },
    };
  }

  return { releaseFinishedDays, addBuyer, revokeBuyer, buyers, aggregate };
}
