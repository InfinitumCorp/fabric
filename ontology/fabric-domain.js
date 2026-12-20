// The FABRIC compute domain, seeded into an ontology registry.
// Object types: Tenant, ComputeJob, Node, Dataset, Model, Artifact.
// Links: Tenant-owns-ComputeJob, ComputeJob-runsOn-Node, ComputeJob-reads-Dataset,
//        ComputeJob-produces-Artifact, ComputeJob-usesModel-Model.
// Metrics: jobThroughput, failureRate, nodeUtilisation, gpuSecondsTotal.
// These are the one canonical definitions; agents and APIs read them instead of re-deriving.

import { OntologyRegistry } from './registry.js';
import { OntologyPolicy } from './policy.js';
import { ActionEngine } from './actions.js';

export const JOB_STATUSES = Object.freeze(['queued', 'running', 'succeeded', 'failed', 'cancelled']);
export const NODE_STATUSES = Object.freeze(['online', 'draining', 'offline']);

export const OBJECT_TYPES = Object.freeze([
  {
    apiName: 'Tenant',
    description: 'An account that owns compute jobs and datasets.',
    primaryKey: 'tenantId',
    properties: {
      tenantId: 'string',
      name: { type: 'string', required: true },
      plan: { type: 'enum', values: ['free', 'plus', 'enterprise'], required: true },
      createdAt: 'timestamp',
    },
    tags: ['compute', 'tenancy'],
  },
  {
    apiName: 'Node',
    displayName: 'Node / worker',
    description: 'A worker that runs compute jobs in fixed slots.',
    primaryKey: 'nodeId',
    properties: {
      nodeId: 'string',
      region: { type: 'string', required: true },
      status: { type: 'enum', values: [...NODE_STATUSES], required: true },
      capacitySlots: { type: 'integer', required: true },
      usedSlots: 'integer',
      gpuModel: 'string',
      lastHeartbeatAt: 'timestamp',
    },
    tags: ['compute', 'infrastructure'],
  },
  {
    apiName: 'Dataset',
    description: 'An input dataset a job reads.',
    primaryKey: 'datasetId',
    properties: {
      datasetId: 'string',
      tenantId: { type: 'string', required: true },
      name: { type: 'string', required: true },
      uri: { type: 'string', sensitive: true },
      sizeBytes: 'integer',
      classification: { type: 'enum', values: ['public', 'internal', 'restricted'], required: true },
    },
    tags: ['compute', 'data'],
  },
  {
    apiName: 'Model',
    description: 'A model a job trains or serves.',
    primaryKey: 'modelId',
    properties: {
      modelId: 'string',
      name: { type: 'string', required: true },
      version: 'string',
      framework: 'string',
      parameterCount: 'integer',
    },
    tags: ['compute', 'ml'],
  },
  {
    apiName: 'Artifact',
    description: 'An output produced by exactly one job.',
    primaryKey: 'artifactId',
    properties: {
      artifactId: 'string',
      kind: { type: 'enum', values: ['checkpoint', 'model', 'report', 'log'], required: true },
      uri: { type: 'string', sensitive: true },
      sizeBytes: 'integer',
      createdAt: 'timestamp',
    },
    tags: ['compute', 'data'],
  },
  {
    apiName: 'ComputeJob',
    displayName: 'Compute job',
    description: 'One unit of submitted work.',
    primaryKey: 'jobId',
    properties: {
      jobId: 'string',
      tenantId: { type: 'string', required: true },
      status: { type: 'enum', values: [...JOB_STATUSES], required: true },
      priority: 'integer',
      slots: 'integer',
      gpuSeconds: 'number',
      submittedAt: 'timestamp',
      startedAt: 'timestamp',
      finishedAt: 'timestamp',
      error: 'string',
    },
    tags: ['compute'],
  },
]);

export const LINK_TYPES = Object.freeze([
  { apiName: 'owns', source: 'Tenant', target: 'ComputeJob', cardinality: 'one-to-many', inverseName: 'ownedBy', description: 'A job has exactly one owning tenant.' },
  { apiName: 'runsOn', source: 'ComputeJob', target: 'Node', cardinality: 'many-to-one', inverseName: 'runs', description: 'A job is placed on at most one node at a time.' },
  { apiName: 'reads', source: 'ComputeJob', target: 'Dataset', cardinality: 'many-to-many', inverseName: 'readBy' },
  { apiName: 'produces', source: 'ComputeJob', target: 'Artifact', cardinality: 'one-to-many', inverseName: 'producedBy', description: 'An artifact comes from exactly one job.' },
  { apiName: 'usesModel', source: 'ComputeJob', target: 'Model', cardinality: 'many-to-one', inverseName: 'usedBy' },
]);

export const METRICS = Object.freeze([
  {
    apiName: 'jobThroughput',
    displayName: 'Job throughput',
    description: 'Jobs that finished successfully. Scope a time window with a finishedAt filter.',
    objectType: 'ComputeJob',
    aggregation: 'count',
    filter: { status: 'succeeded' },
    unit: 'jobs',
  },
  {
    apiName: 'failureRate',
    displayName: 'Failure rate',
    description: 'Failed jobs over finished (succeeded or failed) jobs. Cancelled jobs are excluded.',
    objectType: 'ComputeJob',
    ratio: {
      numerator: { aggregation: 'count', filter: { status: 'failed' } },
      denominator: { aggregation: 'count', filter: { status: ['succeeded', 'failed'] } },
    },
    unit: 'ratio',
  },
  {
    apiName: 'nodeUtilisation',
    displayName: 'Node utilisation',
    description: 'Used slots over capacity slots across online nodes.',
    objectType: 'Node',
    ratio: {
      numerator: { aggregation: 'sum', property: 'usedSlots', filter: { status: 'online' } },
      denominator: { aggregation: 'sum', property: 'capacitySlots', filter: { status: 'online' } },
    },
    unit: 'ratio',
  },
  {
    apiName: 'gpuSecondsTotal',
    displayName: 'GPU seconds',
    objectType: 'ComputeJob',
    aggregation: 'sum',
    property: 'gpuSeconds',
    unit: 's',
  },
]);

// Registers the domain into `registry` (or a new one) and returns it.
export function seedFabricOntology(registry = new OntologyRegistry()) {
  for (const t of OBJECT_TYPES) registry.registerObjectType(t);
  for (const l of LINK_TYPES) registry.registerLinkType(l);
  for (const m of METRICS) registry.registerMetric(m);
  return registry;
}

// Hand-recorded provenance for the fabric domain: where job and node rows come from upstream and
// who reads the governed metrics downstream. The registry-implied part (fields -> object types,
// fields -> metrics, object types -> link types) comes from lineage.syncFromRegistry(registry).
export const LINEAGE = Object.freeze([
  { from: 'source:scheduler-db', to: 'column:scheduler-db.jobs.state', relation: 'contains' },
  { from: 'source:scheduler-db', to: 'column:scheduler-db.jobs.gpu_ms', relation: 'contains' },
  { from: 'source:scheduler-db', to: 'column:scheduler-db.jobs.ended_at', relation: 'contains' },
  { from: 'source:node-telemetry', to: 'column:node-telemetry.heartbeat.slots_used', relation: 'contains' },
  { from: 'source:node-telemetry', to: 'column:node-telemetry.heartbeat.slots_total', relation: 'contains' },
  { from: 'column:scheduler-db.jobs.state', to: 'transform:job-sync', relation: 'feeds' },
  { from: 'column:scheduler-db.jobs.gpu_ms', to: 'transform:job-sync', relation: 'feeds' },
  { from: 'column:scheduler-db.jobs.ended_at', to: 'transform:job-sync', relation: 'feeds' },
  { from: 'transform:job-sync', to: 'field:ComputeJob.status', relation: 'maps' },
  { from: 'transform:job-sync', to: 'field:ComputeJob.gpuSeconds', relation: 'maps' },
  { from: 'transform:job-sync', to: 'field:ComputeJob.finishedAt', relation: 'maps' },
  { from: 'column:node-telemetry.heartbeat.slots_used', to: 'transform:node-sync', relation: 'feeds' },
  { from: 'column:node-telemetry.heartbeat.slots_total', to: 'transform:node-sync', relation: 'feeds' },
  { from: 'transform:node-sync', to: 'field:Node.usedSlots', relation: 'maps' },
  { from: 'transform:node-sync', to: 'field:Node.capacitySlots', relation: 'maps' },
  { from: 'metric:jobThroughput', to: 'consumer:ops-dashboard', relation: 'readBy' },
  { from: 'metric:failureRate', to: 'consumer:ops-dashboard', relation: 'readBy' },
  { from: 'metric:nodeUtilisation', to: 'consumer:ops-dashboard', relation: 'readBy' },
  { from: 'metric:nodeUtilisation', to: 'agent:capacity-planner', relation: 'readBy' },
  { from: 'metric:failureRate', to: 'agent:capacity-planner', relation: 'readBy' },
]);

// Syncs the registry into `graph` and records LINEAGE, declaring any endpoint not yet present.
export function seedFabricLineage(graph, registry, { actor = 'fabric-seed' } = {}) {
  graph.syncFromRegistry(registry);
  for (const e of LINEAGE) {
    const decl = (id) => (graph.getNode(id) ? undefined : { label: id.slice(id.indexOf(':') + 1) });
    graph.addEdge({ ...e, fromNode: decl(e.from), toNode: decl(e.to) }, { actor });
  }
  return graph;
}

// ----- governance: roles, row/column policy and the three fabric actions -----
// Roles: tenant-user (scoped to attributes.tenantId), agent (an AI agent acting for a tenant,
// same scope), operator (fleet-wide, no sensitive columns), admin (everything).
const ALL = ['tenant-user', 'agent', 'operator', 'admin'];
const TENANT_SCOPE = { property: 'tenantId', attribute: 'tenantId', bypassRoles: ['operator', 'admin'] };

export const POLICY = Object.freeze({
  sensitiveRoles: ['admin'],
  objects: {
    Tenant: { read: ALL, write: ['admin'], rowScope: TENANT_SCOPE },
    ComputeJob: { read: ALL, write: ALL, rowScope: TENANT_SCOPE, columns: { gpuSeconds: { write: ['operator', 'admin'] } } },
    Node: { read: ALL, write: ['operator', 'admin'] },
    Dataset: { read: ALL, write: ['tenant-user', 'admin'], rowScope: TENANT_SCOPE },
    Model: { read: ALL, write: ['operator', 'admin'] },
    Artifact: { read: ALL, write: ['operator', 'admin'] },
  },
});

const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const ACTIVE = ['queued', 'running'];
const freeSlots = (n) => (n.capacitySlots || 0) - (n.usedSlots || 0);
const slotsOf = (job) => job.slots || 1;

export const ACTIONS = Object.freeze([
  {
    apiName: 'submit_job',
    displayName: 'Submit job',
    description: 'Create a compute job for a tenant. With a node it is placed immediately (running) and the node\'s used slots go up; without one it is queued.',
    objectType: 'ComputeJob',
    roles: ALL,
    writes: ['Node'],
    parameters: {
      tenant: { type: 'object', objectType: 'Tenant', required: true },
      jobId: { type: 'string', required: true, pattern: JOB_ID, maxLength: 64 },
      slots: { type: 'integer', required: true, min: 1, max: 64 },
      priority: { type: 'integer', min: 0, max: 9 },
      datasets: { type: 'list', items: { type: 'object', objectType: 'Dataset' }, maxItems: 16 },
      model: { type: 'object', objectType: 'Model' },
      node: { type: 'object', objectType: 'Node' },
    },
    preconditions: [
      { name: 'jobIdFree', message: 'a job with this id already exists', check: (c) => !c.get('ComputeJob', c.params.jobId) },
      { name: 'datasetsOwnedByTenant', message: 'every dataset must belong to the tenant', check: (c) => (c.params.datasets || []).every((d) => d.tenantId === c.params.tenant.tenantId) },
      { name: 'nodeOnline', message: 'the node is not online', check: (c) => !c.params.node || c.params.node.status === 'online' },
      { name: 'nodeHasCapacity', message: 'the node does not have enough free slots', check: (c) => !c.params.node || freeSlots(c.params.node) >= c.params.slots },
    ],
    apply(c) {
      const { tenant, jobId, slots, priority, datasets = [], model, node } = c.params;
      const job = { jobId, tenantId: tenant.tenantId, status: node ? 'running' : 'queued', slots, submittedAt: c.now };
      if (priority !== undefined) job.priority = priority;
      if (node) job.startedAt = c.now;
      const edits = [{ op: 'create', type: 'ComputeJob', object: job }, { op: 'link', linkType: 'owns', source: tenant.tenantId, target: jobId }];
      for (const d of datasets) edits.push({ op: 'link', linkType: 'reads', source: jobId, target: d.datasetId });
      if (model) edits.push({ op: 'link', linkType: 'usesModel', source: jobId, target: model.modelId });
      if (node) {
        edits.push({ op: 'link', linkType: 'runsOn', source: jobId, target: node.nodeId });
        edits.push({ op: 'update', type: 'Node', pk: node.nodeId, patch: { usedSlots: (node.usedSlots || 0) + slots }, expectedRev: node._rev });
      }
      return edits;
    },
  },
  {
    apiName: 'cancel_job',
    displayName: 'Cancel job',
    description: 'Cancel a queued or running job and release its node slots.',
    objectType: 'ComputeJob',
    roles: ALL,
    writes: ['Node'],
    parameters: {
      job: { type: 'object', objectType: 'ComputeJob', required: true },
      reason: { type: 'string', maxLength: 500 },
    },
    preconditions: [
      { name: 'jobActive', message: 'only queued or running jobs can be cancelled', check: (c) => ACTIVE.includes(c.params.job.status) },
    ],
    apply(c) {
      const { job, reason } = c.params;
      const patch = { status: 'cancelled', finishedAt: c.now };
      if (reason) patch.error = `cancelled: ${reason}`;
      const edits = [{ op: 'update', type: 'ComputeJob', pk: job.jobId, patch, expectedRev: job._rev }];
      for (const n of c.linked('ComputeJob', job.jobId, 'runsOn')) {
        edits.push({ op: 'unlink', linkType: 'runsOn', source: job.jobId, target: n.nodeId });
        edits.push({ op: 'update', type: 'Node', pk: n.nodeId, patch: { usedSlots: Math.max(0, (n.usedSlots || 0) - slotsOf(job)) }, expectedRev: n._rev });
      }
      return edits;
    },
  },
  {
    apiName: 'reassign_node',
    displayName: 'Reassign node',
    description: 'Move a queued or running job to another online node, moving its slots with it. Operators and admins only.',
    objectType: 'ComputeJob',
    roles: ['operator', 'admin'],
    writes: ['Node'],
    parameters: {
      job: { type: 'object', objectType: 'ComputeJob', required: true },
      node: { type: 'object', objectType: 'Node', required: true },
    },
    preconditions: [
      { name: 'jobActive', message: 'only queued or running jobs can be reassigned', check: (c) => ACTIVE.includes(c.params.job.status) },
      { name: 'nodeOnline', message: 'the target node is not online', check: (c) => c.params.node.status === 'online' },
      { name: 'differentNode', message: 'the job is already on that node', check: (c) => !c.linked('ComputeJob', c.params.job.jobId, 'runsOn').some((n) => n.nodeId === c.params.node.nodeId) },
      { name: 'nodeHasCapacity', message: 'the target node does not have enough free slots', check: (c) => freeSlots(c.params.node) >= slotsOf(c.params.job) },
    ],
    apply(c) {
      const { job, node } = c.params;
      const edits = [];
      for (const n of c.linked('ComputeJob', job.jobId, 'runsOn')) {
        edits.push({ op: 'unlink', linkType: 'runsOn', source: job.jobId, target: n.nodeId });
        edits.push({ op: 'update', type: 'Node', pk: n.nodeId, patch: { usedSlots: Math.max(0, (n.usedSlots || 0) - slotsOf(job)) }, expectedRev: n._rev });
      }
      edits.push({ op: 'link', linkType: 'runsOn', source: job.jobId, target: node.nodeId });
      edits.push({ op: 'update', type: 'Node', pk: node.nodeId, patch: { usedSlots: (node.usedSlots || 0) + slotsOf(job) }, expectedRev: node._rev });
      if (job.status === 'queued') edits.push({ op: 'update', type: 'ComputeJob', pk: job.jobId, patch: { status: 'running', startedAt: c.now }, expectedRev: job._rev });
      return edits;
    },
  },
]);

// Builds the fabric policy and an action engine with submit_job, cancel_job and reassign_node.
export function openFabricActions(store, { now } = {}) {
  const policy = new OntologyPolicy(store.registry, POLICY);
  const engine = new ActionEngine({ store, policy, now });
  for (const a of ACTIONS) engine.register(a);
  return { policy, engine };
}
