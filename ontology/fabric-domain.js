// The FABRIC compute domain, seeded into an ontology registry.
// Object types: Tenant, ComputeJob, Node, Dataset, Model, Artifact.
// Links: Tenant-owns-ComputeJob, ComputeJob-runsOn-Node, ComputeJob-reads-Dataset,
//        ComputeJob-produces-Artifact, ComputeJob-usesModel-Model.
// Metrics: jobThroughput, failureRate, nodeUtilisation, gpuSecondsTotal.
// These are the one canonical definitions; agents and APIs read them instead of re-deriving.

import { OntologyRegistry } from './registry.js';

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
