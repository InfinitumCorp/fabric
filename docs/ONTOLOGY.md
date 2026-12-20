# FABRIC Ontology

A Databricks Unity Ontology-style layer: one governed place that says what the business objects
are, how they connect, and how each KPI is calculated, so agents and APIs stop guessing.

Status: the registry is built and tested. Seed domain, instance store, lineage, actions/policies,
query engine and the HTTP/agent surface are still to come (see the build log).

## Registry (`ontology/registry.js`)

Plain ESM, no dependencies, same style as `server/`. Tests: `test/ontology-registry.test.js`
(part of `npm test`).

### Object Types
`registerObjectType({ apiName, displayName?, description?, primaryKey, properties, tags?, metadata? })`

- `apiName` is PascalCase; property names are lowerCamel.
- Property types: `string`, `integer`, `number`, `boolean`, `timestamp` (epoch ms), `enum`
  (needs `values`), `json`. A property is a type name or `{ type, required?, values?, description?, sensitive? }`.
  `sensitive` marks a column for column-level policies.
- The primary key must be a `string` or `integer` property and is always required.
- Every type starts at `version: 1` with a `history` entry.

`updateObjectType(def, { breaking })` diffs against the current schema:
- No change: nothing happens.
- Additive (new optional property, new enum values, annotations): version + 1, recorded as `additive`.
- Breaking (removed property, type change, new required property, lost enum values, new primary key):
  refused unless `{ breaking: true }`. Even then it is refused if a metric or link depends on what changes.

`deprecateObjectType(apiName, reason, { replacedBy })` bumps the version and records it. A deprecated type
refuses new full writes and new link types; existing links still load.

`validateObject(apiName, obj, { partial })` returns `{ ok, errors }`. It rejects unknown properties,
missing required ones and wrong types. `partial` is for patches, where a primary key can't be cleared.
`assertObject` throws instead.

### Link Types
`registerLinkType({ apiName, source, target, cardinality, directed?, inverseName?, tags? })`

- `cardinality`: `one-to-one`, `one-to-many`, `many-to-one`, `many-to-many`.
- Both endpoints must be registered and not deprecated.
- `validateLink(apiName, sourceType, targetType, { fromSource, toTarget })` checks one link instance
  against its endpoint types and the number of links each endpoint already has.

### Metric Definitions
One name means one canonical computation, and a name can't be registered twice.

- Simple: `{ apiName, objectType, aggregation: count|sum|avg|min|max, property?, filter?, unit? }`
- Ratio: `{ apiName, objectType, ratio: { numerator: <simple>, denominator: <simple> } }`

`property` must be numeric. A `filter` is `{ property: value | [values] }` and is type-checked against the schema.
`evaluateMetric(apiName, objects)` returns a number, or `null` when the metric is undefined
(avg/min/max over nothing, or a zero denominator).

### Persistence
`registry.toJSON()` gives a `fabric-ontology/1` document, and `OntologyRegistry.fromJSON(doc)` rebuilds the
registry. It re-validates every definition, so a hand-edited or tampered file can't load an invalid schema.

## FABRIC domain (`ontology/fabric-domain.js`)
`seedFabricOntology(registry?)` registers the product's compute domain:

| Object type | Primary key | Notes |
|---|---|---|
| `Tenant` | `tenantId` | plan: free / plus / enterprise |
| `Node` (Node / worker) | `nodeId` | status online / draining / offline, `capacitySlots`, `usedSlots` |
| `Dataset` | `datasetId` | classification public / internal / restricted; `uri` is marked sensitive |
| `Model` | `modelId` | name, version, framework, parameterCount |
| `Artifact` | `artifactId` | kind checkpoint / model / report / log; `uri` is marked sensitive |
| `ComputeJob` | `jobId` | status queued / running / succeeded / failed / cancelled, gpuSeconds, timestamps |

Links: `Tenant -owns-> ComputeJob` (one-to-many), `ComputeJob -runsOn-> Node` (many-to-one),
`ComputeJob -reads-> Dataset` (many-to-many), `ComputeJob -produces-> Artifact` (one-to-many),
`ComputeJob -usesModel-> Model` (many-to-one).

Metrics (the only definitions agents should use):
- `jobThroughput`: count of jobs with status `succeeded`. Pass a `finishedAt` filter to pick a time window.
- `failureRate`: failed jobs divided by finished jobs (succeeded + failed). Cancelled jobs are left out.
- `nodeUtilisation`: sum of `usedSlots` divided by sum of `capacitySlots`, over online nodes only.
- `gpuSecondsTotal`: sum of `gpuSeconds`.

## Instance store (`ontology/store.js`)
`openOntologyStore(file?, { registry?, now? })` opens a SQLite database through `node:sqlite`, with the same
WAL and `synchronous=FULL` settings as `server/store.js`. With no file it uses memory. The registry is saved
in the same database (`ont_meta`), so reopening a file without passing a registry restores the schema too.

- `createObject(type, obj)`, `updateObject(type, pk, patch, { expectedRev })`, `getObject`, and
  `deleteObject(type, pk, { cascade })` validate every write against the registry. A patch can't change the
  primary key, and `null` clears an optional property. Each object has a `_rev` for optimistic concurrency.
  A delete is refused while links still touch the object, unless you pass `cascade: true`.
- `link(linkType, src, dst)` and `unlink(...)`: both endpoints must exist. Cardinality is checked against the
  stored links inside one `BEGIN IMMEDIATE` transaction.
- `findObjects(type, { where, orderBy, desc, limit, offset })` and `countObjects(type, { where })`. `where`
  is `{ prop: value | [values] | { eq, ne, gt, gte, lt, lte, in, contains, exists } }`. Property names are
  checked against the schema, and every value and JSON path is a bound parameter. `limit` is capped at 1000.
- `neighbours(type, pk, { linkType, direction: 'out' | 'in' | 'both' })` returns the objects one hop away.
- `metric(apiName, { where })` evaluates a governed metric over the stored rows, narrowed by `where`.
- `replaceRegistry(next)` swaps in a changed schema. It is refused if any stored row would stop validating,
  or if a removed link type still has instances.

## Lineage and provenance (`ontology/lineage.js`)
`openLineageGraph(file | null)` opens a SQLite lineage graph (it can share the instance store's file).
Nodes are named `<kind>:<name>`. The kinds are `source`, `column` (`system.table.col`), `transform`,
`object`, `field` (`ObjectType.property`), `link`, `metric`, `action`, `consumer` and `agent`.
Edges point downstream, and the graph stays acyclic: an edge that would close a cycle is refused.

- `syncFromRegistry(registry)` derives the registry's lineage: field → object type, object type → link type,
  and field → metric for each property a metric aggregates or filters on (a metric with neither depends
  on its object type). Derived nodes and edges are marked `derived`. They cannot be removed by hand, and
  a re-sync drops the ones the registry no longer implies. It keeps a derived node that hand-recorded
  edges still use and reports it in `kept`.
- `addEdge({ from, to, relation, fromNode?, toNode? }, { actor })` records hand provenance (sources, columns,
  transforms, consumers, agents). An inline `fromNode`/`toNode` is created in the same transaction as
  the edge, so it is rolled back if the edge is refused.
- `impact(id, { maxDepth, kinds })` lists everything downstream of a node: depth, relation and one shortest
  path for each, plus `byKind`. Ask about a `field:` for field-level precision. A `column:` that goes
  through a transform writing several fields reaches every metric those fields feed.
- `upstream(id, { maxDepth, kinds })` is the reverse walk (where a metric's data comes from).
- `events()` is the audit trail: seq, timestamp, actor, op and subject. The table is append-only, and
  SQLite triggers abort UPDATE and DELETE on it.

`seedFabricLineage(graph, registry)` (in `fabric-domain.js`) records the scheduler DB and node telemetry
sources → `job-sync`/`node-sync` → ComputeJob/Node fields, and the metrics → `ops-dashboard` and
`agent:capacity-planner`.

## Extending
Add the object type, then its links, then its metrics, in that order (links and metrics refuse unknown types).
To change a schema, go through `updateObjectType`. Never edit stored JSON by hand.
After any registry change, run `lineage.syncFromRegistry(registry)`, then record new upstream and
downstream edges with `addEdge`.
