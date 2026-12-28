import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OntologyRegistry, OntologyError } from '../ontology/registry.js';
import { seedFabricOntology, OBJECT_TYPES, LINK_TYPES, METRICS } from '../ontology/fabric-domain.js';
import { openOntologyStore } from '../ontology/store.js';

const clock = () => { let t = 1_000; return () => (t += 10); };
const fresh = () => openOntologyStore(null, { registry: seedFabricOntology(new OntologyRegistry({ now: clock() })), now: clock() });

function fill(s) {
  s.createObject('Tenant', { tenantId: 't1', name: 'Acme', plan: 'plus' });
  s.createObject('Tenant', { tenantId: 't2', name: 'Beta', plan: 'free' });
  s.createObject('Node', { nodeId: 'n1', region: 'eu', status: 'online', capacitySlots: 8, usedSlots: 6 });
  s.createObject('Node', { nodeId: 'n2', region: 'eu', status: 'online', capacitySlots: 8, usedSlots: 2 });
  s.createObject('Node', { nodeId: 'n3', region: 'us', status: 'offline', capacitySlots: 16, usedSlots: 0 });
  const jobs = [
    ['j1', 't1', 'succeeded', 100, 5_000], ['j2', 't1', 'failed', 20, 6_000], ['j3', 't1', 'succeeded', 50, 7_000],
    ['j4', 't2', 'succeeded', 10, 8_000], ['j5', 't2', 'cancelled', 0, 9_000], ['j6', 't2', 'running', 5, undefined],
  ];
  for (const [jobId, tenantId, status, gpuSeconds, finishedAt] of jobs) {
    s.createObject('ComputeJob', { jobId, tenantId, status, gpuSeconds, finishedAt });
    s.link('owns', tenantId, jobId);
  }
  s.link('runsOn', 'j1', 'n1');
  s.link('runsOn', 'j6', 'n2');
  s.createObject('Dataset', { datasetId: 'd1', tenantId: 't1', name: 'clicks', classification: 'internal' });
  s.link('reads', 'j1', 'd1');
  s.link('reads', 'j3', 'd1');
}

test('fabric domain: every required type, link and metric is registered and round-trips', () => {
  const r = seedFabricOntology(new OntologyRegistry({ now: clock() }));
  for (const t of ['ComputeJob', 'Node', 'Dataset', 'Model', 'Artifact', 'Tenant']) assert.ok(r.getObjectType(t), t);
  assert.deepEqual(r.listLinkTypes().map((l) => `${l.source}-${l.apiName}-${l.target}`).sort(), [
    'ComputeJob-produces-Artifact', 'ComputeJob-reads-Dataset', 'ComputeJob-runsOn-Node', 'ComputeJob-usesModel-Model', 'Tenant-owns-ComputeJob',
  ]);
  for (const m of ['jobThroughput', 'failureRate', 'nodeUtilisation']) assert.ok(r.getMetric(m), m);
  assert.equal(r.getObjectType('Dataset').properties.uri.sensitive, true);
  const back = OntologyRegistry.fromJSON(JSON.parse(JSON.stringify(r.toJSON())));
  assert.deepEqual(back.toJSON(), r.toJSON());
  assert.equal(OBJECT_TYPES.length, 6);
  assert.equal(LINK_TYPES.length, 5);
  assert.equal(METRICS.length, 4);
});

test('store: create validates, rejects duplicates, bad keys and deprecated types', () => {
  const s = fresh();
  const j = s.createObject('ComputeJob', { jobId: 'j1', tenantId: 't1', status: 'queued' });
  assert.equal(j._rev, 1);
  assert.throws(() => s.createObject('ComputeJob', { jobId: 'j1', tenantId: 't1', status: 'queued' }), /already exists/);
  assert.throws(() => s.createObject('ComputeJob', { jobId: 'j2', tenantId: 't1', status: 'lost' }), /status must be one of/);
  assert.throws(() => s.createObject('ComputeJob', { jobId: 'j2', status: 'queued' }), /tenantId is required/);
  assert.throws(() => s.createObject('ComputeJob', { jobId: 'j2', tenantId: 't1', status: 'queued', extra: 1 }), /unknown property extra/);
  assert.throws(() => s.createObject('Nope', { a: 1 }), /unknown object type/);
  s.registry.deprecateObjectType('Model', 'replaced by registry v2');
  assert.throws(() => s.createObject('Model', { modelId: 'm1', name: 'x' }), /deprecated/);
  s.close();
});

test('store: update merges, clears optionals with null, guards the primary key and revisions', () => {
  const s = fresh();
  s.createObject('ComputeJob', { jobId: 'j1', tenantId: 't1', status: 'queued', error: 'none' });
  const u = s.updateObject('ComputeJob', 'j1', { status: 'running', error: null }, { expectedRev: 1 });
  assert.equal(u.status, 'running');
  assert.equal(u._rev, 2);
  assert.equal('error' in u, false);
  assert.throws(() => s.updateObject('ComputeJob', 'j1', { status: 'failed' }, { expectedRev: 1 }), /rev 2, not 1/);
  assert.throws(() => s.updateObject('ComputeJob', 'j1', { jobId: 'j9' }), /primary key/);
  assert.throws(() => s.updateObject('ComputeJob', 'j1', { tenantId: null }), /tenantId is required/);
  assert.throws(() => s.updateObject('ComputeJob', 'j1', { status: 'lost' }), /must be one of/);
  assert.throws(() => s.updateObject('ComputeJob', 'nope', { status: 'failed' }), /not found/);
  assert.equal(s.getObject('ComputeJob', 'j1')._rev, 2);
  s.close();
});

test('store: links enforce endpoint existence, types and cardinality', () => {
  const s = fresh();
  fill(s);
  // runsOn is many-to-one: a job sits on one node
  assert.throws(() => s.link('runsOn', 'j1', 'n2'), /source already has a link/);
  // owns is one-to-many: a job has one owner
  assert.throws(() => s.link('owns', 't2', 'j1'), /target already has a link/);
  assert.throws(() => s.link('runsOn', 'j1', 'ghost'), /Node ghost not found/);
  assert.throws(() => s.link('nope', 'j1', 'n1'), /unknown link type/);
  assert.equal(s.link('runsOn', 'j1', 'n1'), false, 'same link twice is a no-op');
  // many-to-many takes any number on both sides
  s.createObject('Dataset', { datasetId: 'd2', tenantId: 't1', name: 'views', classification: 'public' });
  assert.equal(s.link('reads', 'j1', 'd2'), true);
  // moving a job: unlink then link
  assert.equal(s.unlink('runsOn', 'j1', 'n1'), true);
  assert.equal(s.link('runsOn', 'j1', 'n2'), true);
  assert.deepEqual(s.stats().links, { owns: 6, reads: 3, runsOn: 2 });
  s.close();
});

test('store: delete refuses while linked, cascade removes the links', () => {
  const s = fresh();
  fill(s);
  assert.throws(() => s.deleteObject('Node', 'n1'), /still has links/);
  assert.equal(s.deleteObject('Node', 'n1', { cascade: true }), true);
  assert.equal(s.getObject('Node', 'n1'), null);
  assert.deepEqual(s.neighbours('ComputeJob', 'j1', { linkType: 'runsOn' }), []);
  assert.equal(s.deleteObject('Node', 'n1'), false);
  s.close();
});

test('store: filtered search with operators, ordering and paging', () => {
  const s = fresh();
  fill(s);
  const ids = (rows) => rows.map((r) => r.jobId);
  assert.deepEqual(ids(s.findObjects('ComputeJob', { where: { tenantId: 't1' } })), ['j1', 'j2', 'j3']);
  assert.deepEqual(ids(s.findObjects('ComputeJob', { where: { status: ['failed', 'cancelled'] } })), ['j2', 'j5']);
  assert.deepEqual(ids(s.findObjects('ComputeJob', { where: { gpuSeconds: { gte: 20, lt: 100 } } })), ['j2', 'j3']);
  assert.deepEqual(ids(s.findObjects('ComputeJob', { where: { finishedAt: { exists: false } } })), ['j6']);
  assert.deepEqual(ids(s.findObjects('ComputeJob', { orderBy: 'gpuSeconds', desc: true, limit: 2 })), ['j1', 'j3']);
  assert.deepEqual(ids(s.findObjects('ComputeJob', { orderBy: 'gpuSeconds', desc: true, limit: 2, offset: 2 })), ['j2', 'j4']);
  assert.deepEqual(s.findObjects('Tenant', { where: { name: { contains: 'acm' } } }).map((t) => t.tenantId), ['t1']);
  assert.equal(s.countObjects('ComputeJob', { where: { status: { ne: 'succeeded' } } }), 3);
  assert.throws(() => s.findObjects('ComputeJob', { where: { nope: 1 } }), /no property nope/);
  assert.throws(() => s.findObjects('ComputeJob', { where: { status: { like: 'x' } } }), /unknown operator/);
  // property names travel as bound json paths, so hostile input cannot reach the SQL text
  assert.throws(() => s.findObjects('ComputeJob', { orderBy: "status'); DROP TABLE ont_objects; --" }), OntologyError);
  assert.equal(s.countObjects('ComputeJob'), 6);
  s.close();
});

test('store: neighbours follow links both ways', () => {
  const s = fresh();
  fill(s);
  const n = s.neighbours('ComputeJob', 'j1');
  assert.deepEqual(n.map((x) => `${x.direction}:${x.linkType}:${x.type}`).sort(), ['in:owns:Tenant', 'out:reads:Dataset', 'out:runsOn:Node']);
  assert.deepEqual(s.neighbours('Dataset', 'd1', { direction: 'in' }).map((x) => x.object.jobId), ['j1', 'j3']);
  assert.deepEqual(s.neighbours('Tenant', 't2', { linkType: 'owns', direction: 'out' }).map((x) => x.object.jobId), ['j4', 'j5', 'j6']);
  assert.throws(() => s.neighbours('Tenant', 't2', { direction: 'sideways' }), /direction/);
  s.close();
});

test('store: governed metrics over stored instances, with a scoping filter', () => {
  const s = fresh();
  fill(s);
  assert.deepEqual(s.metric('jobThroughput'), { metric: 'jobThroughput', unit: 'jobs', value: 3, rows: 6 });
  assert.equal(s.metric('failureRate').value, 1 / 4);
  assert.equal(s.metric('failureRate', { where: { tenantId: 't2' } }).value, 0);
  assert.equal(s.metric('nodeUtilisation').value, 8 / 16, 'offline node excluded');
  assert.equal(s.metric('gpuSecondsTotal').value, 185);
  assert.equal(s.metric('jobThroughput', { where: { finishedAt: { gte: 6_500 } } }).value, 2);
  assert.throws(() => s.metric('nope'), /unknown metric/);
  s.close();
});

test('store: file round-trip keeps registry, objects and links', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-ont-'));
  const file = path.join(dir, 'ontology.db');
  try {
    const s = openOntologyStore(file, { registry: seedFabricOntology() });
    fill(s);
    s.updateObject('Node', 'n2', { usedSlots: 4 });
    const before = { stats: s.stats(), reg: s.registry.toJSON() };
    s.close();
    const r = openOntologyStore(file);
    assert.deepEqual(r.registry.toJSON(), before.reg);
    assert.deepEqual(r.stats(), before.stats);
    assert.equal(r.getObject('Node', 'n2').usedSlots, 4);
    assert.equal(r.getObject('Node', 'n2')._rev, 2);
    assert.equal(r.metric('nodeUtilisation').value, 10 / 16);
    assert.throws(() => r.link('runsOn', 'j1', 'n2'), /source already has a link/, 'cardinality still enforced after reload');
    r.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: replaceRegistry refuses a schema the stored rows do not fit', () => {
  const s = fresh();
  fill(s);
  const next = OntologyRegistry.fromJSON(s.registry.toJSON());
  const tenant = next.getObjectType('Tenant');
  next.updateObjectType({ ...tenant, properties: { ...tenant.properties, region: { type: 'string', required: true } } }, { breaking: true });
  assert.throws(() => s.replaceRegistry(next), /stored data does not fit/);
  const ok = OntologyRegistry.fromJSON(s.registry.toJSON());
  ok.updateObjectType({ ...tenant, properties: { ...tenant.properties, region: 'string' } });
  s.replaceRegistry(ok);
  assert.equal(s.registry.getObjectType('Tenant').version, 2);
  s.close();
});

test('store: exists/in operators and unknown where property', () => {
  const s = fresh();
  fill(s);
  const ids = (rows) => rows.map((r) => r.jobId);
  assert.deepEqual(ids(s.findObjects('ComputeJob', { where: { finishedAt: { exists: false } } })), ['j6']);
  assert.deepEqual(ids(s.findObjects('ComputeJob', { where: { status: { in: ['failed', 'running'] } } })), ['j2', 'j6']);
  assert.throws(() => s.findObjects('ComputeJob', { where: { nope: 1 } }), OntologyError);
});

test('store: traverse respects depth limits, rejects bad depth and reports shallowest hops', () => {
  const s = fresh();
  fill(s);
  const one = s.traverse('Tenant', 't1', { maxDepth: 1, direction: 'out' });
  assert.deepEqual(one.results.map((r) => r.pk).sort(), ['j1', 'j2', 'j3']);
  assert.ok(one.results.every((r) => r.depth === 1));
  const two = s.traverse('Tenant', 't1', { maxDepth: 2, direction: 'out' });
  const n1 = two.results.find((r) => r.pk === 'n1');
  assert.equal(n1.depth, 2);
  assert.ok(two.results.length > one.results.length);
  assert.throws(() => s.traverse('Tenant', 't1', { maxDepth: 0 }), /maxDepth/);
  assert.throws(() => s.traverse('Tenant', 't1', { maxDepth: 'x' }), /maxDepth/);
  s.close();
});

test('store: groupBy and contains inputs are validated before any query runs', () => {
  const s = fresh();
  fill(s);
  assert.throws(() => s.metricGroupBy('jobThroughput', { groupBy: [] }), /1 to 4 properties/);
  assert.throws(() => s.metricGroupBy('jobThroughput', { groupBy: ['a', 'b', 'c', 'd', 'e'] }), /1 to 4 properties/);
  assert.throws(() => s.metricGroupBy('jobThroughput', { groupBy: 'nope' }), /has no property nope/);
  assert.throws(() => s.metricGroupBy('jobThroughput', { groupBy: 7 }), /has no property 7/);
  assert.throws(() => s.metricGroupBy('noSuchMetric', { groupBy: 'tenantId' }), /unknown metric/);
  assert.throws(() => s.findObjects('Tenant', { where: { plan: { contains: 5 } } }), /contains needs a string/);
  assert.throws(() => s.findObjects('ComputeJob', { where: { gpuSeconds: { contains: 'x' } } }), /contains needs a string/);
  assert.throws(() => s.findObjects('Tenant', { where: { plan: { bogus: 1 } } }), /unknown operator bogus/);
});

test('store: transaction() is atomic, nested failures roll back only the inner unit, outer failure rolls back all', () => {
  const s = fresh();
  s.createObject('Tenant', { tenantId: 't1', name: 'Acme', plan: 'plus' });
  // inner failure caught by outer: outer writes survive, inner writes vanish
  s.transaction(() => {
    s.createObject('Tenant', { tenantId: 't2', name: 'Beta', plan: 'free' });
    assert.throws(() => s.transaction(() => {
      s.createObject('Tenant', { tenantId: 't3', name: 'Gamma', plan: 'free' });
      throw new Error('inner boom');
    }), /inner boom/);
  });
  assert.ok(s.getObject('Tenant', 't2'));
  assert.equal(s.getObject('Tenant', 't3'), null);
  // outer failure discards everything it wrote, including committed inner savepoints
  assert.throws(() => s.transaction(() => {
    s.transaction(() => s.createObject('Tenant', { tenantId: 't4', name: 'Delta', plan: 'free' }));
    s.updateObject('Tenant', 't1', { name: 'Changed' });
    throw new Error('outer boom');
  }), /outer boom/);
  assert.equal(s.getObject('Tenant', 't4'), null);
  assert.equal(s.getObject('Tenant', 't1').name, 'Acme');
  // store still usable after rollbacks
  s.createObject('Tenant', { tenantId: 't5', name: 'Eps', plan: 'free' });
  assert.ok(s.getObject('Tenant', 't5'));
  s.close();
});
