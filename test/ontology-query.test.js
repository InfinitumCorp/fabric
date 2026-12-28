import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OntologyRegistry } from '../ontology/registry.js';
import { seedFabricOntology } from '../ontology/fabric-domain.js';
import { openOntologyStore } from '../ontology/store.js';

const clock = () => { let t = 1_000; return () => (t += 10); };
const open = (file = null) => openOntologyStore(file, { registry: seedFabricOntology(new OntologyRegistry({ now: clock() })), now: clock() });

// t1 owns j1..j3, t2 owns j4..j6. j1 and j4 share node n1; j6 is on n2. j1 and j3 read d1.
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
  s.link('runsOn', 'j4', 'n1');
  s.link('runsOn', 'j6', 'n2');
  s.createObject('Dataset', { datasetId: 'd1', tenantId: 't1', name: 'clicks', classification: 'internal' });
  s.link('reads', 'j1', 'd1');
  s.link('reads', 'j3', 'd1');
}

const ids = (res) => res.results.map((r) => `${r.depth}:${r.type}/${r.pk}`);

test('traverse: breadth-first, shallowest depth wins, each object once, with hop paths', () => {
  const s = open(); fill(s);
  assert.deepEqual(ids(s.traverse('Tenant', 't1', { maxDepth: 1 })), ['1:ComputeJob/j1', '1:ComputeJob/j2', '1:ComputeJob/j3']);
  const r = s.traverse('Tenant', 't1', { maxDepth: 2 });
  assert.deepEqual(ids(r), ['1:ComputeJob/j1', '1:ComputeJob/j2', '1:ComputeJob/j3', '2:Node/n1', '2:Dataset/d1']);
  const d1 = r.results.find((x) => x.pk === 'd1');
  assert.deepEqual(d1.path, [
    { linkType: 'owns', direction: 'out', type: 'ComputeJob', pk: 'j1' },
    { linkType: 'reads', direction: 'out', type: 'Dataset', pk: 'd1' },
  ]);
  assert.equal(d1.object.name, 'clicks');
  assert.equal(r.truncated, false);
  // Four hops reach the other tenant through the shared node.
  const far = s.traverse('Tenant', 't1', { maxDepth: 4, types: 'Tenant' });
  assert.deepEqual(ids(far), ['4:Tenant/t2']);
  assert.deepEqual(far.results[0].path.map((h) => `${h.linkType}:${h.direction}:${h.pk}`), ['owns:out:j1', 'runsOn:out:n1', 'runsOn:in:j4', 'owns:in:t2']);
  assert.deepEqual(ids(s.traverse('Tenant', 't1', { maxDepth: 3, types: 'Tenant' })), []);
  s.close();
});

test('traverse: direction, link filter, limits and bad input', () => {
  const s = open(); fill(s);
  assert.deepEqual(ids(s.traverse('Node', 'n1', { maxDepth: 3, direction: 'out' })), []);
  assert.deepEqual(ids(s.traverse('Node', 'n1', { maxDepth: 3, direction: 'in' })), ['1:ComputeJob/j1', '1:ComputeJob/j4', '2:Tenant/t1', '2:Tenant/t2'], 'in is followed at every hop');
  assert.deepEqual(ids(s.traverse('ComputeJob', 'j1', { maxDepth: 3, linkTypes: ['reads'] })), ['1:Dataset/d1', '2:ComputeJob/j3']);
  const capped = s.traverse('Tenant', 't1', { maxDepth: 2, limit: 2 });
  assert.equal(capped.results.length, 2);
  assert.equal(capped.truncated, true);
  assert.equal(s.traverse('Tenant', 't1', { maxDepth: 99 }).maxDepth, 6, 'depth is capped');
  assert.throws(() => s.traverse('Tenant', 't1', { maxDepth: 0 }), /maxDepth/);
  assert.throws(() => s.traverse('Tenant', 'nope'), /not found/);
  assert.throws(() => s.traverse('Tenant', 't1', { linkTypes: ['bogus'] }), /unknown link type/);
  assert.throws(() => s.traverse('Tenant', 't1', { types: ['Bogus'] }), /unknown object type/);
  assert.throws(() => s.traverse('Tenant', 't1', { direction: 'up' }), /direction/);
  s.close();
});

test('paths: every simple path within the depth limit, shortest first', () => {
  const s = open(); fill(s);
  const p = s.paths('Tenant', 't1', 'Dataset', 'd1', { maxDepth: 3 });
  assert.deepEqual(p.paths.map((x) => x.hops.map((h) => h.pk).join('>')), ['j1>d1', 'j3>d1']);
  assert.ok(p.paths.every((x) => x.length === 2));
  assert.deepEqual(s.paths('Tenant', 't1', 'Dataset', 'd1', { maxDepth: 1 }).paths, []);
  const cross = s.paths('Tenant', 't1', 'Tenant', 't2', { maxDepth: 6 });
  assert.deepEqual(cross.paths.map((x) => x.length), [4, 6], 'direct via the shared node, and the detour through d1');
  assert.deepEqual(cross.paths[1].hops.map((h) => h.pk), ['j3', 'd1', 'j1', 'n1', 'j4', 't2']);
  assert.equal(s.paths('Tenant', 't1', 'Tenant', 't2', { maxDepth: 4 }).paths.length, 1);
  assert.deepEqual(s.paths('Tenant', 't1', 'Tenant', 't2', { maxDepth: 6, linkTypes: ['owns', 'reads'] }).paths, [], 'without runsOn the tenants are disconnected');
  assert.deepEqual(s.paths('Tenant', 't1', 'Tenant', 't1').paths, [{ length: 0, hops: [] }]);
  const one = s.paths('Tenant', 't1', 'Dataset', 'd1', { maxDepth: 3, maxPaths: 1 });
  assert.equal(one.paths.length, 1);
  assert.equal(one.truncated, true);
  assert.throws(() => s.paths('Tenant', 't1', 'Node', 'n9'), /not found/);
  s.close();
});

test('metricGroupBy: governed metric split by property, totals match the ungrouped metric', () => {
  const s = open(); fill(s);
  const byTenant = s.metricGroupBy('jobThroughput', { groupBy: 'tenantId' });
  assert.deepEqual(byTenant.groups, [
    { key: { tenantId: 't1' }, value: 2, rows: 3 },
    { key: { tenantId: 't2' }, value: 1, rows: 3 },
  ]);
  assert.equal(byTenant.total, s.metric('jobThroughput').value);
  const fr = s.metricGroupBy('failureRate', { groupBy: ['tenantId'] });
  assert.deepEqual(fr.groups.map((g) => [g.key.tenantId, g.value]), [['t1', 1 / 3], ['t2', 0]]);
  assert.equal(fr.total, s.metric('failureRate').value);
  const util = s.metricGroupBy('nodeUtilisation', { groupBy: 'region' });
  assert.deepEqual(util.groups.map((g) => [g.key.region, g.value]), [['eu', 8 / 16], ['us', null]]);
  const scoped = s.metricGroupBy('gpuSecondsTotal', { groupBy: 'status', where: { tenantId: 't1' } });
  assert.deepEqual(scoped.groups.map((g) => [g.key.status, g.value]), [['failed', 20], ['succeeded', 150]]);
  assert.equal(scoped.rows, 3);
  s.close();
});

test('metricGroupBy: time buckets, missing values group last, multi-key, bad input refused', () => {
  const s = open(); fill(s);
  const hourly = s.metricGroupBy('jobThroughput', { groupBy: 'finishedAt', bucketMs: 2_000 });
  assert.deepEqual(hourly.groups.map((g) => [g.key.finishedAt, g.value, g.rows]), [[4_000, 1, 1], [6_000, 1, 2], [8_000, 1, 2], [null, 0, 1]]);
  const two = s.metricGroupBy('gpuSecondsTotal', { groupBy: ['tenantId', 'status'] });
  assert.equal(two.groups.length, 5);
  assert.deepEqual(two.groups[0], { key: { tenantId: 't1', status: 'failed' }, value: 20, rows: 1 });
  assert.equal(two.groups.reduce((a, g) => a + g.value, 0), two.total);
  assert.throws(() => s.metricGroupBy('nope', { groupBy: 'tenantId' }), /unknown metric/);
  assert.throws(() => s.metricGroupBy('jobThroughput', { groupBy: 'nope' }), /no property/);
  assert.throws(() => s.metricGroupBy('jobThroughput', {}), /no property/);
  assert.throws(() => s.metricGroupBy('jobThroughput', { groupBy: ['tenantId', 'tenantId'] }), /distinct/);
  assert.throws(() => s.metricGroupBy('jobThroughput', { groupBy: 'tenantId', bucketMs: 1_000 }), /numeric or timestamp/);
  assert.throws(() => s.metricGroupBy('jobThroughput', { groupBy: 'finishedAt', bucketMs: -5 }), /positive integer/);
  assert.throws(() => s.metricGroupBy('jobThroughput', { groupBy: 'tenantId', where: { tenantId: { like: 'x' } } }), /unknown operator/);
  s.close();
});

test('query engine: traversal and grouped metrics survive a reopen from disk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-ontq-'));
  const file = path.join(dir, 'ont.db');
  try {
    const a = open(file); fill(a);
    const before = [ids(a.traverse('Tenant', 't1', { maxDepth: 4 })), a.metricGroupBy('failureRate', { groupBy: 'tenantId' }).groups];
    a.close();
    const b = openOntologyStore(file, { now: clock() });
    assert.deepEqual([ids(b.traverse('Tenant', 't1', { maxDepth: 4 })), b.metricGroupBy('failureRate', { groupBy: 'tenantId' }).groups], before);
    b.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('metric: where narrows rows and an unknown metric is refused', () => {
  const s = open(); fill(s);
  const t1 = s.metric('gpuSecondsTotal', { where: { tenantId: 't1' } });
  assert.equal(t1.value, 170);
  assert.equal(s.metric('failureRate', { where: { tenantId: 't2' } }).value, 0);
  assert.throws(() => s.metric('noSuchMetric'));
  s.close();
});
