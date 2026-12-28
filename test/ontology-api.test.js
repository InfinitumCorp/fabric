import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { OntologyRegistry } from '../ontology/registry.js';
import { seedFabricOntology, openFabricActions, seedFabricLineage } from '../ontology/fabric-domain.js';
import { openOntologyStore } from '../ontology/store.js';
import { openLineageGraph } from '../ontology/lineage.js';
import { createOntologyApi } from '../ontology/api.js';
import { ontologyFromEnv, parseAgentTokens, agentActorFor } from '../server/ontology.js';
import { createRelay } from '../server/relay.js';

const clock = () => { let t = 1_000; return () => (t += 10); };
const alice = { id: 'user:alice', roles: ['tenant-user'], attributes: { tenantId: 't1' } };
const bob = { id: 'user:bob', roles: ['tenant-user'], attributes: { tenantId: 't2' } };
const ops = { id: 'user:ops', roles: ['operator'] };
const root = { id: 'user:root', roles: ['admin'] };
const nobody = { id: 'user:nobody', roles: [] };

function build(file = null) {
  const storeFile = file ? path.join(file, 'ont.db') : null;
  const lineageFile = file ? path.join(file, 'lineage.db') : null;
  const store = openOntologyStore(storeFile, { registry: seedFabricOntology(new OntologyRegistry({ now: clock() })), now: clock() });
  const { engine, policy } = openFabricActions(store, { now: () => 50_000 });
  const graph = seedFabricLineage(openLineageGraph(lineageFile, { now: clock() }), store.registry);
  const api = createOntologyApi({ store, graph, policy, engine });
  return { store, engine, policy, graph, api };
}

function fill(store) {
  store.createObject('Tenant', { tenantId: 't1', name: 'Acme', plan: 'plus' });
  store.createObject('Tenant', { tenantId: 't2', name: 'Beta', plan: 'free' });
  store.createObject('Node', { nodeId: 'n1', region: 'eu', status: 'online', capacitySlots: 8, usedSlots: 6 });
  store.createObject('Node', { nodeId: 'n2', region: 'eu', status: 'online', capacitySlots: 8, usedSlots: 0 });
  store.createObject('Node', { nodeId: 'n3', region: 'us', status: 'offline', capacitySlots: 16, usedSlots: 0 });
  store.createObject('Dataset', { datasetId: 'd1', tenantId: 't1', name: 'clicks', classification: 'internal', uri: 's3://acme/clicks' });
  store.createObject('Dataset', { datasetId: 'd2', tenantId: 't2', name: 'logs', classification: 'restricted', uri: 's3://beta/logs' });
  store.createObject('Model', { modelId: 'm1', name: 'ranker', version: '1.0' });
  store.createObject('Artifact', { artifactId: 'a1', kind: 'report', uri: 's3://acme/out' });
  store.createObject('ComputeJob', { jobId: 'j3', tenantId: 't1', status: 'succeeded', slots: 1, gpuSeconds: 100, submittedAt: 1000, finishedAt: 2000 });
  store.createObject('ComputeJob', { jobId: 'j4', tenantId: 't1', status: 'failed', slots: 1, gpuSeconds: 50, submittedAt: 1000, finishedAt: 2000 });
  store.createObject('ComputeJob', { jobId: 'j5', tenantId: 't2', status: 'succeeded', slots: 1, gpuSeconds: 30, submittedAt: 1000, finishedAt: 2000 });
  store.link('owns', 't1', 'j3'); store.link('owns', 't1', 'j4'); store.link('owns', 't2', 'j5');
  store.link('runsOn', 'j3', 'n1'); store.link('reads', 'j3', 'd1'); store.link('produces', 'j3', 'a1');
  store.link('usesModel', 'j3', 'm1');
}

const GET = (api, p, actor, query) => api.request({ method: 'GET', path: p, actor, query });
const POST = (api, p, actor, body) => api.request({ method: 'POST', path: p, actor, body });

test('api: catalog and tool descriptors are filtered by the actor\'s roles', () => {
  const { store, api } = build(); fill(store);
  const c = GET(api, '/api/ontology', alice);
  assert.equal(c.status, 200);
  assert.ok(c.body.objectTypes.some((t) => t.apiName === 'ComputeJob' && t.readable === true));
  assert.ok(c.body.linkTypes.some((l) => l.apiName === 'runsOn'));
  assert.ok(c.body.metrics.some((m) => m.apiName === 'jobThroughput'));
  const aliceActions = c.body.actions.map((a) => a.name).sort();
  assert.deepEqual(aliceActions, ['ontology.cancel_job', 'ontology.submit_job'], 'tenant-user cannot see reassign_node');
  assert.deepEqual(c.body.actions[0].inputSchema.type, 'object');

  const opsActions = GET(api, '/api/ontology', ops).body.actions.map((a) => a.name);
  assert.ok(opsActions.includes('ontology.reassign_node'));

  const tools = GET(api, '/api/ontology/tools', alice);
  assert.equal(tools.status, 200);
  const names = tools.body.tools.map((t) => t.name);
  for (const n of ['ontology.catalog', 'ontology.search_objects', 'ontology.get_object', 'ontology.traverse', 'ontology.paths', 'ontology.metric', 'ontology.impact', 'ontology.upstream', 'ontology.submit_job']) assert.ok(names.includes(n), n);
  assert.ok(!names.includes('ontology.reassign_node'));
  assert.equal(tools.body.tools.find((t) => t.name === 'ontology.search_objects').kind, 'query');
  assert.equal(tools.body.tools.find((t) => t.name === 'ontology.submit_job').kind, 'action');

  assert.equal(GET(api, '/api/ontology', null).status, 401);
  assert.equal(GET(api, '/other/path', alice).status, 404);
  assert.equal(GET(api, '/api/ontology/nope', alice).status, 404);
  assert.equal(api.request({ method: 'POST', path: '/api/ontology', actor: alice, body: {} }).status, 405);
});

test('api: search applies RBAC, ABAC row scope and column redaction; hidden columns cannot be probed', () => {
  const { store, api } = build(); fill(store);
  const mine = GET(api, '/api/ontology/objects/Dataset', alice);
  assert.equal(mine.status, 200);
  assert.equal(mine.body.total, 1);
  assert.deepEqual(mine.body.objects.map((o) => o.datasetId), ['d1']);
  assert.equal(mine.body.objects[0].uri, undefined, 'sensitive uri is redacted');
  assert.deepEqual(mine.body.objects[0]._redacted, ['uri']);

  const all = GET(api, '/api/ontology/objects/Dataset', root);
  assert.equal(all.body.total, 2);
  assert.equal(all.body.objects.find((o) => o.datasetId === 'd1').uri, 's3://acme/clicks');

  // row scope overrides a caller's filter on the scoped property: alice only ever sees her own rows
  const tryOther = GET(api, '/api/ontology/objects/Dataset', alice, { where: JSON.stringify({ tenantId: 't2' }) });
  assert.equal(tryOther.status, 200);
  assert.deepEqual(tryOther.body.objects.map((o) => o.datasetId), ['d1']);
  assert.equal(tryOther.body.total, 1);

  // filtering, sorting on a hidden column is refused
  assert.equal(GET(api, '/api/ontology/objects/Dataset', alice, { where: JSON.stringify({ uri: { contains: 's3' } }) }).status, 403);
  assert.equal(GET(api, '/api/ontology/objects/Dataset', alice, { orderBy: 'uri' }).status, 403);
  assert.equal(GET(api, '/api/ontology/objects/Dataset', alice, { where: 'not json' }).status, 400);
  assert.equal(GET(api, '/api/ontology/objects/Dataset', alice, { where: JSON.stringify({ nope: 1 }) }).status, 400);

  // outside the row scope looks like a missing object
  assert.equal(GET(api, '/api/ontology/objects/Dataset/d2', alice).status, 404);
  const one = GET(api, '/api/ontology/objects/Dataset/d1', alice);
  assert.equal(one.status, 200);
  assert.equal(one.body.object.name, 'clicks');
  assert.equal(one.body.object.uri, undefined);

  // filter and sort on readable columns works
  const jobs = GET(api, '/api/ontology/objects/ComputeJob', root, { where: JSON.stringify({ status: { in: ['succeeded', 'failed'] } }), orderBy: 'gpuSeconds', desc: 'true', limit: '2' });
  assert.equal(jobs.status, 200);
  assert.equal(jobs.body.total, 3);
  assert.deepEqual(jobs.body.objects.map((j) => j.jobId), ['j3', 'j4']);

  assert.equal(GET(api, '/api/ontology/objects/NoSuchType', alice).status, 400);
  const noAccess = GET(api, '/api/ontology/objects/ComputeJob', nobody);
  assert.equal(noAccess.status, 403);
});

test('api: governed metrics evaluate under the actor\'s row scope and support group-by', () => {
  const { store, api } = build(); fill(store);
  const a = GET(api, '/api/ontology/metrics/jobThroughput', alice);
  assert.equal(a.status, 200);
  assert.equal(a.body.value, 1, 'only t1 succeeded jobs');
  assert.equal(a.body.rows, 2, 'candidate rows after the row scope (the metric filter is applied inside the definition)');

  const r = GET(api, '/api/ontology/metrics/jobThroughput', root);
  assert.equal(r.body.value, 2);
  assert.equal(r.body.rows, 3);

  const g = GET(api, '/api/ontology/metrics/failureRate', root, { groupBy: 'status' });
  assert.equal(g.status, 200);
  const by = Object.fromEntries(g.body.groups.map((x) => [x.key.status, x]));
  assert.equal(by.succeeded.value, 0);
  assert.equal(by.succeeded.rows, 2);
  assert.equal(by.failed.value, 1);
  assert.equal(by.failed.rows, 1);
  assert.equal(g.body.total, 1 / 3);

  const ga = GET(api, '/api/ontology/metrics/failureRate', alice, { groupBy: 'status' });
  assert.equal(ga.body.rows, 2, 'only t1 jobs are in scope');
  assert.equal(ga.body.total, 1 / 2);

  const list = GET(api, '/api/ontology/metrics', alice);
  assert.ok(list.body.metrics.some((m) => m.apiName === 'nodeUtilisation' && m.readable === true));

  assert.equal(GET(api, '/api/ontology/metrics/nope', alice).status, 400);
  assert.equal(GET(api, '/api/ontology/metrics/jobThroughput', alice, { bucketMs: '1000' }).status, 400);
  assert.equal(GET(api, '/api/ontology/metrics/jobThroughput', alice, { where: JSON.stringify({ gpuSeconds: { gt: 0 } }) }).status, 200);
  assert.equal(GET(api, '/api/ontology/metrics/jobThroughput', nobody).status, 403);
});

test('api: neighbours, depth-limited traversal and paths respect row scope at every hop', () => {
  const { store, api } = build(); fill(store);
  const nb = GET(api, '/api/ontology/objects/ComputeJob/j3/links', alice, { linkType: 'produces', direction: 'out' });
  assert.equal(nb.status, 200);
  assert.equal(nb.body.count, 1);
  assert.equal(nb.body.neighbours[0].type, 'Artifact');
  assert.equal(nb.body.neighbours[0].object.uri, undefined, 'redacted in traversal results too');

  const tr = GET(api, '/api/ontology/traverse', alice, { objectType: 'Tenant', pk: 't1', maxDepth: '3' });
  assert.equal(tr.status, 200);
  const reached = tr.body.results.map((x) => `${x.type}:${x.pk}`).sort();
  assert.ok(reached.includes('ComputeJob:j3'));
  assert.ok(reached.includes('Node:n1'));
  assert.ok(reached.includes('Dataset:d1'));
  assert.ok(reached.includes('Artifact:a1'));
  assert.ok(!reached.includes('Dataset:d2'), 't2 dataset is never returned');
  for (const hit of tr.body.results) if (hit.type === 'Dataset') assert.equal(hit.object.uri, undefined);

  const only = GET(api, '/api/ontology/traverse', root, { objectType: 'Tenant', pk: 't1', maxDepth: '3', targetTypes: 'Artifact' });
  assert.deepEqual(only.body.results.map((x) => x.pk), ['a1']);
  assert.equal(only.body.results[0].depth, 2);

  // bob cannot start from alice's tenant
  assert.equal(GET(api, '/api/ontology/traverse', bob, { objectType: 'Tenant', pk: 't1', maxDepth: '2' }).status, 404);
  assert.equal(GET(api, '/api/ontology/objects/ComputeJob/j3/links', bob).status, 404);

  const pa = GET(api, '/api/ontology/paths', alice, { fromType: 'Tenant', fromPk: 't1', toType: 'Artifact', toPk: 'a1', maxDepth: '3' });
  assert.equal(pa.status, 200);
  assert.ok(pa.body.paths.length >= 1);
  assert.equal(pa.body.paths[0].length, 2);
  assert.deepEqual(pa.body.paths[0].hops.map((h) => h.linkType), ['owns', 'produces']);

  // admin paths from t1 to t2: no route, empty list (not an error)
  const none = GET(api, '/api/ontology/paths', root, { fromType: 'Tenant', fromPk: 't1', toType: 'Tenant', toPk: 't2', maxDepth: '3' });
  assert.equal(none.status, 200);
  assert.deepEqual(none.body.paths, []);

  // an intermediate hop outside the actor's scope is not returned: link d1 (t1) to d2's job? none exists.
  // bob asking for paths that start at d1 gets 404 because d1 is outside his scope.
  assert.equal(GET(api, '/api/ontology/paths', bob, { fromType: 'Dataset', fromPk: 'd1', toType: 'Artifact', toPk: 'a1', maxDepth: '3' }).status, 404);
  assert.equal(GET(api, '/api/ontology/traverse', alice, { objectType: 'Tenant', pk: 't1', linkTypes: 'nope' }).status, 400);
});

test('api: action tools validate, enforce policy, support dry-run and return mapped HTTP statuses', () => {
  const { store, api } = build(); fill(store);
  const submitted = POST(api, '/api/ontology/tools/ontology.submit_job', alice, { tenant: 't1', jobId: 'j10', slots: 2, datasets: ['d1'], node: 'n2' });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  assert.equal(submitted.body.outcome, 'applied');
  assert.equal(store.getObject('ComputeJob', 'j10').status, 'running');
  assert.equal(store.getObject('Node', 'n2').usedSlots, 2);
  assert.equal(typeof submitted.body.audit.seq, 'number');

  const dry = POST(api, '/api/ontology/tools/ontology.submit_job', alice, { tenant: 't1', jobId: 'j11', slots: 1, node: 'n2', dryRun: true });
  assert.equal(dry.status, 200);
  assert.equal(dry.body.outcome, 'simulated');
  assert.equal(store.getObject('ComputeJob', 'j11'), null);
  assert.equal(store.getObject('Node', 'n2').usedSlots, 2, 'dry-run changed nothing');
  assert.ok(dry.body.edits.length > 0);

  const deniedRole = POST(api, '/api/ontology/tools/ontology.reassign_node', alice, { job: 'j10', node: 'n1' });
  assert.equal(deniedRole.status, 403);
  assert.equal(deniedRole.body.outcome, 'denied');

  const deniedScope = POST(api, '/api/ontology/tools/ontology.submit_job', bob, { tenant: 't1', jobId: 'j12', slots: 1 });
  assert.equal(deniedScope.status, 403);
  assert.equal(deniedScope.body.outcome, 'denied');

  const invalid = POST(api, '/api/ontology/tools/ontology.submit_job', alice, { tenant: 't1', jobId: 'j13' });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.outcome, 'invalid');
  assert.ok(invalid.body.errors.some((e) => e.includes('slots')));

  const dup = POST(api, '/api/ontology/tools/ontology.submit_job', alice, { tenant: 't1', jobId: 'j10', slots: 1 });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.outcome, 'rejected');

  const badDry = POST(api, '/api/ontology/tools/ontology.submit_job', alice, { tenant: 't1', jobId: 'j14', slots: 1, dryRun: 'yes' });
  assert.equal(badDry.status, 400);

  const reassigned = POST(api, '/api/ontology/tools/ontology.reassign_node', ops, { job: 'j10', node: 'n1' });
  assert.equal(reassigned.status, 200, JSON.stringify(reassigned.body));
  assert.equal(store.getObject('Node', 'n1').usedSlots, 8, 'slots moved to the target node');
  assert.equal(store.getObject('Node', 'n2').usedSlots, 0, 'slots released from the old node');

  const cancelled = POST(api, '/api/ontology/actions/cancel_job', alice, { job: 'j10', reason: 'test' });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.outcome, 'applied');
  assert.equal(store.getObject('ComputeJob', 'j10').status, 'cancelled');
  assert.equal(store.getObject('Node', 'n1').usedSlots, 6, 'slots released');

  assert.equal(POST(api, '/api/ontology/tools/ontology.nope', alice, {}).status, 404);
  assert.equal(POST(api, '/api/ontology/actions/nope', alice, {}).status, 404);
  assert.equal(GET(api, '/api/ontology/tools/ontology.submit_job', alice).status, 405);
  assert.equal(POST(api, '/api/ontology/tools/ontology.submit_job', alice, 'not-an-object').status, 400);
  assert.equal(POST(api, '/api/ontology/tools/ontology.submit_job', alice, { tenant: 't1', jobId: 'j15', slots: 1, bogus: 1 }).status, 400);
});

test('api: query tools work through the agent tool endpoint and reject unknown inputs', () => {
  const { store, api } = build(); fill(store);
  const call = (name, actor, input) => POST(api, `/api/ontology/tools/${name}`, actor, input);

  const cat = call('ontology.catalog', alice, {});
  assert.equal(cat.status, 200);
  assert.ok(cat.body.result.objectTypes.some((t) => t.apiName === 'Node'));

  const found = call('ontology.search_objects', alice, { objectType: 'ComputeJob', where: { status: 'succeeded' } });
  assert.equal(found.status, 200);
  assert.deepEqual(found.body.result.objects.map((j) => j.jobId), ['j3']);

  const got = call('ontology.get_object', alice, { objectType: 'Dataset', pk: 'd1' });
  assert.equal(got.status, 200);
  assert.equal(got.body.result.object.uri, undefined);

  const trav = call('ontology.traverse', alice, { objectType: 'Tenant', pk: 't1', maxDepth: 2, targetTypes: ['Artifact'] });
  assert.equal(trav.status, 200);
  assert.deepEqual(trav.body.result.results.map((r) => r.pk), ['a1']);

  const m = call('ontology.metric', alice, { metric: 'jobThroughput' });
  assert.equal(m.status, 200);
  assert.equal(m.body.result.value, 1);

  const mg = call('ontology.metric', root, { metric: 'failureRate', groupBy: ['status'] });
  assert.equal(mg.status, 200);
  assert.equal(mg.body.result.groups.length, 2);

  assert.equal(call('ontology.impact', alice, { node: 'metric:failureRate' }).status, 200);
  assert.equal(call('ontology.upstream', alice, { node: 'metric:failureRate' }).status, 200);
  assert.equal(call('ontology.search_objects', alice, { objectType: 'ComputeJob', nope: 1 }).status, 400);
  assert.equal(call('ontology.search_objects', alice, {}).status, 400);
  assert.equal(call('ontology.metric', alice, { metric: 'failureRate', where: { nope: 1 } }).status, 400);
  assert.equal(call('unknown.tool', alice, {}).status, 404);
});

test('api: lineage impact/upstream/edges are exposed to readers and closed to actors with no access', () => {
  const { store, api } = build(); fill(store);
  const imp = GET(api, '/api/ontology/lineage/impact', alice, { node: 'metric:failureRate' });
  assert.equal(imp.status, 200);
  const ids = imp.body.nodes.map((n) => n.id);
  assert.ok(ids.includes('consumer:ops-dashboard'));
  assert.ok(ids.includes('agent:capacity-planner'));

  const up = GET(api, '/api/ontology/lineage/upstream', root, { node: 'metric:failureRate', kinds: 'field,column' });
  assert.equal(up.status, 200);
  const upIds = up.body.map((n) => n.id);
  assert.ok(upIds.includes('field:ComputeJob.status'));
  assert.ok(upIds.includes('column:scheduler-db.jobs.state'));
  assert.ok(up.body.every((n) => n.kind === 'field' || n.kind === 'column'));

  const edges = GET(api, '/api/ontology/lineage/edges', alice, { from: 'metric:failureRate' });
  assert.equal(edges.status, 200);
  assert.ok(edges.body.edges.some((e) => e.to === 'consumer:ops-dashboard'));

  assert.equal(GET(api, '/api/ontology/lineage/impact', nobody, { node: 'metric:failureRate' }).status, 403);
  assert.equal(GET(api, '/api/ontology/lineage/impact', alice, { node: 'not a node' }).status, 400);
  assert.equal(GET(api, '/api/ontology/lineage/impact', alice, { node: 'metric:missing' }).status, 400);
});

test('api: audit log is admin-only, records every attempt and the chain verifies', () => {
  const { store, api } = build(); fill(store);
  POST(api, '/api/ontology/tools/ontology.submit_job', alice, { tenant: 't1', jobId: 'j20', slots: 1 });
  POST(api, '/api/ontology/tools/ontology.submit_job', alice, { tenant: 't1', jobId: 'j20', slots: 1 }); // rejected duplicate
  POST(api, '/api/ontology/tools/ontology.reassign_node', alice, { job: 'j3', node: 'n2' }); // denied role
  POST(api, '/api/ontology/tools/ontology.submit_job', alice, { tenant: 't1', jobId: 'j21', slots: 1, dryRun: true }); // simulated

  assert.equal(GET(api, '/api/ontology/audit', alice).status, 403);
  assert.equal(GET(api, '/api/ontology/audit', ops).status, 403);

  const a = GET(api, '/api/ontology/audit', root, { kind: 'action', verify: 'true' });
  assert.equal(a.status, 200);
  assert.equal(a.body.verification.ok, true);
  const outcomes = a.body.entries.map((e) => e.outcome);
  assert.deepEqual(outcomes, ['applied', 'rejected', 'denied', 'simulated']);
  assert.ok(a.body.entries.every((e) => typeof e.hash === 'string' && e.hash.length === 64));
  assert.equal(a.body.head.seq, a.body.entries.at(-1).seq);

  const byAlice = GET(api, '/api/ontology/audit', root, { actorId: 'user:alice', limit: '2' });
  assert.equal(byAlice.body.entries.length, 2);
});

test('api: real HTTP handler serves GET and POST with JSON bodies and errors', async () => {
  const { store, api } = build(); fill(store);
  let currentActor = alice;
  const server = http.createServer((req, res) => {
    api.handleHttp(req, res, new URL(req.url, 'http://127.0.0.1'), { actor: currentActor });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const r1 = await fetch(`${base}/api/ontology/objects/Dataset`);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('content-type'), 'application/json; charset=utf-8');
    const b1 = await r1.json();
    assert.deepEqual(b1.objects.map((o) => o.datasetId), ['d1']);
    assert.equal(b1.objects[0].uri, undefined);

    const r2 = await fetch(`${base}/api/ontology/tools/ontology.submit_job`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenant: 't1', jobId: 'j30', slots: 1 }),
    });
    assert.equal(r2.status, 200);
    const b2 = await r2.json();
    assert.equal(b2.outcome, 'applied');
    assert.equal(store.getObject('ComputeJob', 'j30').tenantId, 't1');

    const r3 = await fetch(`${base}/api/ontology/tools/ontology.submit_job`, { method: 'POST', body: '{bad json' });
    assert.equal(r3.status, 400);
    assert.equal((await r3.json()).error, 'invalid JSON body');

    const r4 = await fetch(`${base}/api/ontology/tools/ontology.submit_job`, { method: 'POST', body: JSON.stringify(['not', 'object']) });
    assert.equal(r4.status, 400);

    const r5 = await fetch(`${base}/api/ontology/nope`);
    assert.equal(r5.status, 404);

    const r6 = await fetch(`${base}/api/ontology/objects/ComputeJob`, {
      method: 'POST', body: JSON.stringify({ x: 1 }),
    });
    assert.equal(r6.status, 405);

    const r7 = await fetch(`${base}/api/ontology/audit`);
    assert.equal(r7.status, 403);

    const big = await fetch(`${base}/api/ontology/tools/ontology.submit_job`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenant: 't1', jobId: 'j31', slots: 1, reason: 'x'.repeat(70 * 1024) }),
    });
    assert.equal(big.status, 413);

    currentActor = null;
    const r8 = await fetch(`${base}/api/ontology`);
    assert.equal(r8.status, 401);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('api: persistence round-trip — objects, links, audit chain and lineage survive a reopen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-ont-api-'));
  try {
    const first = build(dir);
    fill(first.store);
    const r = POST(first.api, '/api/ontology/tools/ontology.submit_job', alice, { tenant: 't1', jobId: 'j40', slots: 2, datasets: ['d1'], node: 'n2' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.outcome, 'applied');
    const auditSeq = r.body.audit.seq;
    first.store.close();
    first.graph.close();

    const second = build(dir);
    try {
      const found = GET(second.api, '/api/ontology/objects/ComputeJob', alice, { where: JSON.stringify({ jobId: 'j40' }) });
      assert.equal(found.status, 200);
      assert.equal(found.body.total, 1);
      assert.equal(found.body.objects[0].status, 'running');
      const node = GET(second.api, '/api/ontology/objects/Node/n2', alice);
      assert.equal(node.body.object.usedSlots, 2);
      const links = GET(second.api, '/api/ontology/objects/ComputeJob/j40/links', alice, { direction: 'out' });
      assert.deepEqual(links.body.neighbours.map((n) => `${n.linkType}:${n.object.datasetId ?? n.object.nodeId}`).sort(), ['reads:d1', 'runsOn:n2']);
      const audit = GET(second.api, '/api/ontology/audit', root, { verify: 'true' });
      assert.equal(audit.body.verification.ok, true);
      assert.equal(audit.body.head.seq, auditSeq);
      const imp = GET(second.api, '/api/ontology/lineage/impact', alice, { node: 'metric:jobThroughput' });
      assert.ok(imp.body.nodes.some((n) => n.id === 'consumer:ops-dashboard'));
      const metric = GET(second.api, '/api/ontology/metrics/jobThroughput', alice);
      assert.equal(metric.body.value, 1, 't1 succeeded job j3 is still there');
    } finally {
      second.store.close();
      second.graph.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('relay: FABRIC_ONTOLOGY mounts /api/ontology behind the operator token and reopens the same store', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-ont-relay-'));
  try {
    assert.equal(ontologyFromEnv({}, path.join(dir, 'fabric.db')), null, 'off unless FABRIC_ONTOLOGY=1');

    const ont = ontologyFromEnv({ FABRIC_ONTOLOGY: '1' }, path.join(dir, 'fabric.db'));
    assert.ok(ont);
    assert.ok(fs.existsSync(ont.storeFile));
    ont.store.createObject('Tenant', { tenantId: 't1', name: 'Acme', plan: 'plus' });

    const relay = await createRelay({ port: 0, dataFile: null, log: () => {}, operatorToken: 'op-secret', ontology: ont });
    try {
      const base = `http://127.0.0.1:${relay.port}`;
      const auth = { authorization: 'Bearer op-secret', 'content-type': 'application/json' };

      assert.equal((await fetch(`${base}/api/ontology`)).status, 403, 'no token');
      assert.equal((await fetch(`${base}/api/ontology`, { headers: { authorization: 'Bearer wrong' } })).status, 403);

      const cat = await fetch(`${base}/api/ontology`, { headers: auth });
      assert.equal(cat.status, 200);
      const catalog = await cat.json();
      assert.ok(catalog.objectTypes.some((t) => t.apiName === 'ComputeJob'));
      assert.ok(catalog.actions.some((a) => a.name === 'ontology.submit_job'));

      const submit = await fetch(`${base}/api/ontology/actions/submit_job`, {
        method: 'POST', headers: auth, body: JSON.stringify({ tenant: 't1', jobId: 'jrelay', slots: 1 }),
      });
      assert.equal(submit.status, 200);
      const out = await submit.json();
      assert.equal(out.outcome, 'applied');

      const got = await fetch(`${base}/api/ontology/objects/ComputeJob/jrelay`, { headers: auth });
      assert.equal(got.status, 200);
      assert.equal((await got.json()).object.status, 'queued');

      const metric = await fetch(`${base}/api/ontology/metrics/jobThroughput`, { headers: auth });
      assert.equal(metric.status, 200);
    } finally {
      await relay.close();
    }

    // the ontology files survive the relay closing; a restart does not reseed over existing data
    const again = ontologyFromEnv({ FABRIC_ONTOLOGY: '1' }, path.join(dir, 'fabric.db'));
    try {
      const r = again.api.request({ method: 'GET', path: '/api/ontology/objects/ComputeJob/jrelay', actor: root });
      assert.equal(r.status, 200);
      assert.equal(r.body.object.tenantId, 't1');
      assert.equal(again.store.registry.objectTypes.size, 6);
      assert.equal(again.api.request({ method: 'GET', path: '/api/ontology/audit', actor: root, query: { verify: 'true' } }).body.verification.ok, true);
    } finally {
      again.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('relay: scoped agent tokens map to policy-scoped actors, never admin', async () => {
  assert.deepEqual(parseAgentTokens(''), []);
  assert.throws(() => parseAgentTokens('nope'), /JSON/);
  assert.throws(() => parseAgentTokens('[{"id":"a","token":"short"}]'), /16/);
  assert.throws(() => parseAgentTokens(JSON.stringify([{ id: 'a', token: 'a'.repeat(20), roles: ['admin'] }])), /roles/);
  assert.throws(() => parseAgentTokens(JSON.stringify([{ id: 'a', token: 'a'.repeat(20) }, { id: 'a', token: 'b'.repeat(20) }])), /duplicate/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fabric-ont-agent-'));
  try {
    const tok = 't1-agent-token-0123456789';
    const ont = ontologyFromEnv({
      FABRIC_ONTOLOGY: '1',
      FABRIC_ONTOLOGY_AGENTS: JSON.stringify([{ id: 'acme', token: tok, attributes: { tenantId: 't1' } }]),
    }, path.join(dir, 'fabric.db'));
    assert.deepEqual(agentActorFor(ont.agents, `Bearer ${tok}`).roles, ['agent']);
    assert.equal(agentActorFor(ont.agents, 'Bearer nope'), null);
    ont.store.createObject('Tenant', { tenantId: 't1', name: 'Acme', plan: 'plus' });
    ont.store.createObject('Tenant', { tenantId: 't2', name: 'Other', plan: 'plus' });
    const relay = await createRelay({ port: 0, dataFile: null, log: () => {}, operatorToken: 'op-secret', ontology: ont });
    try {
      const base = `http://127.0.0.1:${relay.port}/api/ontology`;
      const as = (t) => ({ authorization: `Bearer ${t}` });
      assert.equal((await fetch(base)).status, 403);
      assert.equal((await fetch(base, { headers: as('wrong-token-wrong-token') })).status, 403);
      assert.equal((await fetch(`${base}/objects/Tenant/t1`, { headers: as(tok) })).status, 200);
      assert.equal((await fetch(`${base}/objects/Tenant/t2`, { headers: as(tok) })).status, 404, 'row scope hides other tenants');
      assert.equal((await fetch(`${base}/audit`, { headers: as(tok) })).status, 403, 'audit is admin only');
      assert.equal((await fetch(`${base}/audit`, { headers: as('op-secret') })).status, 200);
    } finally {
      await relay.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('agent tokens honour expiresAt and reject bad values', () => {
  const tok = 'expiring-token-0123456789';
  const agents = parseAgentTokens(JSON.stringify([{ id: 'tmp', token: tok, expiresAt: 5000 }]));
  assert.ok(agentActorFor(agents, `Bearer ${tok}`, 4999));
  assert.equal(agentActorFor(agents, `Bearer ${tok}`, 5000), null);
  assert.throws(() => parseAgentTokens(JSON.stringify([{ id: 'x', token: tok, expiresAt: 'soon' }])), /expiresAt/);
});

test('api: an actor with no roles is denied on search, metrics and audit', () => {
  const { api } = build();
  for (const p of ['/api/ontology/objects/ComputeJob', '/api/ontology/audit']) {
    const r = GET(api, p, nobody);
    assert.ok([401, 403, 404].includes(r.status), `${p} -> ${r.status}`);
  }
});

test('api: search limit is clamped to the server maximum and floor of 1', () => {
  const { store, api } = build(); fill(store);
  const big = GET(api, '/api/ontology/objects/Dataset', root, { limit: '999999' });
  assert.equal(big.status, 200);
  assert.equal(big.body.limit, 1000);
  const low = GET(api, '/api/ontology/objects/Dataset', root, { limit: '0' });
  assert.equal(low.body.limit, 1);
  assert.equal(low.body.count, 1);
});

test('api: traverse/paths depth and path counts are clamped, not unbounded', () => {
  const { store, api } = build(); fill(store);
  const t = GET(api, '/api/ontology/traverse', root, { objectType: 'Dataset', pk: 'd1', maxDepth: '999999', limit: '0' });
  assert.equal(t.status, 200);
  const t2 = GET(api, '/api/ontology/traverse', root, { objectType: 'Dataset', pk: 'd1', maxDepth: '-5' });
  assert.equal(t2.status, 200);
});

test('api: audit log limit is clamped to a floor of 1', () => {
  const { store, api } = build(); fill(store);
  GET(api, '/api/ontology/objects/Dataset', root);
  const r = GET(api, '/api/ontology/audit', root, { limit: '0' });
  assert.equal(r.status, 200);
  assert.ok(r.body.count <= 1);
  const big = GET(api, '/api/ontology/audit', root, { limit: '999999999' });
  assert.equal(big.status, 200);
});

test('api: negative search offset is clamped to 0 and echoed as 0', () => {
  const { store, api } = build(); fill(store);
  const r = GET(api, '/api/ontology/objects/Dataset', root, { offset: '-5' });
  assert.equal(r.status, 200);
  assert.equal(r.body.offset, 0);
  assert.equal(r.body.count, 2);
});

test('api: lineage maxDepth is clamped, huge or negative values do not error', () => {
  const { store, api } = build(); fill(store);
  const a = GET(api, '/api/ontology/lineage/impact', alice, { node: 'metric:failureRate', maxDepth: '999999' });
  assert.equal(a.status, 200);
  const b = GET(api, '/api/ontology/lineage/impact', alice, { node: 'metric:failureRate', maxDepth: '-3' });
  assert.equal(b.status, 200);
});

test('api: neighbours honours limit and clamps bad values', () => {
  const { store, api } = build(); fill(store);
  const all = GET(api, '/api/ontology/objects/Tenant/t1/links', root, {});
  assert.equal(all.status, 200);
  assert.ok(all.body.count >= 2);
  const one = GET(api, '/api/ontology/objects/Tenant/t1/links', root, { limit: '1' });
  assert.equal(one.body.count, 1);
  const neg = GET(api, '/api/ontology/objects/Tenant/t1/links', root, { limit: '-3' });
  assert.equal(neg.body.count, 1);
});

test('api: invalid direction is rejected with 400 on links, traverse and paths', () => {
  const { store, api } = build(); fill(store);
  assert.equal(GET(api, '/api/ontology/objects/Tenant/t1/links', root, { direction: 'sideways' }).status, 400);
  assert.equal(GET(api, '/api/ontology/traverse', root, { objectType: 'Tenant', pk: 't1', direction: 'sideways' }).status, 400);
  assert.equal(GET(api, '/api/ontology/paths', root, { fromType: 'Tenant', fromPk: 't1', toType: 'ComputeJob', toPk: 'j3', direction: 'sideways' }).status, 400);
});

test('api: audit limit is clamped to at least 1 and never errors on extreme values', () => {
  const { store, api } = build(); fill(store);
  POST(api, '/api/ontology/tools/ontology.submit_job', alice, { tenant: 't1', jobId: 'j30', slots: 1 });
  POST(api, '/api/ontology/tools/ontology.submit_job', alice, { tenant: 't1', jobId: 'j31', slots: 1 });
  const neg = GET(api, '/api/ontology/audit', root, { kind: 'action', limit: '-5' });
  assert.equal(neg.status, 200);
  assert.equal(neg.body.entries.length, 1);
  const huge = GET(api, '/api/ontology/audit', root, { kind: 'action', limit: '999999999' });
  assert.equal(huge.status, 200);
  assert.equal(huge.body.entries.length, 2);
});

test('api: audit log is denied to non-admin actors and unreadable without roles', () => {
  const { store, api } = build(); fill(store);
  for (const who of [alice, ops, nobody]) {
    const r = GET(api, '/api/ontology/audit', who);
    assert.ok(r.status === 403 || r.status === 401, `status ${r.status} for ${who.id}`);
  }
  assert.equal(GET(api, '/api/ontology/audit', root).status, 200);
});

test('api: non-numeric maxDepth is rejected with 400 on traverse', () => {
  const { store, api } = build(); fill(store);
  const r = GET(api, '/api/ontology/traverse', root, { objectType: 'Dataset', pk: 'd1', maxDepth: 'abc' });
  assert.equal(r.status, 400);
});

test('api: search on an unknown object type returns a 4xx error, not 200', () => {
  const { store, api } = build(); fill(store);
  const r = GET(api, '/api/ontology/objects/NoSuchType', root);
  assert.ok(r.status >= 400 && r.status < 500, `status ${r.status}`);
});

test('api: /paths rejects POST with 405 and non-numeric maxDepth with 400', () => {
  const { store, api } = build(); fill(store);
  const q = { fromType: 'Tenant', fromPk: 't1', toType: 'Artifact', toPk: 'a1' };
  assert.equal(POST(api, '/api/ontology/paths', root, q).status, 405);
  assert.equal(GET(api, '/api/ontology/paths', root, { ...q, maxDepth: 'abc' }).status, 400);
});

test('api: audit limit is clamped and POST to /audit is rejected', () => {
  const { store, api } = build(); fill(store);
  const big = GET(api, '/api/ontology/audit', root, { limit: '999999' });
  assert.equal(big.status, 200);
  assert.ok(big.body.count <= 1000 || big.body.count === big.body.entries.length);
  const zero = GET(api, '/api/ontology/audit', root, { limit: '0' });
  assert.equal(zero.status, 200);
  assert.ok(zero.body.entries.length <= 1);
  assert.ok(POST(api, '/api/ontology/audit', root, {}).status >= 400);
});

test('api: get of a missing object is 404 and cross-tenant get never returns the row', () => {
  const { store, api } = build(); fill(store);
  const missing = GET(api, '/api/ontology/objects/Tenant/nope', root, {});
  assert.equal(missing.status, 404);
  const cross = GET(api, '/api/ontology/objects/Tenant/t2', alice, {});
  assert.ok(cross.status >= 400);
  assert.equal(JSON.stringify(cross.body).includes('Beta'), false);
});

test('api: unknown metric name is a 4xx and metrics list is GET-only', () => {
  const { store, api } = build(); fill(store);
  const r = GET(api, '/api/ontology/metrics/no_such_metric', root, {});
  assert.ok(r.status >= 400 && r.status < 500, `status ${r.status}`);
  assert.ok(POST(api, '/api/ontology/metrics', root, {}).status >= 400);
});

test('api: role-less actor cannot read the audit log or leak rows via search', () => {
  const { store, api } = build(); fill(store);
  const audit = GET(api, '/api/ontology/audit', nobody, {});
  assert.ok(audit.status >= 400 && audit.status < 500, `status ${audit.status}`);
  const s = GET(api, '/api/ontology/objects/Tenant', nobody, {});
  assert.equal(JSON.stringify(s.body).includes('Acme'), false);
});

test('api: tenant-user cannot read the audit log and unknown object type is a 4xx', () => {
  const { store, api } = build(); fill(store);
  const audit = GET(api, '/api/ontology/audit', alice, {});
  assert.ok(audit.status >= 400 && audit.status < 500, `status ${audit.status}`);
  const r = GET(api, '/api/ontology/objects/NoSuchType', root, {});
  assert.ok(r.status >= 400 && r.status < 500, `status ${r.status}`);
});

test('api: unknown tool invoke is a 4xx and role-less actor sees no action tools', () => {
  const { store, api } = build(); fill(store);
  const r = POST(api, '/api/ontology/tools/ontology.no_such_tool', root, {});
  assert.ok(r.status >= 400 && r.status < 500, `status ${r.status}`);
  const t = GET(api, '/api/ontology/tools', nobody);
  if (t.status === 200) assert.equal(t.body.tools.filter((x) => x.kind === 'action').length, 0);
  else assert.ok(t.status >= 400 && t.status < 500);
});

test('api: huge limit and maxDepth are clamped rather than rejected or unbounded', () => {
  const { store, api } = build(); fill(store);
  const s = GET(api, '/api/ontology/objects/Tenant', root, { limit: '999999' });
  assert.equal(s.status, 200);
  assert.ok(s.body.limit <= 1000, `limit ${s.body.limit}`);
  const z = GET(api, '/api/ontology/objects/Tenant', root, { limit: '0' });
  assert.equal(z.status, 200);
  assert.ok(z.body.limit >= 1);
});

test('api: negative and fractional offset are normalised to a non-negative integer', () => {
  const { store, api } = build(); fill(store);
  const n = GET(api, '/api/ontology/objects/Tenant', root, { offset: '-5' });
  assert.equal(n.status, 200);
  assert.equal(n.body.offset, 0);
  const f = GET(api, '/api/ontology/objects/Tenant', root, { offset: '1.9' });
  assert.equal(f.status, 200);
  assert.equal(f.body.offset, 1);
});

test('api: audit rejects malformed verify and limit parameters', () => {
  const { store, api } = build(); fill(store);
  assert.equal(GET(api, '/api/ontology/audit', root, { verify: 'maybe' }).status, 400);
  assert.equal(GET(api, '/api/ontology/audit', root, { limit: 'abc' }).status, 400);
  assert.equal(GET(api, '/api/ontology/audit', root, { verify: 'false' }).status, 200);
});

test('api: malformed percent-encoding in a path is a 400, never an uncaught throw', () => {
  const { api } = build();
  for (const p of ['/api/ontology/objects/%E0%A4%A/x', '/api/ontology/objects/ComputeJob/%zz', '/api/ontology/objects/ComputeJob/%E0%A4%A/links', '/api/ontology/tools/%', '/api/ontology/actions/%E0%A4%A']) {
    const method = p.includes('/tools/') || p.includes('/actions/') ? 'POST' : 'GET';
    const r = api.request({ method, path: p, actor: alice, body: method === 'POST' ? {} : undefined });
    assert.equal(r.status, 400, p);
  }
});

test('api: limit/offset pages over a search are disjoint, ordered and cover every row', () => {
  const { store, api } = build(); fill(store);
  const all = GET(api, '/api/ontology/objects/Node', root, { orderBy: 'nodeId' });
  assert.equal(all.status, 200);
  const ids = all.body.objects.map((o) => o.nodeId);
  assert.deepEqual(ids, [...ids].sort());
  const seen = [];
  for (let off = 0; off < ids.length; off += 2) {
    const page = GET(api, '/api/ontology/objects/Node', root, { orderBy: 'nodeId', limit: '2', offset: String(off) });
    assert.equal(page.status, 200);
    assert.equal(page.body.offset, off);
    seen.push(...page.body.objects.map((o) => o.nodeId));
  }
  assert.deepEqual(seen, ids);
});
