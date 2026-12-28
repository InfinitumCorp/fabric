import test from 'node:test';
import assert from 'node:assert/strict';
import { OntologyRegistry } from '../ontology/registry.js';
import { seedFabricOntology } from '../ontology/fabric-domain.js';
import { OntologyPolicy, normaliseActor } from '../ontology/policy.js';

const mk = (objects) => new OntologyPolicy(seedFabricOntology(new OntologyRegistry()), { objects });

test('normaliseActor rejects bad actors and copies attributes', () => {
  assert.throws(() => normaliseActor(null), /actor needs an id/);
  assert.throws(() => normaliseActor({ id: '' }), /actor needs an id/);
  assert.throws(() => normaliseActor({ id: 'a', roles: 'x' }), /array of role names/);
  assert.throws(() => normaliseActor({ id: 'a', attributes: [] }), /attributes must be an object/);
  const attrs = { tenantId: 't1' };
  const a = normaliseActor({ id: 'a', roles: ['r', 'r'], attributes: attrs });
  assert.deepEqual(a.roles, ['r']);
  attrs.tenantId = 'x';
  assert.equal(a.attributes.tenantId, 't1');
});

test('policy is default deny and rejects unknown types or properties', () => {
  const p = mk({});
  assert.equal(p.canRead({ id: 'a', roles: ['admin'] }, 'ComputeJob'), false);
  assert.equal(p.canWrite({ id: 'a', roles: ['admin'] }, 'ComputeJob'), false);
  assert.equal(p.rowAllowed({ id: 'a', roles: ['admin'] }, 'ComputeJob', {}), false);
  assert.throws(() => p.setRule('Nope', {}), /unknown object type/);
  assert.throws(() => p.setRule('ComputeJob', { rowScope: { property: 'zzz', attribute: 'x' } }), /rowScope/);
  assert.throws(() => p.setRule('ComputeJob', { columns: { zzz: {} } }), /no property zzz/);
});

test('row scope denies actors without the attribute and honours bypass roles', () => {
  const p = mk({ ComputeJob: { read: ['u', 'ops'], rowScope: { property: 'tenantId', attribute: 'tenantId', bypassRoles: ['ops'] } } });
  const row = { tenantId: 't1' };
  assert.equal(p.rowAllowed({ id: 'a', roles: ['u'], attributes: { tenantId: 't1' } }, 'ComputeJob', row), true);
  assert.equal(p.rowAllowed({ id: 'a', roles: ['u'], attributes: { tenantId: 't2' } }, 'ComputeJob', row), false);
  assert.equal(p.rowAllowed({ id: 'a', roles: ['u'] }, 'ComputeJob', row), false);
  assert.equal(p.rowAllowed({ id: 'o', roles: ['ops'] }, 'ComputeJob', row), true);
  assert.equal(p.rowFilter({ id: 'o', roles: ['ops'] }, 'ComputeJob'), null);
  assert.deepEqual(p.rowFilter({ id: 'a', roles: ['u'], attributes: { tenantId: 't1' } }, 'ComputeJob'), { tenantId: 't1' });
  assert.notEqual(p.rowFilter({ id: 'a', roles: ['u'] }, 'ComputeJob').tenantId, undefined);
});

test('redact drops unreadable columns, keeps the primary key and lists hidden ones', () => {
  const p = mk({ ComputeJob: { read: ['u'], columns: { status: { read: ['admin'] } } } });
  const t = p.registry.objectTypes.get('ComputeJob');
  const row = { [t.primaryKey]: 'j1', status: 'running', _meta: 1 };
  const out = p.redact({ id: 'a', roles: ['u'] }, 'ComputeJob', row);
  assert.equal(out[t.primaryKey], 'j1');
  assert.equal('status' in out, false);
  assert.equal(out._meta, 1);
  assert.deepEqual(out._redacted, ['status']);
  assert.equal(p.redact({ id: 'a', roles: ['admin'] }, 'ComputeJob', row).status, 'running');
  assert.equal(p.redact({ id: 'a', roles: ['u'] }, 'ComputeJob', null), null);
});

test('policy denies read/write for object types without a rule', () => {
  const p = mk({});
  const actor = { id: 'u', roles: ['admin'] };
  assert.equal(p.canRead(actor, 'NoSuchType'), false);
  assert.equal(p.canWrite(actor, 'NoSuchType'), false);
});

test('column overrides beat the sensitive default and canWriteColumn is independent of read', () => {
  const t = new OntologyRegistry();
  seedFabricOntology(t);
  const sensitive = Object.entries(t.objectTypes.get('ComputeJob').properties).find(([, s]) => s.sensitive)?.[0];
  const prop = Object.keys(t.objectTypes.get('ComputeJob').properties).find((k) => k !== t.objectTypes.get('ComputeJob').primaryKey && k !== sensitive);
  const p = mk({ ComputeJob: { read: ['u'], write: ['u'], columns: { [prop]: { read: ['u'], write: ['admin'] } } } });
  const u = { id: 'u1', roles: ['u'] };
  assert.equal(p.canReadColumn(u, 'ComputeJob', prop), true);
  assert.equal(p.canWriteColumn(u, 'ComputeJob', prop), false);
  assert.equal(p.canWriteColumn({ id: 'a', roles: ['admin'] }, 'ComputeJob', prop), true);
  assert.equal(p.canReadColumn(u, 'ComputeJob', 'nonexistent'), false);
  assert.equal(p.redact(u, 'ComputeJob', null), null);
});
