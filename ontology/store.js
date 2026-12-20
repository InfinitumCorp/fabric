// FABRIC ontology instance store: SQLite (node:sqlite), same engine and journal settings as
// server/store.js. Holds the registry definitions plus object and link instances.
// Every write is validated against the registry; link writes enforce endpoint existence,
// endpoint types and cardinality inside one IMMEDIATE transaction, so two writers cannot
// both squeeze past a one-to-* limit.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OntologyRegistry, OntologyError } from './registry.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ont_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ont_objects (
  type TEXT NOT NULL, pk TEXT NOT NULL, body TEXT NOT NULL, rev INTEGER NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (type, pk));
CREATE TABLE IF NOT EXISTS ont_links (
  link TEXT NOT NULL, src TEXT NOT NULL, dst TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (link, src, dst));
CREATE INDEX IF NOT EXISTS ont_links_dst ON ont_links (link, dst);
`;

const OPS = new Set(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'contains', 'exists']);
const SQL_OP = { eq: '=', ne: '!=', gt: '>', gte: '>=', lt: '<', lte: '<=' };
const MAX_LIMIT = 1000;

const sqlValue = (v) => (typeof v === 'boolean' ? (v ? 1 : 0) : v);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function openOntologyStore(file = null, { registry = null, now = () => Date.now() } = {}) {
  if (file) fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file || ':memory:');
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);

  const saved = db.prepare('SELECT value FROM ont_meta WHERE key = ?').get('registry');
  let reg = registry;
  if (!reg) reg = saved ? OntologyRegistry.fromJSON(JSON.parse(saved.value), { now }) : new OntologyRegistry({ now });

  const q = {
    putMeta: db.prepare('INSERT INTO ont_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
    getObj: db.prepare('SELECT body, rev, created_at, updated_at FROM ont_objects WHERE type = ? AND pk = ?'),
    insObj: db.prepare('INSERT INTO ont_objects (type, pk, body, rev, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)'),
    updObj: db.prepare('UPDATE ont_objects SET body = ?, rev = rev + 1, updated_at = ? WHERE type = ? AND pk = ?'),
    delObj: db.prepare('DELETE FROM ont_objects WHERE type = ? AND pk = ?'),
    countType: db.prepare('SELECT COUNT(*) AS n FROM ont_objects WHERE type = ?'),
    outCount: db.prepare('SELECT COUNT(*) AS n FROM ont_links WHERE link = ? AND src = ?'),
    inCount: db.prepare('SELECT COUNT(*) AS n FROM ont_links WHERE link = ? AND dst = ?'),
    hasLink: db.prepare('SELECT 1 AS x FROM ont_links WHERE link = ? AND src = ? AND dst = ?'),
    insLink: db.prepare('INSERT INTO ont_links (link, src, dst, created_at) VALUES (?, ?, ?, ?)'),
    delLink: db.prepare('DELETE FROM ont_links WHERE link = ? AND src = ? AND dst = ?'),
    outLinks: db.prepare('SELECT dst AS pk, created_at FROM ont_links WHERE link = ? AND src = ? ORDER BY dst'),
    inLinks: db.prepare('SELECT src AS pk, created_at FROM ont_links WHERE link = ? AND dst = ? ORDER BY src'),
    delOut: db.prepare('DELETE FROM ont_links WHERE link = ? AND src = ?'),
    delIn: db.prepare('DELETE FROM ont_links WHERE link = ? AND dst = ?'),
  };

  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
  };

  const typeOf = (apiName) => {
    const t = reg.objectTypes.get(apiName);
    if (!t) throw new OntologyError(`unknown object type ${apiName}`);
    return t;
  };
  const keyOf = (t, pk) => {
    const spec = t.properties[t.primaryKey];
    if (spec.type === 'integer' ? !Number.isSafeInteger(pk) : typeof pk !== 'string' || !pk) {
      throw new OntologyError(`${t.apiName} primary key ${t.primaryKey} must be a ${spec.type}`);
    }
    return String(pk);
  };
  const row = (r) => (r ? { ...JSON.parse(r.body), _rev: r.rev, _createdAt: r.created_at, _updatedAt: r.updated_at } : null);
  const strip = (o) => { const out = {}; for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null) out[k] = v; return out; };

  // Turns { prop: value | [values] | { op: value } } into SQL over json_extract, every value bound.
  function whereSql(t, where) {
    const parts = [];
    const args = [];
    if (where === undefined || where === null) return { sql: '', args };
    if (!isPlain(where)) throw new OntologyError('where must be an object');
    for (const [prop, cond] of Object.entries(where)) {
      const spec = t.properties[prop];
      if (!spec) throw new OntologyError(`${t.apiName} has no property ${prop}`);
      const col = 'json_extract(body, ?)';
      const jpath = `$.${prop}`;
      const conds = isPlain(cond) ? cond : Array.isArray(cond) ? { in: cond } : { eq: cond };
      for (const [op, v] of Object.entries(conds)) {
        if (!OPS.has(op)) throw new OntologyError(`unknown operator ${op} on ${prop}`);
        if (op === 'exists') { parts.push(`${col} IS ${v ? 'NOT ' : ''}NULL`); args.push(jpath); continue; }
        if (op === 'in') {
          if (!Array.isArray(v) || !v.length) throw new OntologyError(`${prop}.in needs a non-empty array`);
          parts.push(`${col} IN (${v.map(() => '?').join(', ')})`);
          args.push(jpath, ...v.map(sqlValue));
          continue;
        }
        if (op === 'contains') {
          if (spec.type !== 'string' || typeof v !== 'string') throw new OntologyError(`${prop}.contains needs a string property and value`);
          parts.push(`instr(lower(${col}), lower(?)) > 0`);
          args.push(jpath, v);
          continue;
        }
        if (v === null || (typeof v === 'object')) throw new OntologyError(`${prop}.${op} needs a scalar value`);
        parts.push(`${col} ${SQL_OP[op]} ?`);
        args.push(jpath, sqlValue(v));
      }
    }
    return { sql: parts.length ? ` AND ${parts.join(' AND ')}` : '', args };
  }

  const api = {
    get registry() { return reg; },
    db,

    // Persists the registry definitions alongside the instances.
    saveRegistry() { q.putMeta.run('registry', JSON.stringify(reg.toJSON())); },

    // Swaps in a new registry (e.g. after a schema change), refusing it if stored rows no longer fit.
    replaceRegistry(next) {
      if (!(next instanceof OntologyRegistry)) throw new OntologyError('replaceRegistry needs an OntologyRegistry');
      const errors = [];
      for (const r of db.prepare('SELECT type, pk, body FROM ont_objects').all()) {
        const v = next.validateObject(r.type, JSON.parse(r.body), { partial: next.objectTypes.get(r.type)?.deprecated != null });
        if (!v.ok) errors.push(`${r.type}/${r.pk}: ${v.errors.join(', ')}`);
      }
      for (const l of db.prepare('SELECT DISTINCT link FROM ont_links').all()) if (!next.linkTypes.has(l.link)) errors.push(`link type ${l.link} still has instances`);
      if (errors.length) throw new OntologyError('stored data does not fit the new registry', errors.slice(0, 50));
      reg = next;
      api.saveRegistry();
    },

    // Creates a new object. Fails if the primary key already exists.
    createObject(type, obj) {
      const t = typeOf(type);
      const body = strip(obj || {});
      reg.assertObject(type, body);
      const pk = keyOf(t, body[t.primaryKey]);
      return tx(() => {
        if (q.getObj.get(type, pk)) throw new OntologyError(`${type} ${pk} already exists`);
        const at = now();
        q.insObj.run(type, pk, JSON.stringify(body), at, at);
        return row(q.getObj.get(type, pk));
      });
    },

    // Merges a patch into an existing object. null clears an optional property.
    // expectedRev gives optimistic concurrency: the write fails if someone else got there first.
    updateObject(type, pk, patch, { expectedRev } = {}) {
      const t = typeOf(type);
      const key = keyOf(t, pk);
      if (!isPlain(patch)) throw new OntologyError('patch must be an object');
      if (t.primaryKey in patch && patch[t.primaryKey] !== pk) throw new OntologyError(`${t.primaryKey} is the primary key and cannot change`);
      reg.assertObject(type, patch, { partial: true });
      return tx(() => {
        const cur = q.getObj.get(type, key);
        if (!cur) throw new OntologyError(`${type} ${key} not found`);
        if (expectedRev !== undefined && cur.rev !== expectedRev) throw new OntologyError(`${type} ${key} is at rev ${cur.rev}, not ${expectedRev}`);
        const merged = strip({ ...JSON.parse(cur.body), ...patch });
        const v = reg.validateObject(type, merged, { partial: Boolean(t.deprecated) });
        if (!v.ok) throw new OntologyError(`invalid ${type}`, v.errors);
        q.updObj.run(JSON.stringify(merged), now(), type, key);
        return row(q.getObj.get(type, key));
      });
    },

    getObject(type, pk) { const t = typeOf(type); return row(q.getObj.get(type, keyOf(t, pk))); },

    // Deletes an object. Refuses while links touch it unless cascade=true, which removes them too.
    deleteObject(type, pk, { cascade = false } = {}) {
      const t = typeOf(type);
      const key = keyOf(t, pk);
      return tx(() => {
        if (!q.getObj.get(type, key)) return false;
        const touching = [];
        for (const l of reg.linkTypes.values()) {
          if (l.source === type && q.outCount.get(l.apiName, key).n) touching.push(l.apiName);
          if (l.target === type && q.inCount.get(l.apiName, key).n) touching.push(l.apiName);
        }
        if (touching.length && !cascade) throw new OntologyError(`${type} ${key} still has links`, touching);
        for (const l of reg.linkTypes.values()) {
          if (l.source === type) q.delOut.run(l.apiName, key);
          if (l.target === type) q.delIn.run(l.apiName, key);
        }
        q.delObj.run(type, key);
        return true;
      });
    },

    // Filtered object search. where: { prop: value | [values] | { eq, ne, gt, gte, lt, lte, in, contains, exists } }.
    findObjects(type, { where, orderBy, desc = false, limit = 100, offset = 0 } = {}) {
      const t = typeOf(type);
      const w = whereSql(t, where);
      let order = 'pk';
      const args = [type, ...w.args];
      if (orderBy !== undefined) {
        if (!t.properties[orderBy]) throw new OntologyError(`${type} has no property ${orderBy}`);
        order = 'json_extract(body, ?)';
        args.push(`$.${orderBy}`);
      }
      const lim = Math.min(Math.max(1, Math.trunc(Number(limit)) || 100), MAX_LIMIT);
      const off = Math.max(0, Math.trunc(Number(offset)) || 0);
      const sql = `SELECT body, rev, created_at, updated_at FROM ont_objects WHERE type = ?${w.sql} ORDER BY ${order} ${desc ? 'DESC' : 'ASC'}, pk ASC LIMIT ? OFFSET ?`;
      return db.prepare(sql).all(...args, lim, off).map(row);
    },

    countObjects(type, { where } = {}) {
      const t = typeOf(type);
      const w = whereSql(t, where);
      return db.prepare(`SELECT COUNT(*) AS n FROM ont_objects WHERE type = ?${w.sql}`).get(type, ...w.args).n;
    },

    // Adds one link instance. Both endpoints must exist; cardinality is checked against stored links.
    link(linkType, sourcePk, targetPk) {
      const l = reg.linkTypes.get(linkType);
      if (!l) throw new OntologyError(`unknown link type ${linkType}`);
      const src = keyOf(typeOf(l.source), sourcePk);
      const dst = keyOf(typeOf(l.target), targetPk);
      return tx(() => {
        if (!q.getObj.get(l.source, src)) throw new OntologyError(`${l.source} ${src} not found`);
        if (!q.getObj.get(l.target, dst)) throw new OntologyError(`${l.target} ${dst} not found`);
        if (q.hasLink.get(linkType, src, dst)) return false;
        const v = reg.validateLink(linkType, l.source, l.target, { fromSource: q.outCount.get(linkType, src).n, toTarget: q.inCount.get(linkType, dst).n });
        if (!v.ok) throw new OntologyError(`cannot link ${src} -${linkType}-> ${dst}`, v.errors);
        q.insLink.run(linkType, src, dst, now());
        return true;
      });
    },

    unlink(linkType, sourcePk, targetPk) {
      const l = reg.linkTypes.get(linkType);
      if (!l) throw new OntologyError(`unknown link type ${linkType}`);
      const r = q.delLink.run(linkType, keyOf(typeOf(l.source), sourcePk), keyOf(typeOf(l.target), targetPk));
      return r.changes > 0;
    },

    // Objects one hop away. direction 'out' follows source->target, 'in' the inverse, 'both' either.
    neighbours(type, pk, { linkType, direction = 'both' } = {}) {
      const t = typeOf(type);
      const key = keyOf(t, pk);
      if (!['out', 'in', 'both'].includes(direction)) throw new OntologyError('direction must be out, in or both');
      if (linkType !== undefined && !reg.linkTypes.has(linkType)) throw new OntologyError(`unknown link type ${linkType}`);
      const out = [];
      for (const l of reg.linkTypes.values()) {
        if (linkType && l.apiName !== linkType) continue;
        if (direction !== 'in' && l.source === type) {
          for (const r of q.outLinks.all(l.apiName, key)) out.push({ linkType: l.apiName, direction: 'out', type: l.target, object: row(q.getObj.get(l.target, r.pk)) });
        }
        if (direction !== 'out' && l.target === type) {
          for (const r of q.inLinks.all(l.apiName, key)) out.push({ linkType: l.apiName, direction: 'in', type: l.source, object: row(q.getObj.get(l.source, r.pk)) });
        }
      }
      return out;
    },

    // Evaluates a governed metric over the stored instances, optionally narrowed by `where`.
    metric(apiName, { where } = {}) {
      const m = reg.metrics.get(apiName);
      if (!m) throw new OntologyError(`unknown metric ${apiName}`);
      const t = typeOf(m.objectType);
      const w = whereSql(t, where);
      const rows = db.prepare(`SELECT body FROM ont_objects WHERE type = ?${w.sql}`).all(m.objectType, ...w.args).map((r) => JSON.parse(r.body));
      return { metric: apiName, unit: m.unit, value: reg.evaluateMetric(apiName, rows), rows: rows.length };
    },

    stats() {
      const objects = {};
      for (const t of reg.objectTypes.keys()) objects[t] = q.countType.get(t).n;
      const links = {};
      for (const r of db.prepare('SELECT link, COUNT(*) AS n FROM ont_links GROUP BY link').all()) links[r.link] = r.n;
      return { objects, links };
    },

    close() { db.close(); },
  };

  if (!saved || registry) api.saveRegistry();
  return api;
}
