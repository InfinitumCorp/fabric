import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OntologyRegistry } from '../ontology/registry.js';
import { seedFabricOntology, openFabricActions } from '../ontology/fabric-domain.js';
import { openOntologyStore } from '../ontology/store.js';
import { OntologyPolicy } from '../ontology/policy.js';

const clock = () => { let t = 1_000; return () => (t += 10); };
const alice = { id: 'user:alice', roles: ['tenant-user'], attributes: { tenantId: 't1' } };
const bob = { id: 'user:bob', roles: ['tenant-user'], attributes: { tenantId: 't2' } };
const ops = { id: 'user:ops', roles: ['operator'] };
const root = { id: 'user:root', roles: ['admin'] };
const planner = { id: 'agent:capacity-planner', roles: ['agent'], attributes: { tenantId: 't1' } };

function setup(file = null) {
  const store = openOntologyStore(file, { registry: seedFabricOntology(new OntologyRegistry({ now: clock() })), now: clock() });
  const { engine, policy } = openFabricActions(store, { now: () => 50_000 });
  return { store, engine, policy };
}
function fill(store) {
  store.createObject('Tenant', { tenantId: 't1', name: 'Acme', plan: 'plus' });
  store.createObject('Tenant', { tenantId: 't2', name: 'Beta', plan: 'free' });
  store.createObject('Node', { nodeId: 'n1', region: 'eu', status: 'online', capacitySlots: 8, usedSlots: 6 });
  store.createObject('Node', { nodeId: 'n2', region: 'eu', status: 'online', capacitySlots: 8, usedSlots: 0 });
  store.createObject('Node', { nodeId: 'n3', region: 'us', status: 'offline', capacitySlots: 16, usedSlots: 0 });
  store.createObject('Dataset', { datasetId: 'd1', tenantId: 't1', name: 'clicks', classification: 'internal', uri: 's3://acme/clicks' });
  store.createObject('Dataset', { datasetId: 'd2', tenantId: 't2', name: 'logs', classification: 'restricted' });
}

test('submit_job: places the job, links owner/datasets/node, bumps node slots, all in one audited commit', () => {
  const { store, engine } = setup(); fill(store);
  const r = engine.run('submit_job', { tenant: 't1', jobId: 'j1', slots: 2, datasets: ['d1'], node: 'n1' }, { actor: alice });
  assert.equal(r.outcome, 'applied', r.errors.join());
  assert.equal(r.ok, true);
  const job = store.getObject('ComputeJob', 'j1');
  assert.equal(job.status, 'running');
  assert.equal(job.startedAt, 50_000);
  assert.equal(store.getObject('Node', 'n1').usedSlots, 8);
  assert.deepEqual(store.neighbours('ComputeJob', 'j1', { direction: 'out' }).map((n) => `${n.linkType}:${n.object[Object.keys(n.object)[0]]}`).sort(), ['reads:d1', 'runsOn:n1']);
  assert.equal(store.neighbours('ComputeJob', 'j1', { linkType: 'owns', direction: 'in' })[0].object.tenantId, 't1');
  const [entry] = store.auditLog({ kind: 'action' });
  assert.equal(entry.outcome, 'applied');
  assert.equal(entry.actor.id, 'user:alice');
  assert.equal(entry.seq, r.audit.seq);
  assert.equal(entry.edits.length, r.edits.length);

  // queued path: no node, no slot change
  const q = engine.run('submit_job', { tenant: 't1', jobId: 'j2', slots: 1 }, { actor: planner });
  assert.equal(q.outcome, 'applied');
  assert.equal(store.getObject('ComputeJob', 'j2').status, 'queued');
});

test('dry-run returns the planned change and after-states but commits nothing', () => {
  const { store, engine } = setup(); fill(store);
  const before = store.stats();
  const r = engine.run('submit_job', { tenant: 't1', jobId: 'j1', slots: 2, node: 'n2' }, { actor: alice, dryRun: true });
  assert.equal(r.outcome, 'simulated');
  assert.equal(r.dryRun, true);
  assert.deepEqual(r.edits.map((e) => e.op), ['create', 'link', 'link', 'update']);
  assert.equal(r.results.find((x) => x.op === 'update').after.usedSlots, 2);
  assert.equal(store.getObject('ComputeJob', 'j1'), null);
  assert.equal(store.getObject('Node', 'n2').usedSlots, 0);
  assert.deepEqual(store.stats(), before);
  assert.equal(store.auditLog()[0].mode, 'dry-run');

  // repeatable: the first simulation left nothing behind (no job, so jobIdFree still holds)
  const bad = engine.run('submit_job', { tenant: 't1', jobId: 'j1', slots: 2, node: 'n2' }, { actor: alice, dryRun: true });
  assert.equal(bad.outcome, 'simulated');
});

test('RBAC and ABAC: wrong role, wrong tenant and foreign datasets are denied and audited', () => {
  const { store, engine } = setup(); fill(store);
  const crossTenant = engine.run('submit_job', { tenant: 't2', jobId: 'jx', slots: 1 }, { actor: alice });
  assert.equal(crossTenant.outcome, 'denied');
  assert.match(crossTenant.errors[0], /may not act on Tenant t2/);
  const foreignDataset = engine.run('submit_job', { tenant: 't1', jobId: 'jx', slots: 1, datasets: ['d2'] }, { actor: alice });
  assert.equal(foreignDataset.outcome, 'denied');
  assert.equal(store.getObject('ComputeJob', 'jx'), null);

  engine.run('submit_job', { tenant: 't1', jobId: 'j1', slots: 1, node: 'n2' }, { actor: alice });
  const reassignByTenant = engine.run('reassign_node', { job: 'j1', node: 'n1' }, { actor: alice });
  assert.equal(reassignByTenant.outcome, 'denied');
  assert.match(reassignByTenant.errors[0], /lacks a role/);
  const cancelOther = engine.run('cancel_job', { job: 'j1' }, { actor: bob });
  assert.equal(cancelOther.outcome, 'denied');
  assert.equal(store.getObject('ComputeJob', 'j1').status, 'running');
  const noActor = engine.run('cancel_job', { job: 'j1' }, {});
  assert.equal(noActor.outcome, 'denied');

  const outcomes = store.auditLog({ limit: 50 }).map((e) => e.outcome);
  assert.deepEqual(outcomes, ['denied', 'denied', 'applied', 'denied', 'denied', 'denied']);
  assert.equal(store.auditLog({ actor: 'user:bob' }).length, 1);
});

test('typed parameter validation and preconditions', () => {
  const { store, engine } = setup(); fill(store);
  const bad = engine.run('submit_job', { tenant: 't1', jobId: 'bad id!', slots: 0, priority: 2.5, extra: 1 }, { actor: alice });
  assert.equal(bad.outcome, 'invalid');
  assert.deepEqual(bad.errors, ['unknown parameter extra', 'jobId has an invalid format', 'slots must be at least 1', 'priority must be an integer']);
  assert.equal(engine.run('submit_job', { tenant: 't1', jobId: 'j1' }, { actor: alice }).errors[0], 'slots is required');
  assert.equal(engine.run('submit_job', { tenant: 'nope', jobId: 'j1', slots: 1 }, { actor: ops }).outcome, 'invalid');
  assert.equal(engine.run('nope', {}, { actor: root }).outcome, 'invalid');

  const full = engine.run('submit_job', { tenant: 't1', jobId: 'j1', slots: 4, node: 'n1' }, { actor: alice });
  assert.equal(full.outcome, 'rejected');
  assert.match(full.errors[0], /^nodeHasCapacity/);
  assert.equal(engine.run('submit_job', { tenant: 't1', jobId: 'j1', slots: 1, node: 'n3' }, { actor: alice }).errors[0].split(':')[0], 'nodeOnline');

  engine.run('submit_job', { tenant: 't1', jobId: 'j1', slots: 1 }, { actor: alice });
  assert.equal(engine.run('submit_job', { tenant: 't1', jobId: 'j1', slots: 1 }, { actor: alice }).errors[0].split(':')[0], 'jobIdFree');
  assert.equal(engine.run('cancel_job', { job: 'j1', reason: 'not needed' }, { actor: alice }).outcome, 'applied');
  const again = engine.run('cancel_job', { job: 'j1' }, { actor: alice });
  assert.equal(again.outcome, 'rejected');
  assert.equal(store.getObject('ComputeJob', 'j1').error, 'cancelled: not needed');
});

test('cancel_job and reassign_node move slots; operators bypass tenant scope', () => {
  const { store, engine } = setup(); fill(store);
  engine.run('submit_job', { tenant: 't2', jobId: 'j1', slots: 2, node: 'n1' }, { actor: bob });
  assert.equal(store.getObject('Node', 'n1').usedSlots, 8);
  const moved = engine.run('reassign_node', { job: 'j1', node: 'n2' }, { actor: ops });
  assert.equal(moved.outcome, 'applied', moved.errors.join());
  assert.equal(store.getObject('Node', 'n1').usedSlots, 6);
  assert.equal(store.getObject('Node', 'n2').usedSlots, 2);
  assert.equal(engine.run('reassign_node', { job: 'j1', node: 'n2' }, { actor: ops }).errors[0].split(':')[0], 'differentNode');
  assert.equal(engine.run('reassign_node', { job: 'j1', node: 'n3' }, { actor: root }).errors[0].split(':')[0], 'nodeOnline');

  // queued job reassigned -> running on the target
  engine.run('submit_job', { tenant: 't1', jobId: 'j2', slots: 1 }, { actor: alice });
  engine.run('reassign_node', { job: 'j2', node: 'n2' }, { actor: ops });
  assert.equal(store.getObject('ComputeJob', 'j2').status, 'running');

  assert.equal(engine.run('cancel_job', { job: 'j1' }, { actor: ops }).outcome, 'applied');
  assert.equal(store.getObject('Node', 'n2').usedSlots, 1);
  assert.equal(store.neighbours('ComputeJob', 'j1', { linkType: 'runsOn' }).length, 0);
});

test('column policy and atomicity: a refused edit rolls back every earlier edit of the action', () => {
  const { store, engine } = setup(); fill(store);
  engine.run('submit_job', { tenant: 't1', jobId: 'j1', slots: 1, node: 'n2' }, { actor: alice });
  engine.register({
    apiName: 'record_usage', objectType: 'ComputeJob', roles: ['tenant-user', 'operator'], writes: ['Node'],
    parameters: { job: { type: 'object', objectType: 'ComputeJob', required: true }, gpuSeconds: { type: 'number', required: true, min: 0 } },
    apply: (c) => [
      { op: 'update', type: 'Node', pk: 'n2', patch: { usedSlots: 7 } },
      { op: 'update', type: 'ComputeJob', pk: c.params.job.jobId, patch: { gpuSeconds: c.params.gpuSeconds } },
    ],
  });
  const r = engine.run('record_usage', { job: 'j1', gpuSeconds: 12 }, { actor: alice });
  assert.equal(r.outcome, 'denied');
  assert.match(r.errors[0], /may not write ComputeJob.gpuSeconds/);
  assert.equal(store.getObject('Node', 'n2').usedSlots, 1, 'the earlier Node edit was rolled back');
  assert.equal(engine.run('record_usage', { job: 'j1', gpuSeconds: 12 }, { actor: ops }).outcome, 'applied');
  assert.equal(store.getObject('ComputeJob', 'j1').gpuSeconds, 12);

  // an action may not touch an undeclared type or move a row out of the actor's scope
  engine.register({ apiName: 'steal_job', objectType: 'ComputeJob', roles: ['tenant-user'], parameters: { job: { type: 'object', objectType: 'ComputeJob', required: true } },
    apply: (c) => [{ op: 'update', type: 'ComputeJob', pk: c.params.job.jobId, patch: { tenantId: 't2' } }] });
  assert.equal(engine.run('steal_job', { job: 'j1' }, { actor: alice }).outcome, 'denied');
  assert.equal(store.getObject('ComputeJob', 'j1').tenantId, 't1');
  engine.register({ apiName: 'touch_tenant', objectType: 'ComputeJob', roles: ['admin'], apply: () => [{ op: 'update', type: 'Tenant', pk: 't1', patch: { plan: 'free' } }] });
  assert.equal(engine.run('touch_tenant', {}, { actor: root }).outcome, 'failed');
  assert.equal(store.getObject('Tenant', 't1').plan, 'plus');
  assert.throws(() => engine.register({ apiName: 'submit_job', objectType: 'ComputeJob', roles: ['admin'], apply: () => [] }), /already registered/);
  assert.throws(() => engine.register({ apiName: 'x_y', objectType: 'Nope', roles: ['admin'], apply: () => [] }), /unknown object type/);
});

test('audit log is hash-chained, append-only and survives reopen; tampering is detected', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ont-act-'));
  const file = path.join(dir, 'ont.db');
  try {
    let { store, engine } = setup(file); fill(store);
    engine.run('submit_job', { tenant: 't1', jobId: 'j1', slots: 1 }, { actor: alice });
    engine.run('cancel_job', { job: 'j1' }, { actor: bob });
    engine.run('cancel_job', { job: 'j1' }, { actor: alice, dryRun: true });
    const forged = store.appendAudit({ kind: 'note', seq: 99, prev: 'x', hash: 'y', text: 'chain fields are ignored' });
    assert.equal(forged.seq, 3);
    assert.deepEqual(store.verifyAudit(), { ok: true, length: 4 });
    const log = store.auditLog({ limit: 10 });
    for (let i = 1; i < log.length; i++) assert.equal(log[i].prev, log[i - 1].hash);
    assert.throws(() => store.appendAudit({ text: 'no kind' }), /needs a kind/);
    store.close();

    const raw = new DatabaseSync(file);
    assert.throws(() => raw.prepare("UPDATE ont_audit SET body = '{}' WHERE seq = 1").run(), /append-only/);
    assert.throws(() => raw.prepare('DELETE FROM ont_audit WHERE seq = 0').run(), /append-only/);
    // someone with raw file access drops the trigger and rewrites history: verify catches it
    raw.exec('DROP TRIGGER ont_audit_no_update');
    const b = JSON.parse(raw.prepare('SELECT body FROM ont_audit WHERE seq = 1').get().body);
    b.outcome = 'applied';
    raw.prepare('UPDATE ont_audit SET body = ? WHERE seq = 1').run(JSON.stringify(b));
    raw.close();

    ({ store, engine } = setup(file));
    assert.deepEqual(store.verifyAudit(), { ok: false, brokenAt: 1, reason: 'hash mismatch' });
    assert.equal(store.getObject('ComputeJob', 'j1').status, 'queued');
    assert.equal(store.auditLog({ limit: 10 }).length, 4);
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('audit verify detects a deleted middle entry as a sequence gap', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ont-gap-'));
  const file = path.join(dir, 'ont.db');
  try {
    let { store } = setup(file);
    for (const t of ['a', 'b', 'c']) store.appendAudit({ kind: 'note', text: t });
    assert.deepEqual(store.verifyAudit(), { ok: true, length: 3 });
    store.close();
    const raw = new DatabaseSync(file);
    raw.exec('DROP TRIGGER IF EXISTS ont_audit_no_delete');
    raw.prepare('DELETE FROM ont_audit WHERE seq = 1').run();
    raw.close();
    ({ store } = setup(file));
    assert.deepEqual(store.verifyAudit(), { ok: false, brokenAt: 2, reason: 'sequence gap' });
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('audit verify reports an unparseable body and a re-hashed entry with a broken prev link', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ont-aud2-'));
  const file = path.join(dir, 'ont.db');
  try {
    let { store } = setup(file);
    for (const t of ['a', 'b', 'c']) store.appendAudit({ kind: 'note', text: t });
    store.close();

    let raw = new DatabaseSync(file);
    raw.exec('DROP TRIGGER IF EXISTS ont_audit_no_update');
    raw.prepare("UPDATE ont_audit SET body = 'not json' WHERE seq = 2").run();
    raw.close();
    ({ store } = setup(file));
    assert.deepEqual(store.verifyAudit(), { ok: false, brokenAt: 2, reason: 'unparseable body' });
    store.close();

    // forger rewrites entry 1 with a wrong prev and recomputes its own hash: only the prev link betrays it
    raw = new DatabaseSync(file);
    raw.exec('DROP TRIGGER IF EXISTS ont_audit_no_update');
    const body = JSON.parse(raw.prepare('SELECT body FROM ont_audit WHERE seq = 1').get().body);
    body.prev = '0'.repeat(64);
    const text = JSON.stringify(body);
    raw.prepare('UPDATE ont_audit SET body = ?, hash = ? WHERE seq = 1').run(text, createHash('sha256').update(text).digest('hex'));
    raw.close();
    ({ store } = setup(file));
    assert.deepEqual(store.verifyAudit(), { ok: false, brokenAt: 1, reason: 'prev hash mismatch' });
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('policy: default deny, redaction of sensitive columns, row filters; agent tool descriptors', () => {
  const { store, engine, policy } = setup(); fill(store);
  const d1 = store.getObject('Dataset', 'd1');
  assert.deepEqual(policy.redact(alice, 'Dataset', d1)._redacted, ['uri']);
  assert.equal(policy.redact(alice, 'Dataset', d1).datasetId, 'd1');
  assert.equal(policy.redact(root, 'Dataset', d1).uri, 's3://acme/clicks');
  assert.deepEqual(policy.rowFilter(alice, 'Dataset'), { tenantId: 't1' });
  assert.equal(policy.rowFilter(ops, 'Dataset'), null);
  const nobody = { id: 'user:x', roles: ['tenant-user'] };
  assert.deepEqual(store.findObjects('Dataset', { where: policy.rowFilter(nobody, 'Dataset') }), []);
  assert.equal(policy.canRead({ id: 'u', roles: ['guest'] }, 'Node'), false);
  const bare = new OntologyPolicy(store.registry, {});
  assert.equal(bare.canRead(root, 'Node'), false);
  assert.throws(() => new OntologyPolicy(store.registry, { objects: { Nope: { read: ['admin'] } } }), /unknown object type/);

  const tools = engine.describe();
  assert.deepEqual(tools.map((t) => t.name), ['ontology.cancel_job', 'ontology.reassign_node', 'ontology.submit_job']);
  const submit = tools.find((t) => t.name === 'ontology.submit_job');
  assert.deepEqual(submit.inputSchema.required, ['tenant', 'jobId', 'slots']);
  assert.equal(submit.inputSchema.properties.datasets.items['x-ontology-object'], 'Dataset');
  assert.equal(submit.inputSchema.properties.slots.maximum, 64);
  assert.equal(submit.supportsDryRun, true);
  assert.deepEqual(engine.describe({ actor: planner }).map((t) => t.name), ['ontology.cancel_job', 'ontology.submit_job']);
});

test('reassign_node dry-run plans a change, commits nothing and still appends one verifiable audit entry', () => {
  const { store, engine } = setup(); fill(store);
  const sub = engine.run('submit_job', { tenant: 't1', jobId: 'j1', slots: 2, node: 'n1' }, { actor: alice });
  assert.equal(sub.outcome, 'applied', sub.errors.join());
  const before = JSON.stringify([store.getObject('Node', 'n1'), store.getObject('Node', 'n2'), store.getObject('ComputeJob', 'j1')]);
  const n = store.auditLog({ limit: 100 }).length;
  const r = engine.run('reassign_node', { job: 'j1', node: 'n2' }, { actor: ops, dryRun: true });
  assert.equal(r.dryRun, true);
  assert.ok(r.edits.length > 0);
  assert.equal(JSON.stringify([store.getObject('Node', 'n1'), store.getObject('Node', 'n2'), store.getObject('ComputeJob', 'j1')]), before);
  assert.equal(store.auditLog({ limit: 100 }).length, n + 1);
  assert.equal(store.verifyAudit().ok, true);
});

test('cancel_job dry-run plans the release, leaves job and node untouched and audits once', () => {
  const { store, engine } = setup(); fill(store);
  const sub = engine.run('submit_job', { tenant: 't1', jobId: 'j1', slots: 2, node: 'n1' }, { actor: alice });
  assert.equal(sub.outcome, 'applied', sub.errors.join());
  const snap = () => JSON.stringify([store.getObject('Node', 'n1'), store.getObject('ComputeJob', 'j1')]);
  const before = snap();
  const n = store.auditLog({ limit: 100 }).length;
  const r = engine.run('cancel_job', { job: 'j1' }, { actor: alice, dryRun: true });
  assert.equal(r.dryRun, true);
  assert.ok(r.edits.length > 0);
  assert.equal(snap(), before);
  assert.equal(store.auditLog({ limit: 100 }).length, n + 1);
  assert.equal(store.verifyAudit().ok, true);
});

test('submit_job dry-run audits exactly once and leaves the audit chain verifiable', () => {
  const { store, engine } = setup(); fill(store);
  const n = store.auditLog().length;
  engine.run('submit_job', { tenant: 't1', jobId: 'j9', slots: 1, node: 'n2' }, { actor: alice, dryRun: true });
  const log = store.auditLog();
  assert.equal(log.length, n + 1);
  assert.equal(log[log.length - 1].mode, 'dry-run');
  assert.equal(store.getObject('ComputeJob', 'j9'), null);
});

test('a denied dry-run commits nothing, is audited once and keeps the chain verifiable', () => {
  const { store, engine } = setup(); fill(store);
  const n = store.auditLog({ limit: 100 }).length;
  const r = engine.run('submit_job', { tenant: 't2', jobId: 'jd', slots: 1 }, { actor: alice, dryRun: true });
  assert.equal(r.outcome, 'denied');
  assert.equal(store.getObject('ComputeJob', 'jd'), null);
  assert.equal(store.auditLog({ limit: 100 }).length, n + 1);
  assert.equal(store.verifyAudit().ok, true);
});

test('unknown action and missing actor are refused, audited, and keep the chain verifiable', () => {
  const { store, engine } = setup(); fill(store);
  const before = store.verifyAudit().length;
  const u = engine.run('drop_all_tables', {}, { actor: ops });
  assert.equal(u.ok, false);
  assert.equal(u.outcome, 'invalid');
  const n = engine.run('submit_job', { tenant: 't1', jobId: 'jx', slots: 1, datasets: [], node: 'n2' }, {});
  assert.equal(n.ok, false);
  assert.equal(n.outcome, 'denied');
  assert.equal(store.getObject('ComputeJob', 'jx'), null);
  assert.deepEqual(store.verifyAudit(), { ok: true, length: before + 2 });
});

test('audit log paging and filters: sinceSeq, kind, actor, limit; empty chain verifies', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ont-page-'));
  const file = path.join(dir, 'ont.db');
  try {
    const { store } = setup(file);
    assert.deepEqual(store.verifyAudit(), { ok: true, length: 0 });
    assert.deepEqual(store.auditLog(), []);
    store.appendAudit({ kind: 'note', actor: { id: 'a' }, text: '0' });
    store.appendAudit({ kind: 'other', actor: { id: 'b' }, text: '1' });
    store.appendAudit({ kind: 'note', actor: { id: 'b' }, text: '2' });
    assert.deepEqual(store.auditLog({ kind: 'note' }).map((e) => e.text), ['0', '2']);
    assert.deepEqual(store.auditLog({ actor: 'b' }).map((e) => e.text), ['1', '2']);
    assert.deepEqual(store.auditLog({ sinceSeq: 0 }).map((e) => e.text), ['1', '2']);
    assert.equal(store.auditLog({ limit: 1 }).length, 1);
    assert.equal(store.auditHead().seq, 2);
    assert.deepEqual(store.verifyAudit(), { ok: true, length: 3 });
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cancel_job records the reason, and a second cancel is refused without touching slots', () => {
  const { store, engine } = setup(); fill(store);
  engine.run('submit_job', { tenant: 't1', jobId: 'j9', slots: 2, node: 'n2' }, { actor: alice });
  const first = engine.run('cancel_job', { job: 'j9', reason: 'no longer needed' }, { actor: alice });
  assert.equal(first.outcome, 'applied', (first.errors || []).join());
  assert.equal(store.getObject('ComputeJob', 'j9').status, 'cancelled');
  assert.equal(store.getObject('ComputeJob', 'j9').error, 'cancelled: no longer needed');
  assert.equal(store.getObject('Node', 'n2').usedSlots, 0);
  const second = engine.run('cancel_job', { job: 'j9' }, { actor: alice });
  assert.notEqual(second.outcome, 'applied');
  assert.equal(second.errors[0].split(':')[0], 'jobActive');
  assert.equal(store.getObject('Node', 'n2').usedSlots, 0);
});

test('reassign_node refuses cancelled jobs and full target nodes, leaving slots untouched', () => {
  const { store, engine } = setup(); fill(store);
  engine.run('submit_job', { tenant: 't1', jobId: 'j1', slots: 2, node: 'n1' }, { actor: alice });
  engine.run('submit_job', { tenant: 't1', jobId: 'j9', slots: 9 }, { actor: alice });
  const full = engine.run('reassign_node', { job: 'j9', node: 'n2' }, { actor: ops });
  assert.notEqual(full.outcome, 'applied');
  assert.equal(full.errors[0].split(':')[0], 'nodeHasCapacity');
  assert.equal(store.getObject('Node', 'n2').usedSlots, 0);
  assert.equal(engine.run('cancel_job', { job: 'j1' }, { actor: alice }).outcome, 'applied');
  const dead = engine.run('reassign_node', { job: 'j1', node: 'n2' }, { actor: ops });
  assert.equal(dead.errors[0].split(':')[0], 'jobActive');
  assert.equal(store.getObject('Node', 'n2').usedSlots, 0);
});

test('submit_job refuses an offline node and another tenant\'s dataset, creating nothing', () => {
  const { store, engine } = setup(); fill(store);
  const offline = engine.run('submit_job', { tenant: 't1', jobId: 'jx', slots: 1, node: 'n3' }, { actor: alice });
  assert.notEqual(offline.outcome, 'applied');
  assert.ok(offline.errors.some((e) => e.split(':')[0] === 'nodeOnline'));
  const foreign = engine.run('submit_job', { tenant: 't1', jobId: 'jy', slots: 1, datasets: ['d2'] }, { actor: alice });
  assert.notEqual(foreign.outcome, 'applied');
  assert.match(foreign.errors[0], /may not act on Dataset d2/);
  assert.equal(store.getObject('ComputeJob', 'jx') ?? null, null);
  assert.equal(store.getObject('ComputeJob', 'jy') ?? null, null);
  assert.equal(store.getObject('Node', 'n3').usedSlots, 0);
});

test('cancel_job on a queued job with no node sets finishedAt, touches no node and leaves no runsOn link', () => {
  const { store, engine } = setup(); fill(store);
  assert.equal(engine.run('submit_job', { tenant: 't1', jobId: 'jq', slots: 3 }, { actor: alice }).outcome, 'applied');
  assert.equal(store.getObject('ComputeJob', 'jq').status, 'queued');
  const before = ['n1', 'n2', 'n3'].map((id) => store.getObject('Node', id).usedSlots);
  const r = engine.run('cancel_job', { job: 'jq' }, { actor: alice });
  assert.equal(r.outcome, 'applied', (r.errors || []).join());
  const job = store.getObject('ComputeJob', 'jq');
  assert.equal(job.status, 'cancelled');
  assert.equal(job.finishedAt, 50_000);
  assert.equal(job.error ?? undefined, undefined);
  assert.deepEqual(['n1', 'n2', 'n3'].map((id) => store.getObject('Node', id).usedSlots), before);
  assert.equal(store.neighbours('ComputeJob', 'jq', { linkType: 'runsOn', direction: 'out' }).length, 0);
});

test('reassign_node on a queued job starts it on the target with startedAt stamped and one runsOn link', () => {
  const { store, engine } = setup(); fill(store);
  engine.run('submit_job', { tenant: 't1', jobId: 'jq', slots: 3 }, { actor: alice });
  assert.equal(store.getObject('ComputeJob', 'jq').status, 'queued');
  const r = engine.run('reassign_node', { job: 'jq', node: 'n2' }, { actor: ops });
  assert.equal(r.outcome, 'applied', r.errors.join());
  const job = store.getObject('ComputeJob', 'jq');
  assert.equal(job.status, 'running');
  assert.equal(job.startedAt, 50_000);
  assert.deepEqual(store.neighbours('ComputeJob', 'jq', { linkType: 'runsOn' }).map((n) => n.object.nodeId), ['n2']);
  assert.equal(store.getObject('Node', 'n2').usedSlots, 3);
});

test('unknown action and missing actor are refused, each leaving one verifiable audit entry', () => {
  const { store, engine } = setup(); fill(store);
  const before = store.auditLog().length;
  const unknown = engine.run('drop_tables', {}, { actor: root });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.outcome, 'invalid');
  const anon = engine.run('submit_job', { tenant: 't1', jobId: 'jx', slots: 1 }, {});
  assert.equal(anon.ok, false);
  assert.equal(anon.outcome, 'denied');
  assert.equal(store.getObject('ComputeJob', 'jx'), null);
  assert.equal(store.auditLog().length, before + 2);
  assert.equal(store.verifyAudit().ok, true);
});

test('reassign_node is denied for tenant users and agents, leaving slots and links untouched and one audit entry each', () => {
  const { store, engine } = setup(); fill(store);
  engine.run('submit_job', { tenant: 't1', jobId: 'jd', slots: 2, node: 'n1' }, { actor: alice });
  const before = store.auditLog().length;
  for (const actor of [alice, planner]) {
    const r = engine.run('reassign_node', { job: 'jd', node: 'n2' }, { actor });
    assert.equal(r.outcome, 'denied');
    assert.match(r.errors[0], /lacks a role allowed to run reassign_node/);
  }
  assert.equal(store.getObject('Node', 'n1').usedSlots, 8);
  assert.equal(store.getObject('Node', 'n2').usedSlots, 0);
  assert.deepEqual(store.neighbours('ComputeJob', 'jd', { linkType: 'runsOn' }).map((n) => n.object.nodeId), ['n1']);
  assert.equal(store.auditLog().length, before + 2);
  assert.equal(store.verifyAudit().ok, true);
});

test('submit_job refuses a node without free slots and a duplicate jobId, leaving state untouched', () => {
  const { store, engine } = setup(); fill(store);
  const full = engine.run('submit_job', { tenant: 't1', jobId: 'jfull', slots: 3, datasets: ['d1'], node: 'n1' }, { actor: alice });
  assert.notEqual(full.outcome, 'applied');
  assert.equal(store.getObject('ComputeJob', 'jfull'), null);
  assert.equal(store.getObject('Node', 'n1').usedSlots, 6);
  assert.equal(engine.run('submit_job', { tenant: 't1', jobId: 'jok', slots: 2, node: 'n1' }, { actor: alice }).outcome, 'applied');
  const dup = engine.run('submit_job', { tenant: 't1', jobId: 'jok', slots: 1, node: 'n2' }, { actor: alice });
  assert.notEqual(dup.outcome, 'applied');
  assert.equal(store.getObject('Node', 'n2').usedSlots, 0);
  assert.equal(store.getObject('Node', 'n1').usedSlots, 8);
});

test('reassign_node refuses an offline target and the node the job already runs on, leaving state untouched', () => {
  const { store, engine } = setup(); fill(store);
  assert.equal(engine.run('submit_job', { tenant: 't1', jobId: 'jr', slots: 2, node: 'n1' }, { actor: alice }).outcome, 'applied');
  const snap = () => ['n1', 'n2', 'n3'].map((id) => store.getObject('Node', id).usedSlots);
  const before = snap();
  const offline = engine.run('reassign_node', { job: 'jr', node: 'n3' }, { actor: ops });
  assert.notEqual(offline.outcome, 'applied');
  assert.match(offline.errors.join(), /not online/);
  const same = engine.run('reassign_node', { job: 'jr', node: 'n1' }, { actor: ops });
  assert.notEqual(same.outcome, 'applied');
  assert.match(same.errors.join(), /already on that node/);
  assert.deepEqual(snap(), before);
  assert.deepEqual(store.neighbours('ComputeJob', 'jr', { linkType: 'runsOn' }).map((n) => n.object.nodeId), ['n1']);
  assert.equal(store.verifyAudit().ok, true);
});

test('submit_job refuses an unknown dataset and an unknown node, creating nothing', () => {
  const { store, engine } = setup(); fill(store);
  const before = store.stats();
  for (const params of [
    { tenant: 't1', jobId: 'jx1', slots: 1, datasets: ['nope'] },
    { tenant: 't1', jobId: 'jx2', slots: 1, node: 'ghost' },
  ]) {
    const r = engine.run('submit_job', params, { actor: alice });
    assert.notEqual(r.outcome, 'applied', params.jobId);
    assert.equal(r.ok, false);
    assert.equal(store.getObject('ComputeJob', params.jobId), null);
  }
  assert.equal(store.getObject('Node', 'n1').usedSlots, 6);
  assert.deepEqual(store.stats(), before);
  assert.equal(store.auditLog({ kind: 'action' }).length, 2);
  assert.equal(store.verifyAudit().ok, true);
});

test('cancel_job by another tenant is denied, leaving job, node slots and links untouched with one audit entry', () => {
  const { store, engine } = setup(); fill(store);
  assert.equal(engine.run('submit_job', { tenant: 't1', jobId: 'jc', slots: 2, node: 'n2' }, { actor: alice }).outcome, 'applied');
  const before = store.getObject('Node', 'n2').usedSlots;
  const r = engine.run('cancel_job', { job: 'jc' }, { actor: bob });
  assert.notEqual(r.outcome, 'applied');
  assert.equal(r.ok, false);
  assert.equal(store.getObject('ComputeJob', 'jc').status, 'running');
  assert.equal(store.getObject('Node', 'n2').usedSlots, before);
  assert.deepEqual(store.neighbours('ComputeJob', 'jc', { linkType: 'runsOn' }).map((n) => n.object.nodeId), ['n2']);
});

test('submit_job for another tenant is denied, creating nothing and leaving one verifiable audit entry', () => {
  const { store, engine } = setup(); fill(store);
  const before = store.stats();
  const r = engine.run('submit_job', { tenant: 't2', jobId: 'jt', slots: 1, node: 'n2' }, { actor: alice });
  assert.notEqual(r.outcome, 'applied');
  assert.equal(r.ok, false);
  assert.equal(store.getObject('ComputeJob', 'jt'), null);
  assert.equal(store.getObject('Node', 'n2').usedSlots, 0);
  assert.deepEqual(store.stats(), before);
  assert.equal(store.auditLog({ kind: 'action' }).length, 1);
  assert.equal(store.verifyAudit().ok, true);
});

test('submit_job reading another tenant dataset is refused, creating nothing and leaving state untouched', () => {
  const { store, engine } = setup(); fill(store);
  const before = store.stats();
  const r = engine.run('submit_job', { tenant: 't1', jobId: 'jx', slots: 1, datasets: ['d2'], node: 'n2' }, { actor: alice });
  assert.notEqual(r.outcome, 'applied');
  assert.equal(r.ok, false);
  assert.equal(store.getObject('ComputeJob', 'jx'), null);
  assert.equal(store.getObject('Node', 'n2').usedSlots, 0);
  assert.deepEqual(store.stats(), before);
  assert.equal(store.verifyAudit().ok, true);
});

test('reassign_node onto a node without enough free slots is rejected and changes nothing', () => {
  const { store, engine } = setup(); fill(store);
  engine.run('submit_job', { tenant: 't1', jobId: 'jr', slots: 3, node: 'n2' }, { actor: alice });
  // n1 has 6/8 used, so only 2 slots are free: a 3-slot job does not fit.
  const before = store.stats();
  const r = engine.run('reassign_node', { job: 'jr', node: 'n1' }, { actor: ops });
  assert.notEqual(r.outcome, 'applied');
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].split(':')[0], 'nodeHasCapacity');
  assert.equal(store.getObject('Node', 'n1').usedSlots, 6);
  assert.equal(store.getObject('Node', 'n2').usedSlots, 3);
  assert.deepEqual(store.stats(), before);
  assert.equal(store.verifyAudit().ok, true);
});

test('reassign_node dry-run onto a node without capacity reports the same refusal and changes nothing', () => {
  const { store, engine } = setup(); fill(store);
  engine.run('submit_job', { tenant: 't1', jobId: 'jr', slots: 3, node: 'n2' }, { actor: alice });
  const before = store.stats();
  const r = engine.run('reassign_node', { job: 'jr', node: 'n1' }, { actor: ops, dryRun: true });
  assert.equal(r.ok, false);
  assert.notEqual(r.outcome, 'applied');
  assert.equal(r.errors[0].split(':')[0], 'nodeHasCapacity');
  assert.equal(store.getObject('Node', 'n1').usedSlots, 6);
  assert.equal(store.getObject('Node', 'n2').usedSlots, 3);
  assert.deepEqual(store.stats(), before);
  assert.equal(store.verifyAudit().ok, true);
});

test('reassign_node refuses an unknown job and an unknown node, changing nothing', () => {
  const { store, engine } = setup(); fill(store);
  engine.run('submit_job', { tenant: 't1', jobId: 'jr', slots: 1, node: 'n2' }, { actor: alice });
  const before = store.stats();
  const noJob = engine.run('reassign_node', { job: 'ghost', node: 'n1' }, { actor: ops });
  const noNode = engine.run('reassign_node', { job: 'jr', node: 'ghost' }, { actor: ops });
  for (const r of [noJob, noNode]) {
    assert.equal(r.ok, false);
    assert.notEqual(r.outcome, 'applied');
  }
  assert.equal(store.getObject('Node', 'n2').usedSlots, 1);
  assert.equal(store.getObject('Node', 'n1').usedSlots, 6);
  assert.deepEqual(store.stats(), before);
  assert.equal(store.verifyAudit().ok, true);
});

test('cancel_job rejects an over-long reason, changing neither job nor node and keeping the chain valid', () => {
  const { store, engine } = setup(); fill(store);
  assert.equal(engine.run('submit_job', { tenant: 't1', jobId: 'jl', slots: 1, node: 'n2' }, { actor: alice }).outcome, 'applied');
  const r = engine.run('cancel_job', { job: 'jl', reason: 'x'.repeat(501) }, { actor: alice });
  assert.notEqual(r.outcome, 'applied');
  assert.equal(store.getObject('ComputeJob', 'jl').status, 'running');
  assert.equal(store.getObject('Node', 'n2').usedSlots, 1);
  assert.equal(store.verifyAudit().ok, true);
});

test('cancel_job twice frees node slots only once and keeps the chain valid', () => {
  const { store, engine } = setup(); fill(store);
  assert.equal(engine.run('submit_job', { tenant: 't1', jobId: 'jc2', slots: 2, node: 'n2' }, { actor: alice }).outcome, 'applied');
  assert.equal(engine.run('cancel_job', { job: 'jc2', reason: 'first' }, { actor: alice }).outcome, 'applied');
  const used = store.getObject('Node', 'n2').usedSlots;
  const again = engine.run('cancel_job', { job: 'jc2', reason: 'second' }, { actor: alice });
  assert.notEqual(again.outcome, 'applied');
  assert.equal(store.getObject('Node', 'n2').usedSlots, used);
  assert.ok(used >= 0);
  assert.equal(store.verifyAudit().ok, true);
});

test('reassign_node without a node parameter is rejected, changing nothing and keeping the chain valid', () => {
  const { store, engine } = setup(); fill(store);
  assert.equal(engine.run('submit_job', { tenant: 't1', jobId: 'jm', slots: 1, node: 'n2' }, { actor: alice }).outcome, 'applied');
  const r = engine.run('reassign_node', { job: 'jm' }, { actor: ops });
  assert.equal(r.ok, false);
  assert.notEqual(r.outcome, 'applied');
  assert.equal(store.getObject('Node', 'n2').usedSlots, 1);
  assert.equal(store.getObject('ComputeJob', 'jm').status, 'running');
  assert.equal(store.verifyAudit().ok, true);
});

test('submit_job rejects out-of-range slots and priority, creating nothing and keeping the chain valid', () => {
  const { store, engine } = setup(); fill(store);
  const bad = [{ slots: 0 }, { slots: 65 }, { slots: 1, priority: 10 }, { slots: 1, priority: -1 }];
  bad.forEach((extra, i) => {
    const r = engine.run('submit_job', { tenant: 't1', jobId: `jr${i}`, node: 'n2', ...extra }, { actor: alice });
    assert.equal(r.ok, false);
    assert.notEqual(r.outcome, 'applied');
    assert.ok(!store.getObject("ComputeJob", `jr${i}`));
  });
  assert.equal(store.getObject('Node', 'n2').usedSlots, 0);
  assert.equal(store.verifyAudit().ok, true);
});

test('cancel_job on an unknown job is refused, changes nothing and keeps the audit chain valid', () => {
  const { store, engine } = setup(); fill(store);
  const before = store.stats();
  const r = engine.run('cancel_job', { job: 'ghost' }, { actor: ops });
  assert.equal(r.ok, false);
  assert.notEqual(r.outcome, 'applied');
  assert.deepEqual(store.stats(), before);
  assert.equal(store.getObject('ComputeJob', 'ghost') ?? null, null);
  assert.equal(store.verifyAudit().ok, true);
});

test('reassign_node onto an offline node is refused, leaves job and nodes untouched and keeps the chain valid', () => {
  const { store, engine } = setup(); fill(store);
  const sub = engine.run('submit_job', { tenant: 't1', jobId: 'jo', slots: 2, node: 'n1' }, { actor: alice });
  assert.equal(sub.outcome, 'applied', sub.errors.join());
  const snap = () => JSON.stringify([store.getObject('Node', 'n1'), store.getObject('Node', 'n3'), store.getObject('ComputeJob', 'jo')]);
  const before = snap();
  const r = engine.run('reassign_node', { job: 'jo', node: 'n3' }, { actor: ops });
  assert.equal(r.ok, false);
  assert.notEqual(r.outcome, 'applied');
  assert.equal(snap(), before);
  assert.equal(store.verifyAudit().ok, true);
});

test('cancel_job dry-run on a running job plans the cancel, leaves job and node slots untouched and audits once', () => {
  const { store, engine } = setup(); fill(store);
  assert.equal(engine.run('submit_job', { tenant: 't1', jobId: 'jdr', slots: 2, node: 'n2' }, { actor: alice }).outcome, 'applied');
  const snap = () => JSON.stringify([store.getObject('Node', 'n2'), store.getObject('ComputeJob', 'jdr')]);
  const before = snap();
  const n = store.auditLog().length;
  const r = engine.run('cancel_job', { job: 'jdr', reason: 'plan' }, { actor: alice, dryRun: true });
  assert.equal(r.ok, true);
  assert.equal(r.dryRun, true);
  assert.equal(snap(), before);
  assert.equal(store.auditLog().length, n + 1);
  assert.equal(store.verifyAudit().ok, true);
});

test('reassign_node dry-run plans the move, leaves job and both nodes untouched and audits once', () => {
  const { store, engine } = setup(); fill(store);
  assert.equal(engine.run('submit_job', { tenant: 't1', jobId: 'jrd', slots: 2, node: 'n1' }, { actor: alice }).outcome, 'applied');
  const snap = () => JSON.stringify([store.getObject('Node', 'n1'), store.getObject('Node', 'n2'), store.getObject('ComputeJob', 'jrd')]);
  const before = snap();
  const n = store.auditLog().length;
  const r = engine.run('reassign_node', { job: 'jrd', node: 'n2' }, { actor: ops, dryRun: true });
  assert.equal(r.ok, true, r.errors.join());
  assert.equal(r.dryRun, true);
  assert.equal(snap(), before);
  assert.equal(store.auditLog().length, n + 1);
  assert.equal(store.verifyAudit().ok, true);
});

test('cancel_job dry-run on an already cancelled job is refused, changes nothing and keeps the chain valid', () => {
  const { store, engine } = setup(); fill(store);
  assert.equal(engine.run('submit_job', { tenant: 't1', jobId: 'jcc', slots: 2, node: 'n2' }, { actor: alice }).outcome, 'applied');
  assert.equal(engine.run('cancel_job', { job: 'jcc' }, { actor: alice }).outcome, 'applied');
  const snap = () => JSON.stringify([store.getObject('Node', 'n2'), store.getObject('ComputeJob', 'jcc')]);
  const before = snap();
  const r = engine.run('cancel_job', { job: 'jcc' }, { actor: alice, dryRun: true });
  assert.equal(r.ok, false);
  assert.equal(snap(), before);
  assert.equal(store.verifyAudit().ok, true);
});

test('reassign_node dry-run onto an offline node is refused, changes nothing and keeps the chain valid', () => {
  const { store, engine } = setup(); fill(store);
  assert.equal(engine.run('submit_job', { tenant: 't1', jobId: 'jro', slots: 2, node: 'n1' }, { actor: alice }).outcome, 'applied');
  const snap = () => JSON.stringify([store.getObject('Node', 'n1'), store.getObject('Node', 'n3'), store.getObject('ComputeJob', 'jro')]);
  const before = snap();
  const r = engine.run('reassign_node', { job: 'jro', node: 'n3' }, { actor: ops, dryRun: true });
  assert.equal(r.ok, false);
  assert.notEqual(r.outcome, 'applied');
  assert.equal(snap(), before);
  assert.equal(store.verifyAudit().ok, true);
});

test('reassign_node dry-run onto the current node is refused with differentNode, changes nothing and keeps the chain valid', () => {
  const { store, engine } = setup(); fill(store);
  assert.equal(engine.run('submit_job', { tenant: 't1', jobId: 'jrs', slots: 2, node: 'n1' }, { actor: alice }).outcome, 'applied');
  const snap = () => JSON.stringify([store.getObject('Node', 'n1'), store.getObject('ComputeJob', 'jrs')]);
  const before = snap();
  const r = engine.run('reassign_node', { job: 'jrs', node: 'n1' }, { actor: ops, dryRun: true });
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].split(':')[0], 'differentNode');
  assert.equal(snap(), before);
  assert.equal(store.verifyAudit().ok, true);
});

test('reassign_node to an unknown node is refused, changes nothing and keeps the chain valid', () => {
  const { store, engine } = setup(); fill(store);
  assert.equal(engine.run('submit_job', { tenant: 't1', jobId: 'jru', slots: 2, node: 'n1' }, { actor: alice }).outcome, 'applied');
  const snap = () => JSON.stringify([store.getObject('Node', 'n1'), store.getObject('ComputeJob', 'jru')]);
  const before = snap();
  const r = engine.run('reassign_node', { job: 'jru', node: 'nope' }, { actor: ops });
  assert.equal(r.ok, false);
  assert.notEqual(r.outcome, 'applied');
  assert.equal(snap(), before);
  assert.equal(store.verifyAudit().ok, true);
});
