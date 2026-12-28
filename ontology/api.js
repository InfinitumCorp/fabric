// FABRIC ontology API: the governed read/query and action surface for people, services and AI agents.
//
// Two layers over the same router:
//   request({ method, path, query, body, actor })  -> { status, body }   (transport-agnostic; used by tests)
//   handleHttp(req, res, url, { actor })           -> boolean            (Node http, same style as server/*.js)
//
// Routes (prefix /api/ontology):
//   GET  /                                          catalog: object types, link types, metrics, action tools
//   GET  /objects/:type                             filtered search (where, orderBy, desc, limit, offset)
//   GET  /objects/:type/:pk                         one object
//   GET  /objects/:type/:pk/links                   one-hop neighbours (linkType, direction)
//   GET  /traverse                                  depth-limited multi-hop walk (objectType, pk, maxDepth, ...)
//   GET  /paths                                     simple paths between two objects
//   GET  /metrics                                   governed metric definitions
//   GET  /metrics/:name                             metric value or group-by (where, groupBy, bucketMs)
//   GET  /lineage/impact, /lineage/upstream         downstream/upstream lineage (node, maxDepth, kinds)
//   GET  /lineage/edges                             recorded lineage edges (from, to)
//   GET  /audit                                     append-only audit log + chain verification (admin)
//   GET  /tools                                     MCP-style tool descriptors visible to the actor
//   POST /tools/:name                               invoke a query tool or an Action Type
//   POST /actions/:name                             run an Action Type directly
//
// The actor is always supplied by the transport (never by the request body). The policy is applied
// on every read: types without a read role are refused, rows are scoped to the actor's attributes,
// sensitive/hidden columns are redacted (and cannot be filtered, sorted or grouped on), and lineage
// traversal only returns paths whose every hop the actor may read. Every action attempt, including
// denials and dry-runs, is written to the hash-chained audit log by the ActionEngine.

import { OntologyError } from './registry.js';
import { OntologyPolicy, normaliseActor } from './policy.js';
import { ActionEngine } from './actions.js';

const PREFIX = '/api/ontology';
const TOOL_PREFIX = 'ontology.';
const MAX_BODY_BYTES = 64 * 1024;
const MAX_TOOL_RESULTS = 1000;
const MAX_DEPTH = 8;
const MAX_PATHS = 200;
const clampInt = (v, lo, hi) => (v === undefined ? undefined : Math.min(Math.max(Math.floor(v), lo), hi));

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const forbidden = (message) => Object.assign(new Error(message), { status: 403 });

// ---------- parameter parsing (query strings are text; tool inputs may already be typed) ----------

function parseObjectParam(v, name) {
  if (v === undefined || v === null || v === '') return undefined;
  let out = v;
  if (typeof v === 'string') {
    try { out = JSON.parse(v); } catch { throw new OntologyError(`${name} must be valid JSON`); }
  }
  if (!isPlain(out)) throw new OntologyError(`${name} must be an object`);
  return out;
}

function parseListParam(v, name) {
  if (v === undefined || v === null || v === '') return undefined;
  if (Array.isArray(v)) return v.map(String);
  if (typeof v !== 'string') throw new OntologyError(`${name} must be a list or a comma-separated string`);
  const s = v.trim();
  if (!s) return undefined;
  if (s.startsWith('[')) {
    let a;
    try { a = JSON.parse(s); } catch { throw new OntologyError(`${name} must be a JSON array or a comma-separated list`); }
    if (!Array.isArray(a)) throw new OntologyError(`${name} must be a list`);
    return a.map(String);
  }
  return s.split(',').map((x) => x.trim()).filter(Boolean);
}

function parseBoolParam(v, name) {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'boolean') return v;
  if (v === 'true' || v === '1' || v === 1) return true;
  if (v === 'false' || v === '0' || v === 0) return false;
  throw new OntologyError(`${name} must be true or false`);
}

function parseNumParam(v, name) {
  if (v === undefined || v === null || v === '') return undefined;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) throw new OntologyError(`${name} must be a number`);
  return n;
}

function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      const b = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      size += b.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        return;
      }
      chunks.push(b);
    });
    req.on('end', () => {
      if (tooLarge) return;
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      let v;
      try { v = JSON.parse(text); } catch { return reject(Object.assign(new Error('invalid JSON body'), { status: 400 })); }
      resolve(v);
    });
    req.on('error', reject);
  });
}

// ---------- query tool descriptors (MCP-style) ----------

const QUERY_TOOL_DEFS = [
  {
    name: 'catalog',
    title: 'Ontology catalog',
    description: 'List the governed Object Types (with typed properties and versions), Link Types, Metrics and Action Types, so an agent knows where data lives and how metrics are defined.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'search_objects',
    title: 'Search objects',
    description: 'Filtered search over one Object Type. `where` maps property names to a value, an array (IN), or an operator object { eq, ne, gt, gte, lt, lte, in, contains, exists }. Rows and columns are filtered by the caller\'s policy.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        objectType: { type: 'string', description: 'Object Type apiName, e.g. ComputeJob' },
        where: { type: 'object', description: 'Filter expression, e.g. { status: "succeeded" }' },
        orderBy: { type: 'string', description: 'Property to sort by' },
        desc: { type: 'boolean', description: 'Sort descending' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_TOOL_RESULTS },
        offset: { type: 'integer', minimum: 0 },
      },
      required: ['objectType'],
    },
  },
  {
    name: 'get_object',
    title: 'Get object',
    description: 'Fetch one object by Object Type and primary key.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        objectType: { type: 'string' },
        pk: { type: ['string', 'integer'], description: 'Primary key value' },
      },
      required: ['objectType', 'pk'],
    },
  },
  {
    name: 'traverse',
    title: 'Traverse links',
    description: 'Depth-limited breadth-first walk from one object across Link Types. Returns each reached object once at its shallowest depth with the hop path that reached it.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        objectType: { type: 'string' },
        pk: { type: ['string', 'integer'] },
        maxDepth: { type: 'integer', minimum: 1, maximum: 6 },
        direction: { type: 'string', enum: ['out', 'in', 'both'] },
        linkTypes: { type: 'array', items: { type: 'string' } },
        targetTypes: { type: 'array', items: { type: 'string' } },
        limit: { type: 'integer', minimum: 1, maximum: MAX_TOOL_RESULTS },
      },
      required: ['objectType', 'pk'],
    },
  },
  {
    name: 'paths',
    title: 'Find link paths',
    description: 'Every simple path (no object visited twice) between two objects, shortest first, bounded by maxDepth and maxPaths.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        fromType: { type: 'string' }, fromPk: { type: ['string', 'integer'] },
        toType: { type: 'string' }, toPk: { type: ['string', 'integer'] },
        maxDepth: { type: 'integer', minimum: 1, maximum: 6 },
        direction: { type: 'string', enum: ['out', 'in', 'both'] },
        linkTypes: { type: 'array', items: { type: 'string' } },
        maxPaths: { type: 'integer', minimum: 1, maximum: 200 },
      },
      required: ['fromType', 'fromPk', 'toType', 'toPk'],
    },
  },
  {
    name: 'metric',
    title: 'Evaluate governed metric',
    description: 'Evaluate one governed Metric over its Object Type using its canonical definition. Add `groupBy` (1-4 properties) for SQL-style aggregation, optionally with `bucketMs` time/number buckets. `where` narrows rows before evaluation.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        metric: { type: 'string', description: 'Metric apiName, e.g. jobThroughput' },
        where: { type: 'object' },
        groupBy: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 4 },
        bucketMs: { type: 'integer', minimum: 1 },
      },
      required: ['metric'],
    },
  },
  {
    name: 'impact',
    title: 'Lineage impact analysis',
    description: 'Everything downstream of a lineage node (what breaks if it changes). Node ids look like metric:failureRate, field:ComputeJob.status, object:ComputeJob, source:scheduler-db.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        node: { type: 'string' },
        maxDepth: { type: 'integer', minimum: 1, maximum: 64 },
        kinds: { type: 'array', items: { type: 'string' } },
      },
      required: ['node'],
    },
  },
  {
    name: 'upstream',
    title: 'Lineage upstream analysis',
    description: 'Everything upstream of a lineage node (where its data comes from).',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        node: { type: 'string' },
        maxDepth: { type: 'integer', minimum: 1, maximum: 64 },
        kinds: { type: 'array', items: { type: 'string' } },
      },
      required: ['node'],
    },
  },
];

function checkToolInput(tool, input) {
  if (input === undefined || input === null) input = {};
  if (!isPlain(input)) throw new OntologyError('input must be an object');
  const props = tool.inputSchema.properties || {};
  for (const k of Object.keys(input)) if (!props[k]) throw new OntologyError(`unknown parameter ${k}`);
  for (const k of tool.inputSchema.required || []) {
    const v = input[k];
    if (v === undefined || v === null || v === '') throw new OntologyError(`${k} is required`);
  }
  return input;
}

// ---------- the API service ----------

export function createOntologyApi({ store, graph = null, policy = null, engine = null, now = () => Date.now() } = {}) {
  if (!store) throw new OntologyError('createOntologyApi needs a store');
  const reg = store.registry;
  if (!policy) policy = new OntologyPolicy(reg, {});
  if (!engine) engine = new ActionEngine({ store, policy, now });
  const pol = policy;
  const act = engine;

  const typeOf = (type) => {
    if (typeof type !== 'string' || !reg.objectTypes.has(type)) throw new OntologyError(`unknown object type ${type}`);
    return reg.objectTypes.get(type);
  };

  // Primary keys arrive as URL text; integers are converted so the store sees the declared type.
  const pkOf = (type, raw) => {
    const t = typeOf(type);
    const spec = t.properties[t.primaryKey];
    if (spec.type === 'integer') {
      if (typeof raw === 'number' && Number.isSafeInteger(raw)) return raw;
      if (typeof raw === 'string' && /^-?\d+$/.test(raw)) return Number(raw);
      throw new OntologyError(`${type} primary key ${t.primaryKey} must be an integer`);
    }
    if (typeof raw !== 'string' || !raw) throw new OntologyError(`${type} primary key ${t.primaryKey} must be a string`);
    return raw;
  };

  const readable = (actor, type) => {
    if (!pol.canRead(actor, type)) throw forbidden(`${actor.id} may not read ${type}`);
  };

  // A filter, sort or group key must be a column the actor can read: hidden columns cannot be probed.
  const assertReadableColumns = (actor, type, where, orderBy) => {
    if (where !== undefined && where !== null) {
      if (!isPlain(where)) throw new OntologyError('where must be an object');
      const t = typeOf(type);
      for (const prop of Object.keys(where)) {
        if (t.properties[prop] && !pol.canReadColumn(actor, type, prop)) throw forbidden(`${actor.id} may not filter on ${type}.${prop}`);
      }
    }
    if (orderBy !== undefined && orderBy !== null && orderBy !== '') {
      const t = typeOf(type);
      if (t.properties[orderBy] && !pol.canReadColumn(actor, type, orderBy)) throw forbidden(`${actor.id} may not sort by ${type}.${orderBy}`);
    }
  };

  // Merges the actor's ABAC row scope into a caller's filter. The scope wins on conflicts.
  const scopedWhere = (actor, type, where) => {
    const scope = pol.rowFilter(actor, type);
    if (!scope) return where;
    return { ...(where || {}), ...scope };
  };

  const searchObjects = (actor, p) => {
    const type = String(p.objectType ?? '');
    typeOf(type);
    readable(actor, type);
    const where = parseObjectParam(p.where, 'where');
    const orderBy = p.orderBy === undefined || p.orderBy === '' ? undefined : String(p.orderBy);
    const desc = parseBoolParam(p.desc, 'desc') ?? false;
    const rawLimit = parseNumParam(p.limit, 'limit');
    const limit = rawLimit === undefined ? undefined : Math.min(Math.max(Math.floor(rawLimit), 1), MAX_TOOL_RESULTS);
    const rawOffset = parseNumParam(p.offset, 'offset');
    const offset = rawOffset === undefined ? undefined : Math.max(0, Math.floor(rawOffset));
    assertReadableColumns(actor, type, where, orderBy);
    const merged = scopedWhere(actor, type, where);
    const rows = store.findObjects(type, { where: merged, orderBy, desc, limit, offset });
    const total = store.countObjects(type, { where: merged });
    return {
      objectType: type, total, count: rows.length,
      limit: limit ?? 100, offset: offset ?? 0,
      objects: rows.map((r) => pol.redact(actor, type, r)),
    };
  };

  const getObject = (actor, p) => {
    const type = String(p.objectType ?? '');
    typeOf(type);
    readable(actor, type);
    const pk = pkOf(type, p.pk);
    const row = store.getObject(type, pk);
    if (!row || !pol.rowAllowed(actor, type, row)) throw Object.assign(new Error(`${type} ${pk} not found`), { status: 404 });
    return { type, pk, object: pol.redact(actor, type, row) };
  };

  const startAllowed = (actor, type, rawPk) => {
    typeOf(type);
    readable(actor, type);
    const pk = pkOf(type, rawPk);
    const row = store.getObject(type, pk);
    if (!row || !pol.rowAllowed(actor, type, row)) throw Object.assign(new Error(`${type} ${pk} not found`), { status: 404 });
    return { pk, row };
  };

  const listNeighbours = (actor, type, rawPk, p) => {
    const { pk } = startAllowed(actor, type, rawPk);
    const linkType = p.linkType === undefined || p.linkType === '' ? undefined : String(p.linkType);
    const direction = p.direction === undefined || p.direction === '' ? 'both' : String(p.direction);
    const all = store.neighbours(type, pk, { linkType, direction });
    const rawNl = parseNumParam(p.limit, 'limit');
    const nLimit = clampInt(rawNl, 1, MAX_TOOL_RESULTS) ?? MAX_TOOL_RESULTS;
    const out = [];
    for (const n of all) {
      if (out.length >= nLimit) break;
      if (!pol.canRead(actor, n.type) || !n.object || !pol.rowAllowed(actor, n.type, n.object)) continue;
      out.push({ linkType: n.linkType, direction: n.direction, type: n.type, object: pol.redact(actor, n.type, n.object) });
    }
    return { type, pk, count: out.length, neighbours: out };
  };

  // True when every object on a hop path is readable and inside the actor's row scope.
  const pathFilter = (actor) => {
    const cache = new Map();
    return (hop) => {
      const key = `${hop.type}\u0000${hop.pk}`;
      if (cache.has(key)) return cache.get(key);
      let ok = false;
      if (reg.objectTypes.has(hop.type) && pol.canRead(actor, hop.type)) {
        const row = store.getObject(hop.type, hop.pk);
        ok = Boolean(row && pol.rowAllowed(actor, hop.type, row));
      }
      cache.set(key, ok);
      return ok;
    };
  };

  const traverse = (actor, p) => {
    const type = String(p.objectType ?? '');
    const { pk } = startAllowed(actor, type, p.pk);
    const maxDepth = parseNumParam(p.maxDepth, 'maxDepth');
    const direction = p.direction === undefined || p.direction === '' ? 'both' : String(p.direction);
    const linkTypes = parseListParam(p.linkTypes, 'linkTypes');
    const targetTypes = parseListParam(p.targetTypes ?? p.types, 'targetTypes');
    const limit = parseNumParam(p.limit, 'limit');
    const r = store.traverse(type, pk, { maxDepth: clampInt(maxDepth, 1, MAX_DEPTH) ?? 2, direction, linkTypes, types: targetTypes, limit: clampInt(limit, 1, MAX_TOOL_RESULTS) });
    const allowed = pathFilter(actor);
    const results = [];
    for (const hit of r.results) {
      if (!hit.path.every(allowed)) continue;
      if (!pol.canRead(actor, hit.type) || !hit.object || !pol.rowAllowed(actor, hit.type, hit.object)) continue;
      results.push({ ...hit, object: pol.redact(actor, hit.type, hit.object) });
    }
    return { start: r.start, maxDepth: r.maxDepth, truncated: r.truncated, count: results.length, results };
  };

  const paths = (actor, p) => {
    const fromType = String(p.fromType ?? '');
    const toType = String(p.toType ?? '');
    const from = startAllowed(actor, fromType, p.fromPk);
    const to = startAllowed(actor, toType, p.toPk);
    const maxDepth = parseNumParam(p.maxDepth, 'maxDepth');
    const direction = p.direction === undefined || p.direction === '' ? 'both' : String(p.direction);
    const linkTypes = parseListParam(p.linkTypes, 'linkTypes');
    const maxPaths = parseNumParam(p.maxPaths, 'maxPaths');
    const r = store.paths(fromType, from.pk, toType, to.pk, { maxDepth: clampInt(maxDepth, 1, MAX_DEPTH) ?? 3, direction, linkTypes, maxPaths: clampInt(maxPaths, 1, MAX_PATHS) });
    const allowed = pathFilter(actor);
    const kept = r.paths.filter((path) => path.hops.every(allowed));
    return { from: r.from, to: r.to, maxDepth: r.maxDepth, truncated: r.truncated || kept.length < r.paths.length, paths: kept };
  };

  const listMetrics = (actor) => ({
    metrics: reg.listMetrics().map((m) => ({ ...m, readable: pol.canRead(actor, m.objectType) })),
  });

  const evaluateMetric = (actor, p) => {
    const name = String(p.metric ?? '');
    const m = reg.metrics.get(name);
    if (!m) throw new OntologyError(`unknown metric ${name}`);
    readable(actor, m.objectType);
    const where = parseObjectParam(p.where, 'where');
    const groupBy = parseListParam(p.groupBy, 'groupBy');
    const bucketMs = parseNumParam(p.bucketMs, 'bucketMs');
    assertReadableColumns(actor, m.objectType, where);
    const t = typeOf(m.objectType);
    if (groupBy) for (const k of groupBy) {
      if (!t.properties[k]) throw new OntologyError(`${t.apiName} has no property ${k}`);
      if (!pol.canReadColumn(actor, m.objectType, k)) throw forbidden(`${actor.id} may not group by ${m.objectType}.${k}`);
    }
    const merged = scopedWhere(actor, m.objectType, where);
    if (groupBy && groupBy.length) return store.metricGroupBy(name, { groupBy, where: merged, bucketMs });
    if (bucketMs !== undefined) throw new OntologyError('bucketMs needs groupBy');
    return store.metric(name, { where: merged });
  };

  const lineageAllowed = (actor) => [...reg.objectTypes.keys()].some((t) => pol.canRead(actor, t));
  const needGraph = () => {
    if (!graph) throw Object.assign(new Error('lineage graph is not configured'), { status: 404 });
    return graph;
  };
  const lineageQuery = (actor, p, dir) => {
    if (!lineageAllowed(actor)) throw forbidden(`${actor.id} has no read access to the ontology`);
    const g = needGraph();
    const node = String(p.node ?? '');
    if (!node) throw new OntologyError('node is required');
    const maxDepth = clampInt(parseNumParam(p.maxDepth ?? p.depth, 'maxDepth'), 1, MAX_DEPTH);
    const kinds = parseListParam(p.kinds ?? p.kind, 'kinds');
    return g[dir](node, { ...(maxDepth !== undefined ? { maxDepth } : {}), ...(kinds ? { kinds } : {}) });
  };
  const lineageEdges = (actor, p) => {
    if (!lineageAllowed(actor)) throw forbidden(`${actor.id} has no read access to the ontology`);
    const g = needGraph();
    return { edges: g.edges({ from: p.from ? String(p.from) : undefined, to: p.to ? String(p.to) : undefined }) };
  };

  const auditLog = (actor, p) => {
    if (!actor.roles.includes('admin')) throw forbidden(`${actor.id} may not read the audit log`);
    const kind = p.kind === undefined || p.kind === '' ? undefined : String(p.kind);
    const actorId = p.actorId === undefined || p.actorId === '' ? undefined : String(p.actorId);
    const sinceSeq = parseNumParam(p.sinceSeq, 'sinceSeq');
    const limit = parseNumParam(p.limit, 'limit');
    const verify = parseBoolParam(p.verify, 'verify') ?? false;
    const entries = store.auditLog({ kind, actor: actorId, sinceSeq: sinceSeq ?? -1, limit: clampInt(limit, 1, MAX_TOOL_RESULTS) });
    const out = { head: store.auditHead(), count: entries.length, entries };
    if (verify) out.verification = store.verifyAudit();
    return out;
  };

  const catalog = (actor) => ({
    objectTypes: reg.listObjectTypes().map((t) => ({ ...t, readable: pol.canRead(actor, t.apiName) })),
    linkTypes: reg.listLinkTypes(),
    metrics: reg.listMetrics().map((m) => ({ ...m, readable: pol.canRead(actor, m.objectType) })),
    actions: act.describe({ actor }),
  });

  const queryTools = () => QUERY_TOOL_DEFS.map((t) => ({
    name: TOOL_PREFIX + t.name, title: t.title, description: t.description,
    kind: 'query', inputSchema: t.inputSchema,
  }));

  const tools = (actor) => [
    ...queryTools(),
    ...act.describe({ actor }).map((d) => ({ ...d, kind: 'action' })),
  ];

  const queryToolHandlers = {
    catalog: (actor) => catalog(actor),
    search_objects: (actor, input) => searchObjects(actor, input),
    get_object: (actor, input) => getObject(actor, input),
    traverse: (actor, input) => traverse(actor, input),
    paths: (actor, input) => paths(actor, input),
    metric: (actor, input) => evaluateMetric(actor, input),
    impact: (actor, input) => lineageQuery(actor, input, 'impact'),
    upstream: (actor, input) => lineageQuery(actor, input, 'upstream'),
  };

  const ACTION_STATUS = { applied: 200, simulated: 200, invalid: 400, denied: 403, rejected: 409, failed: 409 };

  const runAction = (actor, name, input) => {
    if (!isPlain(input)) throw new OntologyError('input must be an object');
    const dryRun = parseBoolParam(input.dryRun, 'dryRun') ?? false;
    const params = { ...input };
    delete params.dryRun;
    const r = act.run(name, params, { actor, dryRun });
    return { status: ACTION_STATUS[r.outcome] ?? 500, body: r };
  };

  const invokeTool = (actor, rawName, input) => {
    let name = String(rawName || '');
    if (name.startsWith(TOOL_PREFIX)) name = name.slice(TOOL_PREFIX.length);
    const def = QUERY_TOOL_DEFS.find((t) => t.name === name);
    if (def) {
      if (!isPlain(input)) throw new OntologyError('input must be an object');
      checkToolInput(def, input);
      return { status: 200, body: { tool: TOOL_PREFIX + name, result: queryToolHandlers[name](actor, input) } };
    }
    if (act.actions.has(name)) return runAction(actor, name, input);
    throw Object.assign(new Error(`unknown tool ${rawName}`), { status: 404 });
  };

  // ---------- routing ----------

  function dec(v) {
    try { return decodeURIComponent(v); } catch { throw Object.assign(new Error('malformed percent-encoding in path'), { status: 400 }); }
  }

  function route(actor, method, pathname, query, body) {
    const q = query || {};
    const m = method.toUpperCase();

    if (pathname === '' || pathname === '/') {
      if (m !== 'GET') return { status: 405, body: { error: 'method not allowed' } };
      return { status: 200, body: catalog(actor) };
    }

    let mm;
    if ((mm = /^\/objects\/([^/]+)\/([^/]+)\/links$/.exec(pathname))) {
      if (m !== 'GET') return { status: 405, body: { error: 'method not allowed' } };
      const type = dec(mm[1]);
      const pk = dec(mm[2]);
      return { status: 200, body: listNeighbours(actor, type, pk, q) };
    }
    if ((mm = /^\/objects\/([^/]+)\/([^/]+)$/.exec(pathname))) {
      if (m !== 'GET') return { status: 405, body: { error: 'method not allowed' } };
      const type = dec(mm[1]);
      const pk = dec(mm[2]);
      return { status: 200, body: getObject(actor, { objectType: type, pk }) };
    }
    if ((mm = /^\/objects\/([^/]+)$/.exec(pathname))) {
      if (m !== 'GET') return { status: 405, body: { error: 'method not allowed' } };
      const type = dec(mm[1]);
      return { status: 200, body: searchObjects(actor, { ...q, objectType: type }) };
    }
    if (pathname === '/traverse') {
      if (m !== 'GET') return { status: 405, body: { error: 'method not allowed' } };
      return { status: 200, body: traverse(actor, q) };
    }
    if (pathname === '/paths') {
      if (m !== 'GET') return { status: 405, body: { error: 'method not allowed' } };
      return { status: 200, body: paths(actor, q) };
    }
    if (pathname === '/metrics') {
      if (m !== 'GET') return { status: 405, body: { error: 'method not allowed' } };
      return { status: 200, body: listMetrics(actor) };
    }
    if ((mm = /^\/metrics\/([^/]+)$/.exec(pathname))) {
      if (m !== 'GET') return { status: 405, body: { error: 'method not allowed' } };
      const name = dec(mm[1]);
      return { status: 200, body: evaluateMetric(actor, { ...q, metric: name }) };
    }
    if (pathname === '/lineage/impact' || pathname === '/lineage/upstream') {
      if (m !== 'GET') return { status: 405, body: { error: 'method not allowed' } };
      const dir = pathname.endsWith('/impact') ? 'impact' : 'upstream';
      return { status: 200, body: lineageQuery(actor, q, dir) };
    }
    if (pathname === '/lineage/edges') {
      if (m !== 'GET') return { status: 405, body: { error: 'method not allowed' } };
      return { status: 200, body: lineageEdges(actor, q) };
    }
    if (pathname === '/audit') {
      if (m !== 'GET') return { status: 405, body: { error: 'method not allowed' } };
      return { status: 200, body: auditLog(actor, q) };
    }
    if (pathname === '/tools') {
      if (m !== 'GET') return { status: 405, body: { error: 'method not allowed' } };
      return { status: 200, body: { tools: tools(actor) } };
    }
    if ((mm = /^\/tools\/(.+)$/.exec(pathname))) {
      if (m !== 'POST') return { status: 405, body: { error: 'method not allowed' } };
      const name = dec(mm[1]);
      return invokeTool(actor, name, body === undefined ? {} : body);
    }
    if ((mm = /^\/actions\/([^/]+)$/.exec(pathname))) {
      if (m !== 'POST') return { status: 405, body: { error: 'method not allowed' } };
      const name = dec(mm[1]);
      if (!act.actions.has(name)) return { status: 404, body: { error: `unknown action ${name}` } };
      return runAction(actor, name, body === undefined ? {} : body);
    }
    return { status: 404, body: { error: 'not found' } };
  }

  function request({ method = 'GET', path = '/', query = null, body = undefined, actor = null } = {}) {
    let pathname = String(path || '/');
    let q = {};
    const qi = pathname.indexOf('?');
    if (qi >= 0) {
      const usp = new URLSearchParams(pathname.slice(qi + 1));
      for (const [k, v] of usp) q[k] = v;
      pathname = pathname.slice(0, qi);
    }
    if (isPlain(query)) for (const [k, v] of Object.entries(query)) if (v !== undefined) q[k] = v;
    if (pathname !== PREFIX && !pathname.startsWith(PREFIX + '/')) return { status: 404, body: { error: 'not found' } };
    pathname = pathname.slice(PREFIX.length) || '/';
    if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);

    let who;
    try { who = normaliseActor(actor); } catch { return { status: 401, body: { error: 'an authenticated actor is required' } }; }

    try {
      return route(who, method, pathname, q, body);
    } catch (e) {
      if (e instanceof OntologyError) return { status: 400, body: { error: e.message, ...(e.errors?.length ? { errors: e.errors } : {}) } };
      if (e && typeof e.status === 'number') return { status: e.status, body: { error: e.message } };
      throw e;
    }
  }

  // Node http handler. The mounting server authenticates the caller and passes `actor`.
  async function handleHttp(req, res, url, { actor = null } = {}) {
    const send = (r) => {
      const text = JSON.stringify(r.body);
      res.writeHead(r.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(text);
      return true;
    };
    try {
      let body;
      if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
        body = await parseJsonBody(req);
        if (body === null) body = {};
        if (!isPlain(body)) return send({ status: 400, body: { error: 'body must be a JSON object' } });
      }
      const r = request({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, actor });
      return send(r);
    } catch (e) {
      if (e && e.status === 413) return send({ status: 413, body: { error: 'body too large' } });
      if (e && e.status === 400) return send({ status: 400, body: { error: e.message } });
      return send({ status: 500, body: { error: 'internal error' } });
    }
  }

  return { request, handleHttp, tools, catalog, searchObjects, getObject, listNeighbours, traverse, paths, evaluateMetric, listMetrics, lineageQuery, lineageEdges, auditLog, runAction, invokeTool };
}

export { QUERY_TOOL_DEFS, PREFIX as ONTOLOGY_API_PREFIX };
