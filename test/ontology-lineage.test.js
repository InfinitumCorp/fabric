import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OntologyRegistry, OntologyError } from '../ontology/registry.js';
import { seedFabricOntology, seedFabricLineage, LINEAGE } from '../ontology/fabric-domain.js';
import { openLineageGraph, registryLineage, parseNodeId } from '../ontology/lineage.js';

const clock = () => { let t = 1_000; return () => (t += 10); };
const registry = () => seedFabricOntology(new OntologyRegistry({ now: clock() }));
const seeded = (file = null) => seedFabricLineage(openLineageGraph(file, { now: clock() }), registry());

test('lineage: node ids are validated by kind', () => {
  assert.deepEqual(parseNodeId('field:ComputeJob.status'), { kind: 'field', name: 'ComputeJob.status' });
  for (const bad of ['ComputeJob', 'table:x', 'field:', 'field:a b', 42, null]) assert.throws(() => parseNodeId(bad), OntologyError, String(bad));
  const g = openLineageGraph(null, { now: clock() });
  assert.throws(() => g.addNode({ id: 'object:X', meta: [] }), /meta must be an object/);
  assert.throws(() => g.addNode({ id: 'object:X' }, { actor: '' }), /actor/);
  g.close();
});

test('lineage: registry sync derives field -> object, field -> metric and object -> link edges', () => {
  const r = registry();
  const want = registryLineage(r);
  assert.ok(want.edges.some((e) => e.from === 'field:ComputeJob.status' && e.to === 'metric:failureRate'));
  assert.ok(want.edges.some((e) => e.from === 'field:Node.usedSlots' && e.to === 'metric:nodeUtilisation'));
  assert.ok(want.edges.some((e) => e.from === 'field:ComputeJob.gpuSeconds' && e.to === 'metric:gpuSecondsTotal'));
  assert.ok(want.edges.some((e) => e.from === 'object:Tenant' && e.to === 'link:owns'));
  const g = openLineageGraph(null, { now: clock() });
  const first = g.syncFromRegistry(r);
  assert.equal(first.edgesAdded, want.edges.length);
  assert.equal(first.nodesAdded, want.nodes.length);
  const again = g.syncFromRegistry(r);
  assert.deepEqual(again, { nodesAdded: 0, edgesAdded: 0, nodesRemoved: 0, edgesRemoved: 0, kept: [] }, 'sync is idempotent');
  assert.equal(g.getNode('metric:failureRate').derived, true);
  g.close();
});

test('lineage: field-level impact analysis reaches metrics, consumers and agents with depth and path', () => {
  const g = seeded();
  const imp = g.impact('column:scheduler-db.jobs.state');
  // job-sync maps several columns at once, so a change to jobs.state conservatively reaches
  // every metric fed by any field job-sync writes (gpuSecondsTotal included).
  assert.deepEqual(imp.byKind.metric, ['metric:failureRate', 'metric:gpuSecondsTotal', 'metric:jobThroughput']);
  assert.deepEqual(imp.byKind.consumer, ['consumer:ops-dashboard']);
  assert.deepEqual(imp.byKind.agent, ['agent:capacity-planner']);
  const fr = imp.nodes.find((n) => n.id === 'metric:failureRate');
  assert.equal(fr.depth, 3);
  assert.deepEqual(fr.path, ['column:scheduler-db.jobs.state', 'transform:job-sync', 'field:ComputeJob.status', 'metric:failureRate']);
  // Field-level precision: asking about the ontology field itself only reaches its own metric.
  const fieldImp = g.impact('field:ComputeJob.gpuSeconds');
  assert.deepEqual(fieldImp.byKind.metric, ['metric:gpuSecondsTotal']);
  assert.equal(fieldImp.byKind.consumer, undefined, 'nobody consumes gpuSecondsTotal yet');
  // depth limit
  assert.deepEqual(g.impact('column:scheduler-db.jobs.state', { maxDepth: 1 }).nodes.map((n) => n.id), ['transform:job-sync']);
  // kind filter
  assert.deepEqual(g.impact('source:node-telemetry', { kinds: ['agent', 'consumer'] }).nodes.map((n) => n.id), ['agent:capacity-planner', 'consumer:ops-dashboard']);
  g.close();
});

test('lineage: upstream provenance of a metric goes back to the source systems', () => {
  const g = seeded();
  const up = g.upstream('metric:nodeUtilisation').map((n) => n.id);
  for (const id of ['field:Node.usedSlots', 'field:Node.capacitySlots', 'field:Node.status', 'transform:node-sync', 'source:node-telemetry']) assert.ok(up.includes(id), id);
  assert.ok(!up.includes('source:scheduler-db'));
  assert.deepEqual(g.upstream('agent:capacity-planner', { kinds: ['source'] }).map((n) => n.id), ['source:node-telemetry', 'source:scheduler-db']);
  g.close();
});

test('lineage: cycles, self-loops and dangling endpoints are refused and nothing is half-written', () => {
  const g = seeded();
  const before = g.edges().length;
  assert.throws(() => g.addEdge({ from: 'consumer:ops-dashboard', to: 'source:scheduler-db' }), /cycle/);
  assert.throws(() => g.addEdge({ from: 'metric:failureRate', to: 'metric:failureRate' }), /self-loop/);
  assert.throws(() => g.addEdge({ from: 'source:nowhere', to: 'transform:job-sync' }), /not found/);
  // agent feedback loops back into a source only indirectly: agent -> feedback is fine,
  // feedback -> scheduler-db would close a cycle through the whole pipeline.
  assert.equal(g.addEdge({ from: 'agent:capacity-planner', to: 'source:feedback', toNode: {} }), true);
  assert.throws(() => g.addEdge({ from: 'source:feedback', to: 'source:scheduler-db' }), /cycle/);
  assert.ok(g.getNode('source:feedback'));
  assert.throws(() => g.addEdge({ from: 'consumer:ops-dashboard', to: 'source:zzz', toNode: {}, relation: 'bad relation' }), /relation/);
  assert.equal(g.getNode('source:zzz'), null, 'inline node rolled back with the refused edge');
  assert.equal(g.edges().length, before + 1);
  assert.equal(g.addEdge({ from: 'agent:capacity-planner', to: 'source:feedback' }), false, 'duplicate edge is a no-op');
  g.close();
});

test('lineage: derived lineage follows registry changes but keeps hand-recorded edges', () => {
  const r = registry();
  const g = openLineageGraph(null, { now: clock() });
  seedFabricLineage(g, r);
  r.registerMetric({ apiName: 'regionCapacity', objectType: 'Node', aggregation: 'sum', property: 'capacitySlots', filter: { region: 'eu' } });
  const add = g.syncFromRegistry(r);
  assert.equal(add.nodesAdded, 1);
  assert.equal(add.edgesAdded, 2);
  assert.ok(g.impact('field:Node.region').byKind.metric.includes('metric:regionCapacity'));
  // a derived node/edge cannot be hand-removed
  assert.throws(() => g.removeEdge('field:Node.region', 'metric:regionCapacity'), /derived/);
  assert.throws(() => g.removeNode('metric:regionCapacity'), /derived/);
  // a new registry without that metric: derived edges go; node kept while hand edges still use it
  g.addEdge({ from: 'metric:regionCapacity', to: 'consumer:eu-report', toNode: {} });
  const r2 = registry();
  const res = g.syncFromRegistry(r2);
  assert.equal(res.edgesRemoved, 2);
  assert.deepEqual(res.kept, ['metric:regionCapacity']);
  g.removeEdge('metric:regionCapacity', 'consumer:eu-report');
  assert.equal(g.syncFromRegistry(r2).nodesRemoved, 1);
  assert.equal(g.getNode('metric:regionCapacity'), null);
  // a node with edges needs force
  assert.throws(() => g.removeNode('consumer:ops-dashboard'), /still has lineage edges/);
  assert.equal(g.removeNode('consumer:ops-dashboard', { force: true }), true);
  assert.equal(g.edges({ to: 'consumer:ops-dashboard' }).length, 0);
  g.close();
});

test('lineage: audit events are timestamped, attributed and append-only', () => {
  const g = seeded();
  const ev = g.events({ subject: 'transform:job-sync->field:ComputeJob.status' });
  assert.equal(ev.length, 1);
  assert.equal(ev[0].actor, 'fabric-seed');
  assert.equal(ev[0].op, 'edge.add');
  assert.ok(ev[0].at > 1_000);
  const e = g.edges({ from: 'transform:job-sync', to: 'field:ComputeJob.status' })[0];
  assert.equal(e.recordedBy, 'fabric-seed');
  assert.equal(e.derived, false);
  const all = g.events({ limit: 5000 });
  for (let i = 1; i < all.length; i++) assert.ok(all[i].seq > all[i - 1].seq && all[i].at >= all[i - 1].at);
  g.close();
});

test('lineage: persists to SQLite, reopens intact, and the event log rejects tampering', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-lineage-'));
  const file = path.join(dir, 'ont.db');
  try {
    const g = seeded(file);
    const edges = g.edges();
    const events = g.events({ limit: 5000 });
    g.close();
    const g2 = openLineageGraph(file, { now: clock() });
    assert.deepEqual(g2.edges(), edges);
    assert.deepEqual(g2.events({ limit: 5000 }), events);
    assert.equal(g2.impact('source:scheduler-db').byKind.agent[0], 'agent:capacity-planner');
    g2.close();
    const raw = new DatabaseSync(file);
    assert.throws(() => raw.exec("UPDATE ont_lineage_events SET actor = 'mallory'"), /append-only/);
    assert.throws(() => raw.exec('DELETE FROM ont_lineage_events'), /append-only/);
    raw.close();
    assert.equal(LINEAGE.length > 0, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseNodeId error lists valid kinds; registryLineage is deterministic', () => {
  assert.throws(() => parseNodeId('table:x'), /expected <kind>:<name>.*source/);
  const a = JSON.stringify(registryLineage(registry()));
  const b = JSON.stringify(registryLineage(registry()));
  assert.equal(a, b);
});

test('lineage: impact at maxDepth=1 is a subset of full impact', () => {
  const g = seeded();
  const start = g.listNodes()[0].id;
  const shallow = g.impact(start, { maxDepth: 1 });
  const deep = g.impact(start);
  const ids = (x) => (Array.isArray(x) ? x : x.nodes || x.impacted || []).map((n) => n.id || n);
  const d = new Set(ids(deep));
  for (const id of ids(shallow)) assert.ok(d.has(id), id);
  g.close();
});

test('lineage: listNodes kind filter returns only that kind and rejects unknown kinds', () => {
  const g = seeded();
  const all = g.listNodes();
  const objs = g.listNodes({ kind: 'object' });
  assert.ok(objs.length > 0 && objs.length < all.length);
  assert.ok(objs.every((n) => n.id.startsWith('object:')));
  assert.throws(() => g.listNodes({ kind: 'bogus' }));
  g.close();
});

test('lineage: upstream of a metric includes its source fields and respects maxDepth', () => {
  const g = seeded();
  const ids = (x) => (Array.isArray(x) ? x : x.nodes || []).map((n) => n.id || n);
  const up = ids(g.upstream('metric:failureRate'));
  assert.ok(up.includes('field:ComputeJob.status'));
  const shallow = ids(g.upstream('metric:failureRate', { maxDepth: 1 }));
  for (const id of shallow) assert.ok(up.includes(id), id);
  assert.ok(!up.includes('metric:failureRate'));
  g.close();
});

test('lineage: events page by sinceSeq/limit, impact kinds filter, duplicate edges are idempotent', () => {
  const g = seeded();
  const all = g.events({ limit: 5000 });
  assert.ok(all.length > 3);
  const page = g.events({ sinceSeq: all[1].seq, limit: 2 });
  assert.deepEqual(page.map((e) => e.seq), [all[2].seq, all[3].seq]);
  assert.equal(g.events({ sinceSeq: all[all.length - 1].seq }).length, 0);
  assert.equal(g.events({ limit: 0 }).length > 0, true);

  const full = g.impact('field:ComputeJob.status');
  const kind = full.nodes[0].kind;
  const only = g.impact('field:ComputeJob.status', { kinds: [kind] });
  assert.ok(only.count > 0 && only.count <= full.count);
  assert.ok(only.nodes.every((n) => n.kind === kind));
  assert.deepEqual(Object.keys(only.byKind), [kind]);

  const [e] = g.edges();
  const before = g.events({ limit: 5000 }).length;
  assert.equal(g.addEdge({ from: e.from, to: e.to, relation: e.relation }), false);
  assert.equal(g.events({ limit: 5000 }).length, before);
  g.close();
});
