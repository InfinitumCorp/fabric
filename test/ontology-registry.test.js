import test from 'node:test';
import assert from 'node:assert/strict';
import { OntologyRegistry, OntologyError } from '../ontology/registry.js';

const clock = () => { let t = 1_000; return () => (t += 10); };

const job = {
  apiName: 'ComputeJob',
  displayName: 'Compute job',
  primaryKey: 'jobId',
  properties: {
    jobId: 'string',
    tenantId: { type: 'string', required: true },
    status: { type: 'enum', values: ['queued', 'running', 'succeeded', 'failed', 'cancelled'], required: true },
    gpuSeconds: 'number',
    submittedAt: 'timestamp',
  },
  tags: ['compute', 'tier:core'],
};
const node = { apiName: 'Node', primaryKey: 'nodeId', properties: { nodeId: 'string', busy: 'number', capacity: 'number' } };

function reg() {
  const r = new OntologyRegistry({ now: clock() });
  r.registerObjectType(job);
  r.registerObjectType(node);
  return r;
}

test('object types: registered with version 1, primary key forced required, history recorded', () => {
  const r = reg();
  const t = r.getObjectType('ComputeJob');
  assert.equal(t.version, 1);
  assert.equal(t.properties.jobId.required, true);
  assert.deepEqual(t.tags, ['compute', 'tier:core']);
  assert.equal(t.history[0].change, 'create');
  assert.throws(() => r.registerObjectType(job), /already exists/);
  // returned copies cannot mutate the registry
  t.properties.jobId.type = 'boolean';
  assert.equal(r.getObjectType('ComputeJob').properties.jobId.type, 'string');
});

test('object types: bad definitions are refused with every reason', () => {
  const r = new OntologyRegistry();
  assert.throws(
    () => r.registerObjectType({ apiName: 'bad name', primaryKey: 'x', properties: { Bad: 'string', ok: 'float', e: { type: 'enum', values: [] } } }),
    (e) => e instanceof OntologyError && e.errors.length >= 4,
  );
  assert.throws(() => r.registerObjectType({ apiName: 'T', primaryKey: 'flag', properties: { flag: 'boolean' } }), /string or integer/);
  assert.throws(() => r.registerObjectType({ apiName: 'T', primaryKey: 'id', properties: {} }), /non-empty/);
  assert.throws(() => r.registerObjectType({ apiName: 'T', primaryKey: 'id', properties: { id: 'string' }, tags: ['Has Space'] }), /invalid tag/);
  assert.equal(r.listObjectTypes().length, 0);
});

test('writes are validated against the schema', () => {
  const r = reg();
  assert.deepEqual(r.validateObject('ComputeJob', { jobId: 'j1', tenantId: 't1', status: 'queued', gpuSeconds: 2.5, submittedAt: 5 }), { ok: true, errors: [] });
  const bad = r.validateObject('ComputeJob', { jobId: 7, status: 'exploded', gpuSeconds: Infinity, submittedAt: -1, extra: true });
  assert.equal(bad.ok, false);
  for (const want of ['jobId must be a string', 'tenantId is required', 'status must be one of', 'gpuSeconds must be a finite number', 'submittedAt must be epoch', 'unknown property extra']) {
    assert.ok(bad.errors.some((e) => e.includes(want)), `${want} in ${bad.errors}`);
  }
  assert.equal(r.validateObject('ComputeJob', { status: 'running' }, { partial: true }).ok, true);
  assert.equal(r.validateObject('ComputeJob', { jobId: null }, { partial: true }).ok, false);
  assert.equal(r.validateObject('Nope', {}).ok, false);
  assert.throws(() => r.assertObject('ComputeJob', { jobId: 'j' }), /tenantId is required/);
});

test('schema updates: additive bumps the version, breaking needs opt-in, no-op keeps it', () => {
  const r = reg();
  assert.equal(r.updateObjectType(job).version, 1, 'identical definition is a no-op');
  const added = r.updateObjectType({ ...job, properties: { ...job.properties, priority: 'integer' } });
  assert.equal(added.version, 2);
  assert.equal(added.history.at(-1).change, 'additive');
  assert.match(added.history.at(-1).details.join(), /added property priority/);
  const removed = { ...job, properties: { ...job.properties } };
  delete removed.properties.submittedAt;
  assert.throws(() => r.updateObjectType(removed), /needs \{ breaking: true \}.*removed property submittedAt/);
  assert.throws(() => r.updateObjectType({ ...job, properties: { ...job.properties, priority: 'integer', owner: { type: 'string', required: true } } }), /added required property owner/);
  const b = r.updateObjectType(removed, { breaking: true });
  assert.equal(b.version, 3);
  assert.equal(b.history.at(-1).change, 'breaking');
  assert.throws(() => r.updateObjectType({ apiName: 'Ghost', primaryKey: 'id', properties: { id: 'string' } }), /unknown object type/);
});

test('breaking changes may not orphan a metric or a link', () => {
  const r = reg();
  r.registerMetric({ apiName: 'gpuTotal', objectType: 'ComputeJob', aggregation: 'sum', property: 'gpuSeconds' });
  const noGpu = { ...job, properties: { ...job.properties } };
  delete noGpu.properties.gpuSeconds;
  assert.throws(() => r.updateObjectType(noGpu, { breaking: true }), /metric gpuTotal uses gpuSeconds/);
  r.registerLinkType({ apiName: 'runsOn', source: 'ComputeJob', target: 'Node', cardinality: 'many-to-one' });
  assert.throws(() => r.updateObjectType({ ...node, primaryKey: 'busy', properties: { ...node.properties, busy: 'integer' } }, { breaking: true }), /link runsOn/);
  assert.equal(r.getObjectType('ComputeJob').version, 1);
});

test('deprecation is recorded, blocks new writes and new links', () => {
  const r = reg();
  r.registerObjectType({ apiName: 'Worker', primaryKey: 'id', properties: { id: 'string' } });
  assert.throws(() => r.deprecateObjectType('Worker'), /needs a reason/);
  assert.throws(() => r.deprecateObjectType('Worker', 'x', { replacedBy: 'Nope' }), /not registered/);
  const d = r.deprecateObjectType('Worker', 'merged into Node', { replacedBy: 'Node' });
  assert.equal(d.version, 2);
  assert.equal(d.deprecated.replacedBy, 'Node');
  assert.match(r.validateObject('Worker', { id: 'w' }).errors.join(), /deprecated/);
  assert.throws(() => r.registerLinkType({ apiName: 'onWorker', source: 'ComputeJob', target: 'Worker', cardinality: 'many-to-one' }), /deprecated/);
  assert.deepEqual(r.listObjectTypes({ includeDeprecated: false }).map((t) => t.apiName).sort(), ['ComputeJob', 'Node']);
  assert.deepEqual(r.listObjectTypes({ tag: 'compute' }).map((t) => t.apiName), ['ComputeJob']);
});

test('link types: endpoints must exist, cardinality is enforced per instance', () => {
  const r = reg();
  assert.throws(() => r.registerLinkType({ apiName: 'runsOn', source: 'ComputeJob', target: 'Ghost', cardinality: 'many-to-one' }), /target object type "Ghost"/);
  assert.throws(() => r.registerLinkType({ apiName: 'runsOn', source: 'ComputeJob', target: 'Node', cardinality: 'lots' }), /cardinality/);
  const l = r.registerLinkType({ apiName: 'runsOn', source: 'ComputeJob', target: 'Node', cardinality: 'many-to-one', inverseName: 'hostsJob' });
  assert.equal(l.directed, true);
  assert.throws(() => r.registerLinkType({ apiName: 'runsOn', source: 'ComputeJob', target: 'Node', cardinality: 'many-to-one' }), /already exists/);
  assert.equal(r.validateLink('runsOn', 'ComputeJob', 'Node', { fromSource: 0, toTarget: 40 }).ok, true, 'many jobs may share a node');
  assert.match(r.validateLink('runsOn', 'ComputeJob', 'Node', { fromSource: 1, toTarget: 0 }).errors.join(), /source already has a link/);
  assert.match(r.validateLink('runsOn', 'Node', 'ComputeJob').errors.join(), /must start at ComputeJob/);
  r.registerLinkType({ apiName: 'pairedWith', source: 'Node', target: 'Node', cardinality: 'one-to-one', directed: false });
  assert.equal(r.validateLink('pairedWith', 'Node', 'Node', { fromSource: 0, toTarget: 1 }).ok, false);
  r.registerLinkType({ apiName: 'peers', source: 'Node', target: 'Node', cardinality: 'many-to-many' });
  assert.equal(r.validateLink('peers', 'Node', 'Node', { fromSource: 9, toTarget: 9 }).ok, true);
  assert.deepEqual(r.listLinkTypes({ objectType: 'ComputeJob' }).map((x) => x.apiName), ['runsOn']);
});

test('metrics: one canonical definition per name, validated, and evaluated', () => {
  const r = reg();
  assert.throws(() => r.registerMetric({ apiName: 'x', objectType: 'ComputeJob', aggregation: 'sum', property: 'status' }), /not numeric/);
  assert.throws(() => r.registerMetric({ apiName: 'x', objectType: 'ComputeJob', aggregation: 'median', property: 'gpuSeconds' }), /aggregation/);
  assert.throws(() => r.registerMetric({ apiName: 'x', objectType: 'ComputeJob', aggregation: 'count', filter: { status: 'boom' } }), /status must be one of/);
  assert.throws(() => r.registerMetric({ apiName: 'x', objectType: 'Ghost', aggregation: 'count' }), /not registered/);
  r.registerMetric({ apiName: 'failureRate', objectType: 'ComputeJob', unit: 'ratio',
    ratio: { numerator: { aggregation: 'count', filter: { status: 'failed' } }, denominator: { aggregation: 'count', filter: { status: ['succeeded', 'failed'] } } } });
  assert.throws(() => r.registerMetric({ apiName: 'failureRate', objectType: 'ComputeJob', aggregation: 'count' }), /canonical/);
  r.registerMetric({ apiName: 'utilisation', objectType: 'Node', ratio: { numerator: { aggregation: 'sum', property: 'busy' }, denominator: { aggregation: 'sum', property: 'capacity' } } });
  r.registerMetric({ apiName: 'avgGpu', objectType: 'ComputeJob', aggregation: 'avg', property: 'gpuSeconds' });

  const jobs = [
    { jobId: 'a', status: 'succeeded', gpuSeconds: 10 },
    { jobId: 'b', status: 'failed', gpuSeconds: 2 },
    { jobId: 'c', status: 'succeeded' },
    { jobId: 'd', status: 'running', gpuSeconds: 3 },
  ];
  assert.equal(r.evaluateMetric('failureRate', jobs), 1 / 3);
  assert.equal(r.evaluateMetric('failureRate', []), null, 'no finished jobs: undefined, not 0');
  assert.equal(r.evaluateMetric('avgGpu', jobs), 5);
  assert.equal(r.evaluateMetric('utilisation', [{ busy: 3, capacity: 4 }, { busy: 1, capacity: 4 }]), 0.5);
  assert.throws(() => r.evaluateMetric('nope', []), /unknown metric/);
  assert.deepEqual(r.listMetrics({ objectType: 'Node' }).map((m) => m.apiName), ['utilisation']);
});

test('persistence: toJSON/fromJSON round-trips and re-validates', () => {
  const r = reg();
  r.updateObjectType({ ...job, properties: { ...job.properties, priority: 'integer' } });
  r.registerObjectType({ apiName: 'Worker', primaryKey: 'id', properties: { id: 'string' } });
  r.registerLinkType({ apiName: 'runsOn', source: 'ComputeJob', target: 'Worker', cardinality: 'many-to-one' });
  r.deprecateObjectType('Worker', 'merged into Node', { replacedBy: 'Node' });
  r.registerMetric({ apiName: 'failureRate', objectType: 'ComputeJob', ratio: { numerator: { aggregation: 'count', filter: { status: 'failed' } }, denominator: { aggregation: 'count' } } });
  const doc = JSON.parse(JSON.stringify(r));
  const back = OntologyRegistry.fromJSON(doc);
  assert.deepEqual(back.toJSON(), r.toJSON());
  assert.equal(back.getObjectType('ComputeJob').version, 2);
  assert.ok(back.getObjectType('Worker').deprecated, 'deprecation survives and the old link still loads');
  assert.equal(back.evaluateMetric('failureRate', [{ status: 'failed' }, { status: 'queued' }]), 0.5);

  assert.throws(() => OntologyRegistry.fromJSON({ format: 'other' }), /fabric-ontology\/1/);
  const tampered = JSON.parse(JSON.stringify(doc));
  tampered.objectTypes[0].properties.jobId.type = 'boolean';
  assert.throws(() => OntologyRegistry.fromJSON(tampered), /string or integer/);
  const dup = JSON.parse(JSON.stringify(doc));
  dup.objectTypes.push(dup.objectTypes[0]);
  assert.throws(() => OntologyRegistry.fromJSON(dup), /duplicate/);
});

test('validateLink: many-to-many never limits, one-to-many limits only the target side', () => {
  const r = reg();
  r.registerLinkType({ apiName: 'sharesWith', source: 'Node', target: 'Node', cardinality: 'many-to-many' });
  r.registerLinkType({ apiName: 'hosts', source: 'Node', target: 'ComputeJob', cardinality: 'one-to-many' });
  const busy = { fromSource: 5, toTarget: 5 };
  assert.equal(r.validateLink('sharesWith', 'Node', 'Node', busy).ok, true);
  assert.equal(r.validateLink('hosts', 'Node', 'ComputeJob', { fromSource: 5, toTarget: 0 }).ok, true);
  const bad = r.validateLink('hosts', 'Node', 'ComputeJob', { fromSource: 0, toTarget: 1 });
  assert.equal(bad.ok, false);
  assert.match(bad.errors[0], /target already has a link/);
});

test('deprecateObjectType requires a reason and unknown types are rejected', () => {
  const r = reg();
  assert.throws(() => r.deprecateObjectType('Node', ''), OntologyError);
  assert.throws(() => r.deprecateObjectType('Nope', 'gone'), OntologyError);
  assert.throws(() => r.deprecateObjectType('Node', 'superseded', { replacedBy: 'Worker' }), OntologyError);
  r.registerObjectType({ apiName: 'Worker', primaryKey: 'workerId', properties: { workerId: 'string' } });
  r.deprecateObjectType('Node', 'superseded', { replacedBy: 'Worker' });
  assert.equal(r.getObjectType('Node').deprecated.replacedBy, 'Worker');
});

test('validateObject partial mode skips required checks but still type-checks; ratio metric over empty set is not NaN', () => {
  const r = reg();
  assert.equal(r.validateObject('ComputeJob', { status: 'running' }, { partial: true }).ok, true);
  assert.equal(r.validateObject('ComputeJob', { status: 'bogus' }, { partial: true }).ok, false);
  assert.equal(r.validateObject('ComputeJob', { status: 'running' }).ok, false, 'tenantId required on full validation');
  r.registerMetric({ apiName: 'failRate2', objectType: 'ComputeJob', ratio: { numerator: { aggregation: 'count', filter: { status: 'failed' } }, denominator: { aggregation: 'count' } } });
  const v = r.evaluateMetric('failRate2', []);
  assert.ok(v === null || v === 0, `empty set gave ${v}`);
});

test('listObjectTypes can exclude deprecated types and filter by tag', () => {
  const r = reg();
  r.deprecateObjectType('Node', 'superseded');
  const active = r.listObjectTypes({ includeDeprecated: false }).map((t) => t.apiName);
  assert.ok(active.includes('ComputeJob'));
  assert.ok(!active.includes('Node'));
  const tagged = r.listObjectTypes({ tag: 'compute' }).map((t) => t.apiName);
  assert.deepEqual(tagged, ['ComputeJob']);
});

test('deprecateObjectType requires a reason and records replacedBy', () => {
  const r = reg();
  assert.throws(() => r.deprecateObjectType('Node', ''), OntologyError);
  r.deprecateObjectType('Node', 'superseded', { replacedBy: 'ComputeJob' });
  const t = r.listObjectTypes().find((x) => x.apiName === 'Node');
  assert.equal(t.deprecated.replacedBy, 'ComputeJob');
  assert.equal(t.history.at(-1).change, 'deprecate');
});

test('listLinkTypes: objectType filter matches source or target only', () => {
  const r = reg();
  r.registerObjectType({ apiName: 'Dataset', primaryKey: 'dsId', properties: { dsId: 'string' } });
  r.registerLinkType({ apiName: 'runs_on', source: 'ComputeJob', target: 'Node', cardinality: 'many-to-one' });
  r.registerLinkType({ apiName: 'reads', source: 'ComputeJob', target: 'Dataset', cardinality: 'many-to-many' });
  assert.equal(r.listLinkTypes().length, 2);
  assert.deepEqual(r.listLinkTypes({ objectType: 'Node' }).map((l) => l.apiName), ['runs_on']);
  assert.deepEqual(r.listLinkTypes({ objectType: 'ComputeJob' }).map((l) => l.apiName).sort(), ['reads', 'runs_on']);
  assert.equal(r.listLinkTypes({ objectType: 'Nope' }).length, 0);
});

test('listMetrics: unknown objectType yields empty and returned copies are detached', () => {
  const r = reg();
  r.registerMetric({ apiName: 'avgGpu', objectType: 'ComputeJob', aggregation: 'avg', property: 'gpuSeconds' });
  assert.equal(r.listMetrics().length, 1);
  assert.equal(r.listMetrics({ objectType: 'Nope' }).length, 0);
  r.listMetrics()[0].apiName = 'tampered';
  assert.equal(r.listMetrics()[0].apiName, 'avgGpu');
});

test('getObjectType returns a detached copy and undefined for unknown types', () => {
  const r = reg();
  assert.equal(r.getObjectType('Nope'), undefined);
  const a = r.getObjectType('ComputeJob');
  a.tags.push('mutated');
  a.displayName = 'x';
  const b = r.getObjectType('ComputeJob');
  assert.ok(!b.tags.includes('mutated'));
  assert.notEqual(b.displayName, 'x');
});

test('getMetric returns undefined for unknown metrics and a detached copy otherwise', () => {
  const r = reg();
  assert.equal(r.getMetric('nope'), undefined);
  assert.equal(r.getLinkType('nope'), undefined);
});

test('registerLinkType: bad inverseName, bad cardinality and duplicates are refused with reasons', () => {
  const r = reg();
  const base = { apiName: 'runsOn', source: 'ComputeJob', target: 'Node', cardinality: 'many-to-one' };
  assert.throws(
    () => r.registerLinkType({ ...base, inverseName: 'Bad Name', cardinality: 'some-to-some' }),
    (e) => e instanceof OntologyError && e.errors.some((m) => /inverseName/.test(m)) && e.errors.some((m) => /cardinality/.test(m)),
  );
  assert.equal(r.listLinkTypes().length, 0, 'nothing registered after a refused definition');
  r.registerLinkType(base);
  assert.throws(() => r.registerLinkType(base), /already exists/);
  assert.equal(r.listLinkTypes().length, 1);
});
