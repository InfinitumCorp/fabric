// FABRIC ontology registry (Databricks Unity Ontology style).
// Holds the governed definitions every agent and API reads from: Object Types (typed properties,
// primary key, schema version, tags, deprecation), Link Types (direction, cardinality, source/target
// constraints) and Metric Definitions (one canonical computation per named KPI).
// Definitions are validated on registration; instances are validated on every write.
// Every schema change is recorded in a per-type history with its version bump.
// The registry is plain data: toJSON()/fromJSON() round-trip it for persistence.

export const PROPERTY_TYPES = Object.freeze(['string', 'integer', 'number', 'boolean', 'timestamp', 'enum', 'json']);
export const CARDINALITIES = Object.freeze(['one-to-one', 'one-to-many', 'many-to-one', 'many-to-many']);
export const AGGREGATIONS = Object.freeze(['count', 'sum', 'avg', 'min', 'max']);

const TYPE_NAME = /^[A-Z][A-Za-z0-9]{0,63}$/;
const FIELD_NAME = /^[a-z][A-Za-z0-9_]{0,63}$/;
const TAG = /^[a-z0-9][a-z0-9:_.-]{0,63}$/;
const PK_TYPES = new Set(['string', 'integer']);
const NUMERIC = new Set(['integer', 'number', 'timestamp']);

export class OntologyError extends Error {
  constructor(message, errors = []) {
    super(errors.length ? `${message}: ${errors.join('; ')}` : message);
    this.name = 'OntologyError';
    this.errors = errors;
  }
}

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function checkTags(tags, errors, where) {
  if (tags === undefined) return [];
  if (!Array.isArray(tags)) { errors.push(`${where}.tags must be an array`); return []; }
  for (const t of tags) if (typeof t !== 'string' || !TAG.test(t)) errors.push(`${where}.tags has an invalid tag ${JSON.stringify(t)}`);
  return [...new Set(tags)].sort();
}

function normaliseProperty(name, spec, errors) {
  if (!FIELD_NAME.test(name)) errors.push(`property name ${JSON.stringify(name)} is not a lowerCamel identifier`);
  const s = typeof spec === 'string' ? { type: spec } : spec;
  if (!isPlain(s)) { errors.push(`property ${name} must be a type name or an object`); return null; }
  if (!PROPERTY_TYPES.includes(s.type)) { errors.push(`property ${name} has unknown type ${JSON.stringify(s.type)}`); return null; }
  const out = { type: s.type, required: Boolean(s.required) };
  if (s.type === 'enum') {
    if (!Array.isArray(s.values) || !s.values.length || s.values.some((v) => typeof v !== 'string' || !v)) {
      errors.push(`enum property ${name} needs a non-empty list of string values`);
    } else out.values = [...new Set(s.values)];
  } else if (s.values !== undefined) errors.push(`property ${name}: values only apply to enum`);
  if (s.description !== undefined) out.description = String(s.description);
  if (s.sensitive) out.sensitive = true; // column-level policies key off this
  return out;
}

function normaliseObjectType(def) {
  const errors = [];
  if (!isPlain(def)) throw new OntologyError('object type must be an object');
  if (typeof def.apiName !== 'string' || !TYPE_NAME.test(def.apiName)) errors.push('apiName must be a PascalCase identifier');
  if (!isPlain(def.properties) || !Object.keys(def.properties).length) errors.push('properties must be a non-empty object');
  const properties = {};
  for (const [name, spec] of Object.entries(isPlain(def.properties) ? def.properties : {})) {
    const p = normaliseProperty(name, spec, errors);
    if (p) properties[name] = p;
  }
  if (typeof def.primaryKey !== 'string' || !properties[def.primaryKey]) errors.push('primaryKey must name one of the properties');
  else if (!PK_TYPES.has(properties[def.primaryKey].type)) errors.push('primaryKey must be a string or integer property');
  else properties[def.primaryKey].required = true;
  const tags = checkTags(def.tags, errors, def.apiName || 'objectType');
  if (def.metadata !== undefined && !isPlain(def.metadata)) errors.push('metadata must be an object');
  if (errors.length) throw new OntologyError(`invalid object type ${def.apiName ?? ''}`.trim(), errors);
  return {
    apiName: def.apiName,
    displayName: def.displayName ? String(def.displayName) : def.apiName,
    description: def.description ? String(def.description) : '',
    primaryKey: def.primaryKey,
    properties,
    tags,
    metadata: clone(def.metadata) || {},
  };
}

// Breaking = anything an existing reader or stored row could trip over.
function diffObjectType(prev, next) {
  const breaking = [];
  const additive = [];
  if (prev.primaryKey !== next.primaryKey) breaking.push(`primaryKey ${prev.primaryKey} -> ${next.primaryKey}`);
  for (const [name, p] of Object.entries(prev.properties)) {
    const n = next.properties[name];
    if (!n) { breaking.push(`removed property ${name}`); continue; }
    if (n.type !== p.type) breaking.push(`property ${name} type ${p.type} -> ${n.type}`);
    if (n.required && !p.required) breaking.push(`property ${name} became required`);
    if (p.values && n.values && p.values.some((v) => !n.values.includes(v))) breaking.push(`property ${name} lost enum values`);
    if (p.values && n.values && n.values.some((v) => !p.values.includes(v))) additive.push(`property ${name} gained enum values`);
    if (!n.required && p.required) additive.push(`property ${name} became optional`);
    if (Boolean(n.sensitive) !== Boolean(p.sensitive) || n.description !== p.description) additive.push(`property ${name} annotations`);
  }
  for (const [name, n] of Object.entries(next.properties)) {
    if (prev.properties[name]) continue;
    if (n.required) breaking.push(`added required property ${name}`);
    else additive.push(`added property ${name}`);
  }
  for (const k of ['displayName', 'description', 'tags', 'metadata']) if (!same(prev[k], next[k])) additive.push(`${k} changed`);
  return { breaking, additive };
}

function checkValue(name, spec, v, errors) {
  switch (spec.type) {
    case 'string': if (typeof v !== 'string') errors.push(`${name} must be a string`); break;
    case 'integer': if (!Number.isSafeInteger(v)) errors.push(`${name} must be an integer`); break;
    case 'number': if (typeof v !== 'number' || !Number.isFinite(v)) errors.push(`${name} must be a finite number`); break;
    case 'boolean': if (typeof v !== 'boolean') errors.push(`${name} must be a boolean`); break;
    case 'timestamp': if (!Number.isSafeInteger(v) || v < 0) errors.push(`${name} must be epoch milliseconds`); break;
    case 'enum': if (!spec.values.includes(v)) errors.push(`${name} must be one of ${spec.values.join(', ')}`); break;
    case 'json': try { JSON.stringify(v); } catch { errors.push(`${name} must be JSON-serialisable`); } break;
    default: errors.push(`${name} has unknown type`);
  }
}

export class OntologyRegistry {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.objectTypes = new Map();
    this.linkTypes = new Map();
    this.metrics = new Map();
  }

  // ---- object types ----
  registerObjectType(def) {
    const t = normaliseObjectType(def);
    if (this.objectTypes.has(t.apiName)) throw new OntologyError(`object type ${t.apiName} already exists; use updateObjectType`);
    const at = this.now();
    const entry = { ...t, version: 1, deprecated: null, createdAt: at, updatedAt: at, history: [{ version: 1, at, change: 'create', details: [] }] };
    this.objectTypes.set(t.apiName, entry);
    return clone(entry);
  }

  // Additive changes bump the minor history entry and the version; breaking ones need { breaking: true }.
  updateObjectType(def, { breaking = false } = {}) {
    const prev = this.objectTypes.get(def?.apiName);
    if (!prev) throw new OntologyError(`unknown object type ${def?.apiName}`);
    const t = normaliseObjectType(def);
    const diff = diffObjectType(prev, t);
    if (!diff.breaking.length && !diff.additive.length) return clone(prev);
    if (diff.breaking.length && !breaking) throw new OntologyError(`breaking change to ${t.apiName} needs { breaking: true }`, diff.breaking);
    if (diff.breaking.length) this.#assertNoDependants(t.apiName, prev, t);
    const at = this.now();
    const version = prev.version + 1;
    const change = diff.breaking.length ? 'breaking' : 'additive';
    const entry = { ...t, version, deprecated: prev.deprecated, createdAt: prev.createdAt, updatedAt: at,
      history: [...prev.history, { version, at, change, details: [...diff.breaking, ...diff.additive] }] };
    this.objectTypes.set(t.apiName, entry);
    return clone(entry);
  }

  deprecateObjectType(apiName, reason, { replacedBy = null } = {}) {
    const t = this.objectTypes.get(apiName);
    if (!t) throw new OntologyError(`unknown object type ${apiName}`);
    if (!reason || typeof reason !== 'string') throw new OntologyError('deprecation needs a reason');
    if (replacedBy && !this.objectTypes.has(replacedBy)) throw new OntologyError(`replacement ${replacedBy} is not registered`);
    const at = this.now();
    t.deprecated = { at, reason, replacedBy };
    t.version += 1;
    t.updatedAt = at;
    t.history.push({ version: t.version, at, change: 'deprecate', details: [reason] });
    return clone(t);
  }

  getObjectType(apiName) { return clone(this.objectTypes.get(apiName)); }
  listObjectTypes({ tag, includeDeprecated = true } = {}) {
    return [...this.objectTypes.values()]
      .filter((t) => (includeDeprecated || !t.deprecated) && (!tag || t.tags.includes(tag)))
      .map(clone);
  }

  // Validates one instance. partial=true for patches: only the given fields are checked,
  // but the primary key may never be changed through a patch.
  validateObject(apiName, obj, { partial = false } = {}) {
    const t = this.objectTypes.get(apiName);
    if (!t) return { ok: false, errors: [`unknown object type ${apiName}`] };
    const errors = [];
    if (!isPlain(obj)) return { ok: false, errors: ['object must be a plain object'] };
    if (t.deprecated && !partial) errors.push(`${apiName} is deprecated: ${t.deprecated.reason}`);
    for (const k of Object.keys(obj)) if (!t.properties[k]) errors.push(`unknown property ${k}`);
    for (const [name, spec] of Object.entries(t.properties)) {
      const v = obj[name];
      if (v === undefined || v === null) {
        if (spec.required && !partial) errors.push(`${name} is required`);
        if (partial && name === t.primaryKey && v === null) errors.push(`${name} is the primary key and cannot be cleared`);
        continue;
      }
      checkValue(name, spec, v, errors);
    }
    return { ok: !errors.length, errors };
  }

  assertObject(apiName, obj, opts) {
    const r = this.validateObject(apiName, obj, opts);
    if (!r.ok) throw new OntologyError(`invalid ${apiName}`, r.errors);
    return obj;
  }

  // ---- link types ----
  registerLinkType(def) {
    const errors = [];
    if (!isPlain(def)) throw new OntologyError('link type must be an object');
    if (typeof def.apiName !== 'string' || !FIELD_NAME.test(def.apiName)) errors.push('apiName must be a lowerCamel identifier');
    for (const side of ['source', 'target']) {
      const t = this.objectTypes.get(def[side]);
      if (!t) errors.push(`${side} object type ${JSON.stringify(def[side])} is not registered`);
      else if (t.deprecated) errors.push(`${side} object type ${def[side]} is deprecated`);
    }
    if (!CARDINALITIES.includes(def.cardinality)) errors.push(`cardinality must be one of ${CARDINALITIES.join(', ')}`);
    if (def.inverseName != null && (typeof def.inverseName !== 'string' || !FIELD_NAME.test(def.inverseName))) errors.push('inverseName must be a lowerCamel identifier');
    const tags = checkTags(def.tags, errors, def.apiName || 'linkType');
    if (errors.length) throw new OntologyError(`invalid link type ${def.apiName ?? ''}`.trim(), errors);
    if (this.linkTypes.has(def.apiName)) throw new OntologyError(`link type ${def.apiName} already exists`);
    const at = this.now();
    const entry = {
      apiName: def.apiName,
      displayName: def.displayName ? String(def.displayName) : def.apiName,
      description: def.description ? String(def.description) : '',
      source: def.source,
      target: def.target,
      cardinality: def.cardinality,
      directed: def.directed !== false,
      inverseName: def.inverseName || null,
      tags,
      version: 1,
      createdAt: at,
    };
    this.linkTypes.set(entry.apiName, entry);
    return clone(entry);
  }

  getLinkType(apiName) { return clone(this.linkTypes.get(apiName)); }
  listLinkTypes({ objectType } = {}) {
    return [...this.linkTypes.values()].filter((l) => !objectType || l.source === objectType || l.target === objectType).map(clone);
  }

  // Checks that a single link instance fits its type, given how many links the endpoints already have.
  // existing: { fromSource: number of links of this type already leaving sourceKey,
  //             toTarget: number already arriving at targetKey }
  validateLink(apiName, sourceType, targetType, existing = { fromSource: 0, toTarget: 0 }) {
    const l = this.linkTypes.get(apiName);
    if (!l) return { ok: false, errors: [`unknown link type ${apiName}`] };
    const errors = [];
    if (sourceType !== l.source) errors.push(`${apiName} must start at ${l.source}, not ${sourceType}`);
    if (targetType !== l.target) errors.push(`${apiName} must end at ${l.target}, not ${targetType}`);
    const oneOut = l.cardinality === 'one-to-one' || l.cardinality === 'many-to-one';
    const oneIn = l.cardinality === 'one-to-one' || l.cardinality === 'one-to-many';
    if (oneOut && existing.fromSource > 0) errors.push(`${apiName} is ${l.cardinality}: the source already has a link`);
    if (oneIn && existing.toTarget > 0) errors.push(`${apiName} is ${l.cardinality}: the target already has a link`);
    return { ok: !errors.length, errors };
  }

  // ---- metrics ----
  // A metric is either { aggregation, property?, filter? } over one object type, or a ratio of two
  // such terms ({ ratio: { numerator, denominator } }). One name = one canonical computation.
  registerMetric(def) {
    const errors = [];
    if (!isPlain(def)) throw new OntologyError('metric must be an object');
    if (typeof def.apiName !== 'string' || !FIELD_NAME.test(def.apiName)) errors.push('apiName must be a lowerCamel identifier');
    const t = this.objectTypes.get(def.objectType);
    if (!t) errors.push(`object type ${JSON.stringify(def.objectType)} is not registered`);
    const term = (x, where) => {
      if (!isPlain(x)) { errors.push(`${where} must be an object`); return null; }
      if (!AGGREGATIONS.includes(x.aggregation)) { errors.push(`${where}.aggregation must be one of ${AGGREGATIONS.join(', ')}`); return null; }
      const out = { aggregation: x.aggregation };
      if (x.aggregation === 'count') {
        if (x.property !== undefined) errors.push(`${where}: count takes no property`);
      } else if (t) {
        const p = t.properties[x.property];
        if (!p) errors.push(`${where}.property ${JSON.stringify(x.property)} is not on ${t.apiName}`);
        else if (!NUMERIC.has(p.type)) errors.push(`${where}.property ${x.property} is not numeric`);
        else out.property = x.property;
      }
      if (x.filter !== undefined) {
        if (!isPlain(x.filter)) errors.push(`${where}.filter must be an object of property: value`);
        else if (t) {
          for (const [k, v] of Object.entries(x.filter)) {
            const p = t.properties[k];
            if (!p) { errors.push(`${where}.filter property ${k} is not on ${t.apiName}`); continue; }
            const vals = Array.isArray(v) ? v : [v];
            for (const one of vals) checkValue(`${where}.filter.${k}`, p, one, errors);
          }
          out.filter = clone(x.filter);
        }
      }
      return out;
    };
    let computation = null;
    if (def.ratio !== undefined) {
      const numerator = term(def.ratio?.numerator, 'ratio.numerator');
      const denominator = term(def.ratio?.denominator, 'ratio.denominator');
      computation = { ratio: { numerator, denominator } };
    } else computation = term(def, 'metric');
    const tags = checkTags(def.tags, errors, def.apiName || 'metric');
    if (errors.length) throw new OntologyError(`invalid metric ${def.apiName ?? ''}`.trim(), errors);
    if (this.metrics.has(def.apiName)) throw new OntologyError(`metric ${def.apiName} already has a canonical definition`);
    const entry = {
      apiName: def.apiName,
      displayName: def.displayName ? String(def.displayName) : def.apiName,
      description: def.description ? String(def.description) : '',
      objectType: def.objectType,
      unit: def.unit ? String(def.unit) : '',
      computation,
      tags,
      version: 1,
      createdAt: this.now(),
    };
    this.metrics.set(entry.apiName, entry);
    return clone(entry);
  }

  getMetric(apiName) { return clone(this.metrics.get(apiName)); }
  listMetrics({ objectType } = {}) {
    return [...this.metrics.values()].filter((m) => !objectType || m.objectType === objectType).map(clone);
  }

  // Evaluates a metric over instances of its object type. Returns null when undefined
  // (avg/min/max over nothing, or a ratio with a zero denominator).
  evaluateMetric(apiName, objects) {
    const m = this.metrics.get(apiName);
    if (!m) throw new OntologyError(`unknown metric ${apiName}`);
    if (!Array.isArray(objects)) throw new OntologyError('objects must be an array');
    if (m.computation.ratio) {
      const n = evalTerm(m.computation.ratio.numerator, objects);
      const d = evalTerm(m.computation.ratio.denominator, objects);
      return n === null || !d ? null : n / d;
    }
    return evalTerm(m.computation, objects);
  }

  #assertNoDependants(apiName, prev, next) {
    const errors = [];
    if (prev.primaryKey !== next.primaryKey) {
      for (const l of this.linkTypes.values()) if (l.source === apiName || l.target === apiName) errors.push(`link ${l.apiName} keys on ${prev.primaryKey}`);
    }
    for (const m of this.metrics.values()) {
      if (m.objectType !== apiName) continue;
      const terms = m.computation.ratio ? [m.computation.ratio.numerator, m.computation.ratio.denominator] : [m.computation];
      for (const t of terms) {
        for (const f of [t.property, ...Object.keys(t.filter || {})]) {
          if (f && (!next.properties[f] || next.properties[f].type !== prev.properties[f]?.type)) errors.push(`metric ${m.apiName} uses ${f}`);
        }
      }
    }
    if (errors.length) throw new OntologyError(`breaking change to ${apiName} would orphan dependants`, errors);
  }

  // ---- persistence ----
  toJSON() {
    return {
      format: 'fabric-ontology/1',
      objectTypes: [...this.objectTypes.values()].map(clone),
      linkTypes: [...this.linkTypes.values()].map(clone),
      metrics: [...this.metrics.values()].map(clone),
    };
  }

  // Rebuilds a registry from toJSON() output, re-validating every definition on the way in.
  static fromJSON(data, opts) {
    if (!isPlain(data) || data.format !== 'fabric-ontology/1') throw new OntologyError('not a fabric-ontology/1 document');
    const r = new OntologyRegistry(opts);
    for (const t of data.objectTypes || []) {
      const n = normaliseObjectType(t);
      if (r.objectTypes.has(n.apiName)) throw new OntologyError(`duplicate object type ${n.apiName}`);
      r.objectTypes.set(n.apiName, { ...n, version: t.version, deprecated: t.deprecated || null, createdAt: t.createdAt, updatedAt: t.updatedAt, history: clone(t.history) || [] });
    }
    for (const l of data.linkTypes || []) {
      const saved = clone(l);
      // deprecated endpoints are fine for already-registered links
      const deps = [l.source, l.target].map((n) => r.objectTypes.get(n)).filter(Boolean);
      const marks = deps.map((t) => t.deprecated);
      deps.forEach((t) => { t.deprecated = null; });
      try { r.registerLinkType(l); } finally { deps.forEach((t, i) => { t.deprecated = marks[i]; }); }
      Object.assign(r.linkTypes.get(l.apiName), { version: saved.version, createdAt: saved.createdAt });
    }
    for (const m of data.metrics || []) {
      const flat = m.computation.ratio ? { ...m, ratio: m.computation.ratio } : { ...m, ...m.computation };
      r.registerMetric(flat);
      Object.assign(r.metrics.get(m.apiName), { version: m.version, createdAt: m.createdAt });
    }
    return r;
  }
}

function matches(obj, filter) {
  if (!filter) return true;
  for (const [k, v] of Object.entries(filter)) {
    if (Array.isArray(v) ? !v.includes(obj[k]) : obj[k] !== v) return false;
  }
  return true;
}

function evalTerm(term, objects) {
  const rows = objects.filter((o) => matches(o, term.filter));
  if (term.aggregation === 'count') return rows.length;
  const vals = rows.map((o) => o[term.property]).filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (term.aggregation === 'sum') return vals.reduce((a, b) => a + b, 0);
  if (!vals.length) return null;
  if (term.aggregation === 'avg') return vals.reduce((a, b) => a + b, 0) / vals.length;
  if (term.aggregation === 'min') return Math.min(...vals);
  return Math.max(...vals);
}
