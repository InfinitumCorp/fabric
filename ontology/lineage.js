// FABRIC ontology lineage and provenance graph (SQLite, node:sqlite).
//
// Nodes are addressed as "<kind>:<name>":
//   source:<system>                 upstream system (e.g. source:scheduler-db)
//   column:<system>.<table>.<col>   a column in an upstream system
//   transform:<name>                a job/pipeline step that reshapes data
//   object:<ObjectType>             an ontology object type
//   field:<ObjectType>.<property>   one property of an object type
//   link:<linkType>                 an ontology link type
//   metric:<metricName>             a governed metric
//   action:<actionName>             a governed action type
//   consumer:<name> / agent:<name>  downstream dashboards, services and AI agents
//
// Edges point downstream (from feeds to). The graph is kept acyclic: an edge that would close a
// cycle is refused, so impact analysis always terminates and has a well-defined depth.
// Every change is appended to ont_lineage_events with a timestamp and actor; that table is
// insert-only (UPDATE/DELETE are blocked by triggers).

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OntologyError } from './registry.js';

export const NODE_KINDS = Object.freeze(['source', 'column', 'transform', 'object', 'field', 'link', 'metric', 'action', 'consumer', 'agent']);
const ID_RE = /^([a-z]+):([A-Za-z0-9_.\-/]{1,200})$/;
const MAX_DEPTH = 64;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ont_lineage_nodes (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, label TEXT NOT NULL, meta TEXT NOT NULL,
  derived INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ont_lineage_edges (
  src TEXT NOT NULL, dst TEXT NOT NULL, relation TEXT NOT NULL, derived INTEGER NOT NULL DEFAULT 0,
  recorded_by TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (src, dst));
CREATE INDEX IF NOT EXISTS ont_lineage_edges_dst ON ont_lineage_edges (dst);
CREATE TABLE IF NOT EXISTS ont_lineage_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL,
  op TEXT NOT NULL, subject TEXT NOT NULL, detail TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS ont_lineage_events_no_update BEFORE UPDATE ON ont_lineage_events
  BEGIN SELECT RAISE(ABORT, 'lineage events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS ont_lineage_events_no_delete BEFORE DELETE ON ont_lineage_events
  BEGIN SELECT RAISE(ABORT, 'lineage events are append-only'); END;
`;

export function parseNodeId(id) {
  const m = typeof id === 'string' ? ID_RE.exec(id) : null;
  if (!m || !NODE_KINDS.includes(m[1])) {
    throw new OntologyError(`invalid lineage node id ${JSON.stringify(id)}; expected <kind>:<name> with kind one of ${NODE_KINDS.join(', ')}`);
  }
  return { kind: m[1], name: m[2] };
}

// Lineage implied by the registry: fields feed their object type; the properties a metric reads
// (aggregated property and filter properties) feed the metric; object types feed the link types
// that connect them. These edges are marked derived and rebuilt by syncFromRegistry.
export function registryLineage(reg) {
  const nodes = [];
  const edges = [];
  for (const t of reg.objectTypes.values()) {
    nodes.push({ id: `object:${t.apiName}`, label: t.displayName || t.apiName, meta: { version: t.version, deprecated: !!t.deprecated } });
    for (const p of Object.keys(t.properties)) {
      nodes.push({ id: `field:${t.apiName}.${p}`, label: `${t.apiName}.${p}`, meta: { type: t.properties[p].type } });
      edges.push({ from: `field:${t.apiName}.${p}`, to: `object:${t.apiName}`, relation: 'partOf' });
    }
  }
  for (const l of reg.linkTypes.values()) {
    nodes.push({ id: `link:${l.apiName}`, label: l.apiName, meta: { cardinality: l.cardinality } });
    edges.push({ from: `object:${l.source}`, to: `link:${l.apiName}`, relation: 'source' });
    if (l.target !== l.source) edges.push({ from: `object:${l.target}`, to: `link:${l.apiName}`, relation: 'target' });
  }
  for (const m of reg.metrics.values()) {
    nodes.push({ id: `metric:${m.apiName}`, label: m.displayName || m.apiName, meta: { unit: m.unit, version: m.version } });
    const terms = m.computation.ratio ? [m.computation.ratio.numerator, m.computation.ratio.denominator] : [m.computation];
    const props = new Set();
    for (const term of terms) {
      if (term.property) props.add(term.property);
      for (const k of Object.keys(term.filter || {})) props.add(k);
    }
    if (props.size === 0) edges.push({ from: `object:${m.objectType}`, to: `metric:${m.apiName}`, relation: 'computedFrom' });
    for (const p of [...props].sort()) edges.push({ from: `field:${m.objectType}.${p}`, to: `metric:${m.apiName}`, relation: 'computedFrom' });
  }
  return { nodes, edges };
}

export function openLineageGraph(file = null, { now = () => Date.now() } = {}) {
  if (file) fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file || ':memory:');
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);

  const q = {
    getNode: db.prepare('SELECT id, kind, label, meta, derived, created_at, updated_at FROM ont_lineage_nodes WHERE id = ?'),
    insNode: db.prepare('INSERT INTO ont_lineage_nodes (id, kind, label, meta, derived, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    updNode: db.prepare('UPDATE ont_lineage_nodes SET label = ?, meta = ?, updated_at = ? WHERE id = ?'),
    delNode: db.prepare('DELETE FROM ont_lineage_nodes WHERE id = ?'),
    getEdge: db.prepare('SELECT src, dst, relation, derived, recorded_by, created_at FROM ont_lineage_edges WHERE src = ? AND dst = ?'),
    insEdge: db.prepare('INSERT INTO ont_lineage_edges (src, dst, relation, derived, recorded_by, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
    delEdge: db.prepare('DELETE FROM ont_lineage_edges WHERE src = ? AND dst = ?'),
    out: db.prepare('SELECT dst AS id, relation FROM ont_lineage_edges WHERE src = ? ORDER BY dst'),
    inc: db.prepare('SELECT src AS id, relation FROM ont_lineage_edges WHERE dst = ? ORDER BY src'),
    edgesOf: db.prepare('SELECT COUNT(*) AS n FROM ont_lineage_edges WHERE src = ? OR dst = ?'),
    derivedEdges: db.prepare('SELECT src, dst FROM ont_lineage_edges WHERE derived = 1'),
    derivedNodes: db.prepare('SELECT id FROM ont_lineage_nodes WHERE derived = 1'),
    event: db.prepare('INSERT INTO ont_lineage_events (at, actor, op, subject, detail) VALUES (?, ?, ?, ?, ?)'),
  };

  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
  };
  const nodeRow = (r) => (r ? {
    id: r.id, kind: r.kind, label: r.label, meta: JSON.parse(r.meta), derived: !!r.derived, createdAt: r.created_at, updatedAt: r.updated_at,
  } : null);
  const actorOf = (a) => {
    if (typeof a !== 'string' || !a.trim() || a.length > 200) throw new OntologyError('actor must be a non-empty string');
    return a;
  };
  const log = (actor, op, subject, detail = {}) => q.event.run(now(), actor, op, subject, JSON.stringify(detail));

  function upsertNode({ id, label, meta = {} }, actor, derived) {
    const { kind, name } = parseNodeId(id);
    if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) throw new OntologyError(`${id}: meta must be an object`);
    const lbl = label === undefined ? name : String(label);
    const metaJson = JSON.stringify(meta);
    const cur = q.getNode.get(id);
    if (!cur) {
      q.insNode.run(id, kind, lbl, metaJson, derived ? 1 : 0, now(), now());
      log(actor, 'node.add', id, { kind, label: lbl });
      return true;
    }
    if (cur.label !== lbl || cur.meta !== metaJson) {
      q.updNode.run(lbl, metaJson, now(), id);
      log(actor, 'node.update', id, { label: lbl });
      return true;
    }
    return false;
  }

  // True when `to` can already reach `from`, i.e. adding from->to would close a cycle.
  function reaches(start, goal) {
    const seen = new Set([start]);
    const stack = [start];
    while (stack.length) {
      const cur = stack.pop();
      if (cur === goal) return true;
      for (const { id } of q.out.all(cur)) if (!seen.has(id)) { seen.add(id); stack.push(id); }
    }
    return false;
  }

  function addEdgeRaw({ from, to, relation = 'feeds' }, actor, derived) {
    parseNodeId(from);
    parseNodeId(to);
    if (typeof relation !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(relation)) throw new OntologyError('relation must be a short identifier');
    if (from === to) throw new OntologyError(`lineage edge ${from} -> ${to} is a self-loop`);
    if (!q.getNode.get(from)) throw new OntologyError(`lineage node ${from} not found`);
    if (!q.getNode.get(to)) throw new OntologyError(`lineage node ${to} not found`);
    if (q.getEdge.get(from, to)) return false;
    if (reaches(to, from)) throw new OntologyError(`lineage edge ${from} -> ${to} would create a cycle`);
    q.insEdge.run(from, to, relation, derived ? 1 : 0, actor, now());
    log(actor, 'edge.add', `${from}->${to}`, { relation });
    return true;
  }

  function walk(start, dir, maxDepth) {
    parseNodeId(start);
    if (!q.getNode.get(start)) throw new OntologyError(`lineage node ${start} not found`);
    const depthCap = Math.min(Math.max(1, Math.trunc(Number(maxDepth)) || MAX_DEPTH), MAX_DEPTH);
    const step = dir === 'down' ? q.out : q.inc;
    const found = new Map();
    let frontier = [{ id: start, path: [start] }];
    for (let depth = 1; depth <= depthCap && frontier.length; depth++) {
      const next = [];
      for (const f of frontier) {
        for (const { id, relation } of step.all(f.id)) {
          if (id === start || found.has(id)) continue;
          const p = [...f.path, id];
          found.set(id, { ...nodeRow(q.getNode.get(id)), depth, via: relation, path: p });
          next.push({ id, path: p });
        }
      }
      frontier = next;
    }
    return [...found.values()].sort((a, b) => a.depth - b.depth || a.id.localeCompare(b.id));
  }

  const api = {
    addNode(node, { actor = 'system' } = {}) {
      const a = actorOf(actor);
      return tx(() => upsertNode(node, a, false));
    },

    getNode(id) { parseNodeId(id); return nodeRow(q.getNode.get(id)); },

    listNodes({ kind } = {}) {
      if (kind !== undefined && !NODE_KINDS.includes(kind)) throw new OntologyError(`unknown node kind ${kind}`);
      const rows = kind
        ? db.prepare('SELECT * FROM ont_lineage_nodes WHERE kind = ? ORDER BY id').all(kind)
        : db.prepare('SELECT * FROM ont_lineage_nodes ORDER BY id').all();
      return rows.map(nodeRow);
    },

    // Removes a node that has no edges left (pass force to drop its edges too). Derived nodes
    // belong to the registry and are only removed by syncFromRegistry.
    removeNode(id, { actor = 'system', force = false } = {}) {
      const a = actorOf(actor);
      parseNodeId(id);
      return tx(() => {
        const cur = q.getNode.get(id);
        if (!cur) return false;
        if (cur.derived) throw new OntologyError(`${id} is derived from the ontology registry; change the registry instead`);
        if (q.edgesOf.get(id, id).n && !force) throw new OntologyError(`${id} still has lineage edges; pass force to remove them`);
        db.prepare('DELETE FROM ont_lineage_edges WHERE src = ? OR dst = ?').run(id, id);
        q.delNode.run(id);
        log(a, 'node.remove', id, { force });
        return true;
      });
    },

    // Records that `from` feeds `to`. Endpoints may be declared inline with fromNode/toNode.
    addEdge({ from, to, relation = 'feeds', fromNode, toNode }, { actor = 'system' } = {}) {
      const a = actorOf(actor);
      return tx(() => {
        if (fromNode) upsertNode({ ...fromNode, id: from }, a, false);
        if (toNode) upsertNode({ ...toNode, id: to }, a, false);
        return addEdgeRaw({ from, to, relation }, a, false);
      });
    },

    removeEdge(from, to, { actor = 'system' } = {}) {
      const a = actorOf(actor);
      return tx(() => {
        const e = q.getEdge.get(from, to);
        if (!e) return false;
        if (e.derived) throw new OntologyError(`edge ${from} -> ${to} is derived from the ontology registry`);
        q.delEdge.run(from, to);
        log(a, 'edge.remove', `${from}->${to}`, {});
        return true;
      });
    },

    // Rebuilds the registry-derived part of the graph: adds what the registry implies and drops
    // derived nodes/edges it no longer implies. Hand-recorded lineage is left alone; a derived
    // node that hand-recorded edges still use is kept (and reported) rather than orphaning them.
    syncFromRegistry(reg, { actor = 'ontology-registry' } = {}) {
      const a = actorOf(actor);
      const want = registryLineage(reg);
      return tx(() => {
        const result = { nodesAdded: 0, edgesAdded: 0, nodesRemoved: 0, edgesRemoved: 0, kept: [] };
        const wantNodes = new Set(want.nodes.map((n) => n.id));
        const wantEdges = new Set(want.edges.map((e) => `${e.from}\n${e.to}`));
        for (const e of q.derivedEdges.all()) {
          if (!wantEdges.has(`${e.src}\n${e.dst}`)) { q.delEdge.run(e.src, e.dst); log(a, 'edge.remove', `${e.src}->${e.dst}`, { derived: true }); result.edgesRemoved++; }
        }
        for (const { id } of q.derivedNodes.all()) {
          if (wantNodes.has(id)) continue;
          if (q.edgesOf.get(id, id).n) { result.kept.push(id); continue; }
          q.delNode.run(id);
          log(a, 'node.remove', id, { derived: true });
          result.nodesRemoved++;
        }
        for (const n of want.nodes) {
          const existed = q.getNode.get(n.id);
          if (upsertNode(n, a, true) && !existed) result.nodesAdded++;
          if (existed && !existed.derived) db.prepare('UPDATE ont_lineage_nodes SET derived = 1 WHERE id = ?').run(n.id);
        }
        for (const e of want.edges) if (addEdgeRaw(e, a, true)) result.edgesAdded++;
        return result;
      });
    },

    // Everything downstream of a node (what breaks if it changes), with depth and one shortest path.
    impact(id, { maxDepth = MAX_DEPTH, kinds } = {}) {
      const all = walk(id, 'down', maxDepth);
      const hits = kinds ? all.filter((n) => kinds.includes(n.kind)) : all;
      const byKind = {};
      for (const n of hits) (byKind[n.kind] ||= []).push(n.id);
      return { node: id, count: hits.length, byKind, nodes: hits };
    },

    // Everything upstream of a node (where its data comes from).
    upstream(id, { maxDepth = MAX_DEPTH, kinds } = {}) {
      const all = walk(id, 'up', maxDepth);
      return kinds ? all.filter((n) => kinds.includes(n.kind)) : all;
    },

    edges({ from, to } = {}) {
      let sql = 'SELECT src, dst, relation, derived, recorded_by, created_at FROM ont_lineage_edges';
      const args = [];
      const w = [];
      if (from) { w.push('src = ?'); args.push(from); }
      if (to) { w.push('dst = ?'); args.push(to); }
      if (w.length) sql += ` WHERE ${w.join(' AND ')}`;
      return db.prepare(`${sql} ORDER BY src, dst`).all(...args).map((e) => ({
        from: e.src, to: e.dst, relation: e.relation, derived: !!e.derived, recordedBy: e.recorded_by, createdAt: e.created_at,
      }));
    },

    events({ subject, sinceSeq = 0, limit = 500 } = {}) {
      const lim = Math.min(Math.max(1, Math.trunc(Number(limit)) || 500), 5000);
      const rows = subject
        ? db.prepare('SELECT * FROM ont_lineage_events WHERE seq > ? AND subject = ? ORDER BY seq LIMIT ?').all(sinceSeq, subject, lim)
        : db.prepare('SELECT * FROM ont_lineage_events WHERE seq > ? ORDER BY seq LIMIT ?').all(sinceSeq, lim);
      return rows.map((r) => ({ seq: r.seq, at: r.at, actor: r.actor, op: r.op, subject: r.subject, detail: JSON.parse(r.detail) }));
    },

    close() { db.close(); },
  };
  return api;
}
