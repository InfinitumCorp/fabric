// FABRIC ontology Action Types: the only governed way agents and APIs change ontology data.
//
// An Action Type is bound to one Object Type and declares:
//   parameters     typed inputs (string, integer, number, boolean, timestamp, enum, object refs, lists)
//   roles          RBAC: actor roles allowed to run it
//   writes         object types its edits may touch (the bound type plus declared side effects)
//   preconditions  named checks over the resolved inputs and live data
//   apply(ctx)     returns a plan: a list of plain edits (create/update/delete/link/unlink)
//
// run() validates the parameters, resolves object references (each must exist and pass the
// policy's row scope), checks preconditions, plans the edits, checks the edits against the policy
// (type write role, row scope before and after, column write rules for the bound type), then
// applies them atomically. dryRun applies the same edits inside store.simulate(), which always
// rolls back, so the preview runs the same schema, cardinality and concurrency checks as a commit.
// Every attempt, including refusals and dry-runs, gets an entry in the store's hash-chained audit log;
// committed edits and their audit entry share one transaction.

import { OntologyError } from './registry.js';
import { normaliseActor } from './policy.js';

const NAME = /^[a-z][a-z0-9_]{1,63}$/;
const PARAM = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;
const SCALARS = new Set(['string', 'integer', 'number', 'boolean', 'timestamp', 'enum']);
const EDIT_OPS = new Set(['create', 'update', 'delete', 'link', 'unlink']);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

// Thrown inside the action transaction to stop it with a governed outcome.
class ActionStop extends Error {
  constructor(outcome, errors) { super(`${outcome}: ${errors.join('; ')}`); this.outcome = outcome; this.errors = errors; }
}

function checkParamSpec(action, name, spec, registry, inList = false) {
  const where = `${action}.${name}`;
  if (!isPlain(spec)) throw new OntologyError(`${where} must be an object`);
  const type = spec.type;
  if (type === 'list') {
    if (inList) throw new OntologyError(`${where}: lists cannot nest`);
    if (!isPlain(spec.items)) throw new OntologyError(`${where} needs items`);
    checkParamSpec(action, `${name}[]`, spec.items, registry, true);
  } else if (type === 'object') {
    if (!registry.objectTypes.has(spec.objectType)) throw new OntologyError(`${where} references unknown object type ${spec.objectType}`);
  } else if (!SCALARS.has(type)) {
    throw new OntologyError(`${where} has unknown type ${type}`);
  }
  if (type === 'enum' && (!Array.isArray(spec.values) || !spec.values.length)) throw new OntologyError(`${where} enum needs values`);
  if (spec.pattern !== undefined && !(spec.pattern instanceof RegExp)) throw new OntologyError(`${where}.pattern must be a RegExp`);
}

function checkValue(name, spec, v, registry, errors) {
  const bad = (msg) => { errors.push(`${name} ${msg}`); };
  switch (spec.type) {
    case 'string':
      if (typeof v !== 'string') return bad('must be a string');
      if (v.length > (spec.maxLength ?? 1000)) return bad(`is longer than ${spec.maxLength ?? 1000}`);
      if (spec.pattern && !spec.pattern.test(v)) return bad('has an invalid format');
      return;
    case 'integer': case 'number': case 'timestamp':
      if (spec.type === 'number' ? !Number.isFinite(v) : !Number.isSafeInteger(v)) return bad(`must be ${spec.type === 'number' ? 'a finite number' : 'an integer'}`);
      if (spec.type === 'timestamp' && v < 0) return bad('must not be negative');
      if (spec.min !== undefined && v < spec.min) return bad(`must be at least ${spec.min}`);
      if (spec.max !== undefined && v > spec.max) return bad(`must be at most ${spec.max}`);
      return;
    case 'boolean':
      if (typeof v !== 'boolean') bad('must be a boolean');
      return;
    case 'enum':
      if (!spec.values.includes(v)) bad(`must be one of ${spec.values.join(', ')}`);
      return;
    case 'object': {
      const t = registry.objectTypes.get(spec.objectType);
      const pkType = t.properties[t.primaryKey].type;
      if (pkType === 'integer' ? !Number.isSafeInteger(v) : typeof v !== 'string' || !v) bad(`must be a ${spec.objectType} ${t.primaryKey}`);
      return;
    }
    case 'list': {
      if (!Array.isArray(v)) return bad('must be an array');
      const max = spec.maxItems ?? 100;
      if (v.length > max) return bad(`has more than ${max} items`);
      v.forEach((item, i) => checkValue(`${name}[${i}]`, spec.items, item, registry, errors));
      if (spec.items.type === 'object' && new Set(v.map(String)).size !== v.length) bad('has duplicate items');
      return;
    }
    default:
      bad('has an unsupported type');
  }
}

// JSON-Schema-ish description of one parameter, for agent tool descriptors.
function schemaOf(spec, registry) {
  const s = {};
  if (spec.description) s.description = spec.description;
  switch (spec.type) {
    case 'string': s.type = 'string'; s.maxLength = spec.maxLength ?? 1000; if (spec.pattern) s.pattern = spec.pattern.source; break;
    case 'integer': case 'timestamp': s.type = 'integer'; break;
    case 'number': s.type = 'number'; break;
    case 'boolean': s.type = 'boolean'; break;
    case 'enum': s.enum = [...spec.values]; break;
    case 'object': {
      const t = registry.objectTypes.get(spec.objectType);
      s.type = t.properties[t.primaryKey].type === 'integer' ? 'integer' : 'string';
      s['x-ontology-object'] = spec.objectType;
      s.description = s.description || `${spec.objectType} ${t.primaryKey}`;
      break;
    }
    case 'list': s.type = 'array'; s.items = schemaOf(spec.items, registry); s.maxItems = spec.maxItems ?? 100; break;
    default: break;
  }
  if (spec.min !== undefined) s.minimum = spec.min;
  if (spec.max !== undefined) s.maximum = spec.max;
  return s;
}

export class ActionEngine {
  constructor({ store, policy, now = () => Date.now() }) {
    if (!store || !policy) throw new OntologyError('ActionEngine needs a store and a policy');
    this.store = store;
    this.policy = policy;
    this.now = now;
    this.actions = new Map();
  }

  get registry() { return this.store.registry; }

  register(def) {
    const reg = this.registry;
    if (!isPlain(def) || !NAME.test(def.apiName || '')) throw new OntologyError('action apiName must be snake_case, 2-64 chars');
    if (this.actions.has(def.apiName)) throw new OntologyError(`action ${def.apiName} already registered`);
    if (!reg.objectTypes.has(def.objectType)) throw new OntologyError(`${def.apiName} is bound to unknown object type ${def.objectType}`);
    if (!Array.isArray(def.roles) || !def.roles.length) throw new OntologyError(`${def.apiName} needs at least one role`);
    const writes = [...new Set([def.objectType, ...(def.writes || [])])];
    for (const w of writes) if (!reg.objectTypes.has(w)) throw new OntologyError(`${def.apiName} writes unknown object type ${w}`);
    const parameters = {};
    for (const [name, spec] of Object.entries(def.parameters || {})) {
      if (!PARAM.test(name)) throw new OntologyError(`${def.apiName} has an invalid parameter name ${name}`);
      checkParamSpec(def.apiName, name, spec, reg);
      parameters[name] = { ...spec };
    }
    const preconditions = def.preconditions || [];
    for (const p of preconditions) {
      if (!isPlain(p) || typeof p.name !== 'string' || typeof p.check !== 'function') throw new OntologyError(`${def.apiName} preconditions need a name and a check function`);
    }
    if (typeof def.apply !== 'function') throw new OntologyError(`${def.apiName} needs an apply(ctx) function`);
    this.actions.set(def.apiName, Object.freeze({
      apiName: def.apiName, displayName: def.displayName || def.apiName, description: def.description || '',
      objectType: def.objectType, roles: [...def.roles], writes, parameters, preconditions: [...preconditions], apply: def.apply,
    }));
    return this;
  }

  list() { return [...this.actions.keys()].sort(); }

  // Tool descriptors for agents (MCP-style): name, description, JSON input schema, who may call.
  describe({ actor } = {}) {
    const who = actor ? normaliseActor(actor) : null;
    const out = [];
    for (const a of [...this.actions.values()].sort((x, y) => x.apiName.localeCompare(y.apiName))) {
      if (who && !who.roles.some((r) => a.roles.includes(r))) continue;
      const properties = {};
      const required = [];
      for (const [n, spec] of Object.entries(a.parameters)) {
        properties[n] = schemaOf(spec, this.registry);
        if (spec.required) required.push(n);
      }
      properties.dryRun = { type: 'boolean', description: 'Plan and validate without committing.' };
      out.push({
        name: `ontology.${a.apiName}`, title: a.displayName, description: a.description, objectType: a.objectType,
        roles: [...a.roles], writes: [...a.writes], supportsDryRun: true,
        inputSchema: { type: 'object', additionalProperties: false, properties, required },
      });
    }
    return out;
  }

  validateParams(apiName, params) {
    const a = this.actions.get(apiName);
    if (!a) return { ok: false, errors: [`unknown action ${apiName}`] };
    const errors = [];
    if (!isPlain(params)) return { ok: false, errors: ['parameters must be an object'] };
    for (const k of Object.keys(params)) if (!a.parameters[k]) errors.push(`unknown parameter ${k}`);
    for (const [n, spec] of Object.entries(a.parameters)) {
      const v = params[n];
      if (v === undefined || v === null) { if (spec.required) errors.push(`${n} is required`); continue; }
      checkValue(n, spec, v, this.registry, errors);
    }
    return { ok: !errors.length, errors };
  }

  // Runs an action. Returns { ok, outcome, action, dryRun, edits, results, errors, audit }.
  // outcome: applied | simulated | denied | invalid | rejected (precondition) | failed (store refused)
  run(apiName, params = {}, { actor, dryRun = false } = {}) {
    let who;
    try { who = normaliseActor(actor); } catch (e) { return this.#finish(apiName, params, { id: 'anonymous', roles: [], attributes: {} }, dryRun, 'denied', [e.message]); }
    const a = this.actions.get(apiName);
    if (!a) return this.#finish(apiName, params, who, dryRun, 'invalid', [`unknown action ${apiName}`]);
    if (!who.roles.some((r) => a.roles.includes(r))) return this.#finish(apiName, params, who, dryRun, 'denied', [`${who.id} lacks a role allowed to run ${apiName}`]);
    const v = this.validateParams(apiName, params);
    if (!v.ok) return this.#finish(apiName, params, who, dryRun, 'invalid', v.errors);

    let planned = [];
    const body = () => {
      const ctx = this.#context(a, params, who);
      const failed = [];
      for (const p of a.preconditions) {
        let ok = false;
        try { ok = p.check(ctx) === true; } catch (e) { failed.push(`${p.name}: ${e.message}`); continue; }
        if (!ok) failed.push(p.message ? `${p.name}: ${p.message}` : p.name);
      }
      if (failed.length) throw new ActionStop('rejected', failed);
      const edits = a.apply(ctx);
      if (!Array.isArray(edits)) throw new OntologyError(`${apiName}.apply must return an array of edits`);
      planned = clone(edits);
      const results = edits.map((e) => this.#applyEdit(a, who, e));
      if (!dryRun) {
        const entry = this.#entry(apiName, params, who, false, 'applied', [], planned);
        return { results, audit: this.store.appendAudit(entry) };
      }
      return { results };
    };
    try {
      const r = dryRun ? this.store.simulate(body) : this.store.transaction(body);
      if (dryRun) return this.#finish(apiName, params, who, true, 'simulated', [], planned, r.results);
      return { ok: true, outcome: 'applied', action: apiName, dryRun: false, edits: planned, results: r.results, errors: [], audit: { seq: r.audit.seq, hash: r.audit.hash } };
    } catch (e) {
      if (e instanceof ActionStop) return this.#finish(apiName, params, who, dryRun, e.outcome, e.errors, planned);
      if (e instanceof OntologyError) return this.#finish(apiName, params, who, dryRun, 'failed', e.errors.length ? e.errors : [e.message], planned);
      throw e;
    }
  }

  #entry(apiName, params, who, dryRun, outcome, errors, edits) {
    return { kind: 'action', action: apiName, mode: dryRun ? 'dry-run' : 'commit', outcome, actor: who, params: clone(params) ?? {}, edits: edits || [], errors };
  }

  #finish(apiName, params, who, dryRun, outcome, errors, edits = [], results = []) {
    const e = this.store.appendAudit(this.#entry(apiName, isPlain(params) ? params : { value: String(params) }, who, dryRun, outcome, errors, edits));
    return { ok: outcome === 'simulated', outcome, action: apiName, dryRun, edits, results, errors, audit: { seq: e.seq, hash: e.hash } };
  }

  // Resolves object parameters (must exist, must be readable and in the actor's row scope).
  #context(a, params, who) {
    const store = this.store;
    const policy = this.policy;
    const resolve = (spec, pk, label) => {
      const row = store.getObject(spec.objectType, pk);
      if (!row) throw new ActionStop('invalid', [`${label}: ${spec.objectType} ${pk} not found`]);
      if (!policy.canRead(who, spec.objectType) || !policy.rowAllowed(who, spec.objectType, row)) {
        throw new ActionStop('denied', [`${label}: ${who.id} may not act on ${spec.objectType} ${pk}`]);
      }
      return row;
    };
    const values = {};
    for (const [n, spec] of Object.entries(a.parameters)) {
      const v = params[n];
      if (v === undefined || v === null) continue;
      if (spec.type === 'object') values[n] = resolve(spec, v, n);
      else if (spec.type === 'list' && spec.items.type === 'object') values[n] = v.map((pk, i) => resolve(spec.items, pk, `${n}[${i}]`));
      else values[n] = clone(v);
    }
    return {
      actor: who,
      params: values,
      now: this.now(),
      get: (type, pk) => store.getObject(type, pk),
      linked: (type, pk, linkType, direction = 'out') => store.neighbours(type, pk, { linkType, direction }).map((n) => n.object),
      metric: (name, opts) => store.metric(name, opts),
    };
  }

  #checkColumns(a, who, type, obj) {
    if (type !== a.objectType) return; // declared side effects on other types are authorised by the action itself
    const denied = Object.keys(obj).filter((k) => !this.policy.canWriteColumn(who, type, k));
    if (denied.length) throw new ActionStop('denied', [`${who.id} may not write ${type}.${denied.join(`, ${type}.`)}`]);
  }

  #checkRow(a, who, type, row, label) {
    if (type !== a.objectType) return;
    if (!this.policy.canWrite(who, type)) throw new ActionStop('denied', [`${who.id} may not write ${type}`]);
    if (!this.policy.rowAllowed(who, type, row)) throw new ActionStop('denied', [`${label} is outside ${who.id}'s row scope`]);
  }

  #applyEdit(a, who, e) {
    const store = this.store;
    if (!isPlain(e) || !EDIT_OPS.has(e.op)) throw new OntologyError(`${a.apiName} planned an invalid edit`);
    if (e.op === 'link' || e.op === 'unlink') {
      const l = this.registry.linkTypes.get(e.linkType);
      if (!l) throw new OntologyError(`unknown link type ${e.linkType}`);
      if (!a.writes.includes(l.source) && !a.writes.includes(l.target)) throw new OntologyError(`${a.apiName} does not declare writes to ${l.source} or ${l.target}`);
      const changed = e.op === 'link' ? store.link(e.linkType, e.source, e.target) : store.unlink(e.linkType, e.source, e.target);
      return { op: e.op, linkType: e.linkType, source: e.source, target: e.target, changed };
    }
    if (!a.writes.includes(e.type)) throw new OntologyError(`${a.apiName} does not declare writes to ${e.type}`);
    if (e.op === 'create') {
      if (!isPlain(e.object)) throw new OntologyError('create edit needs an object');
      this.#checkRow(a, who, e.type, e.object, `new ${e.type}`);
      this.#checkColumns(a, who, e.type, e.object);
      return { op: 'create', type: e.type, after: store.createObject(e.type, e.object) };
    }
    const before = store.getObject(e.type, e.pk);
    if (!before) throw new OntologyError(`${e.type} ${e.pk} not found`);
    this.#checkRow(a, who, e.type, before, `${e.type} ${e.pk}`);
    if (e.op === 'delete') {
      store.deleteObject(e.type, e.pk, { cascade: Boolean(e.cascade) });
      return { op: 'delete', type: e.type, pk: e.pk, before };
    }
    if (!isPlain(e.patch)) throw new OntologyError('update edit needs a patch');
    this.#checkColumns(a, who, e.type, e.patch);
    const after = store.updateObject(e.type, e.pk, e.patch, { expectedRev: e.expectedRev ?? before._rev });
    this.#checkRow(a, who, e.type, after, `${e.type} ${e.pk} after update`);
    return { op: 'update', type: e.type, pk: e.pk, before, after };
  }
}
