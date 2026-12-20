// FABRIC ontology access policy: RBAC per object type, ABAC row scoping and column-level rules.
// Default deny: an object type with no rule cannot be read or written by anyone.
//
// Actor shape: { id: 'user:alice', roles: ['tenant-user'], attributes: { tenantId: 't1' } }.
//
// Rule shape (per object type):
//   read:     roles that may read rows of this type
//   write:    roles that may change rows of this type (through actions)
//   rowScope: { property, attribute, bypassRoles }  a row is visible/writable only when
//             row[property] === actor.attributes[attribute], unless the actor has a bypass role.
//             property may be the primary key (e.g. Tenant.tenantId).
//   columns:  { prop: { read: [roles], write: [roles] } }  column overrides.
// Properties the registry marks sensitive are readable/writable only by `sensitiveRoles`
// unless a column override says otherwise.

import { OntologyError } from './registry.js';

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const roleList = (v, what) => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((r) => typeof r !== 'string' || !r)) throw new OntologyError(`${what} must be an array of role names`);
  return [...new Set(v)];
};

export function normaliseActor(actor) {
  if (!isPlain(actor) || typeof actor.id !== 'string' || !actor.id) throw new OntologyError('actor needs an id');
  const roles = roleList(actor.roles ?? [], 'actor.roles');
  const attributes = actor.attributes === undefined ? {} : actor.attributes;
  if (!isPlain(attributes)) throw new OntologyError('actor.attributes must be an object');
  return { id: actor.id, roles, attributes: { ...attributes } };
}

export class OntologyPolicy {
  constructor(registry, { objects = {}, sensitiveRoles = ['admin'] } = {}) {
    if (!registry) throw new OntologyError('policy needs a registry');
    this.registry = registry;
    this.sensitiveRoles = roleList(sensitiveRoles, 'sensitiveRoles');
    this.rules = new Map();
    for (const [type, rule] of Object.entries(objects)) this.setRule(type, rule);
  }

  setRule(type, rule) {
    const t = this.registry.objectTypes.get(type);
    if (!t) throw new OntologyError(`policy for unknown object type ${type}`);
    if (!isPlain(rule)) throw new OntologyError(`policy for ${type} must be an object`);
    const out = { read: roleList(rule.read, `${type}.read`), write: roleList(rule.write, `${type}.write`), rowScope: null, columns: {} };
    if (rule.rowScope !== undefined) {
      const rs = rule.rowScope;
      if (!isPlain(rs) || !t.properties[rs.property] || typeof rs.attribute !== 'string' || !rs.attribute) {
        throw new OntologyError(`${type}.rowScope needs a known property and an actor attribute`);
      }
      out.rowScope = { property: rs.property, attribute: rs.attribute, bypassRoles: roleList(rs.bypassRoles, `${type}.rowScope.bypassRoles`) };
    }
    for (const [prop, c] of Object.entries(rule.columns || {})) {
      if (!t.properties[prop]) throw new OntologyError(`${type} has no property ${prop}`);
      if (!isPlain(c)) throw new OntologyError(`${type}.columns.${prop} must be an object`);
      out.columns[prop] = { read: c.read === undefined ? null : roleList(c.read, `${type}.columns.${prop}.read`), write: c.write === undefined ? null : roleList(c.write, `${type}.columns.${prop}.write`) };
    }
    this.rules.set(type, out);
    return this;
  }

  // Tolerates raw actors: missing roles or attributes mean none (so nothing is granted by accident).
  #has(actor, roles) { return Array.isArray(actor?.roles) && actor.roles.some((r) => roles.includes(r)); }
  #attr(actor, name) { const a = actor?.attributes; return isPlain(a) ? a[name] : undefined; }

  canRead(actor, type) { const r = this.rules.get(type); return Boolean(r && this.#has(actor, r.read)); }
  canWrite(actor, type) { const r = this.rules.get(type); return Boolean(r && this.#has(actor, r.write)); }

  // ABAC row check. Rows of a type with no rowScope are visible to anyone the type rule admits.
  rowAllowed(actor, type, row) {
    const r = this.rules.get(type);
    if (!r) return false;
    if (!r.rowScope || this.#has(actor, r.rowScope.bypassRoles)) return true;
    const want = this.#attr(actor, r.rowScope.attribute);
    return want !== undefined && want !== null && row?.[r.rowScope.property] === want;
  }

  // A where-clause fragment that limits a search to the actor's rows, or null for no limit.
  rowFilter(actor, type) {
    const r = this.rules.get(type);
    if (!r?.rowScope || this.#has(actor, r.rowScope.bypassRoles)) return null;
    const want = this.#attr(actor, r.rowScope.attribute);
    return { [r.rowScope.property]: want === undefined || want === null ? { exists: false, eq: '\u0000none' } : want };
  }

  #column(actor, type, prop, mode) {
    const r = this.rules.get(type);
    const spec = this.registry.objectTypes.get(type)?.properties[prop];
    if (!r || !spec) return false;
    const override = r.columns[prop]?.[mode];
    if (override) return this.#has(actor, override);
    return spec.sensitive ? this.#has(actor, this.sensitiveRoles) : true;
  }
  canReadColumn(actor, type, prop) { return this.#column(actor, type, prop, 'read'); }
  canWriteColumn(actor, type, prop) { return this.#column(actor, type, prop, 'write'); }

  // Copy of the row with columns the actor may not read removed; _redacted lists what went.
  // The primary key is always kept so a redacted row can still be addressed.
  redact(actor, type, row) {
    if (!row) return row;
    const t = this.registry.objectTypes.get(type);
    const out = {};
    const hidden = [];
    for (const [k, v] of Object.entries(row)) {
      if (k.startsWith('_') || k === t.primaryKey || this.canReadColumn(actor, type, k)) out[k] = v;
      else hidden.push(k);
    }
    if (hidden.length) out._redacted = hidden.sort();
    return out;
  }
}
