# FABRIC Ontology

A Databricks Unity Ontology-style layer: one governed place that says what the business objects
are, how they connect, and how each KPI is calculated, so agents and APIs stop guessing.

Status: registry, seed domain, instance store, query engine, lineage, and actions with policies and
an audit log are built and tested. The HTTP/agent surface is still to come.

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

## Query engine (`ontology/store.js`)

Link traversal and grouped metrics run on the same SQLite store, so they always see committed data.

- `traverse(type, pk, { maxDepth = 2, direction, linkTypes, types, limit })` walks the graph breadth-first from one object. Each object it reaches is returned once, at its shallowest `depth`, with the `path` of hops that reached it (`{ linkType, direction, type, pk }`). `linkTypes` limits which links are followed. `types` limits which objects are returned, but the walk still passes through the other types. `maxDepth` is capped at 6, and one walk visits at most 5,000 objects; when a limit cuts the result short, `truncated` is true.
- `paths(fromType, fromPk, toType, toPk, { maxDepth = 3, direction, linkTypes, maxPaths = 20 })` lists every simple path (no object visited twice) between two objects, shortest first. Example: which tenants share a node, through which jobs.
- `metricGroupBy(metric, { groupBy, where, bucketMs })` splits a governed metric by 1 to 4 properties of its object type. Each group uses the metric's single canonical computation, so the per-group values agree with `metric()`. `total` is the ungrouped value over the same rows. `bucketMs` rounds numeric or timestamp keys down into fixed-width buckets, for example `{ groupBy: 'finishedAt', bucketMs: 3_600_000 }` for hourly throughput. Rows without the property are grouped under `null`, which sorts last. A result can have at most 1,000 groups.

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

## Actions, policies and audit (`ontology/actions.js`, `ontology/policy.js`)
Writes from agents and APIs go through **Action Types**. An Action Type is bound to one object
type and declares:
- typed `parameters`: string (with `maxLength` and `pattern`), integer/number/timestamp (with `min`/`max`),
  boolean, enum, `object` references (`{ type: 'object', objectType }`) and `list`s of these;
- the `roles` allowed to run it (RBAC);
- `writes`: the object types its edits may touch, which are the bound type plus any declared side effects;
- named `preconditions` over the resolved inputs and the live data;
- `apply(ctx)`, which returns a plan of plain edits: `create`, `update`, `delete`, `link` or `unlink`.

`engine.run(name, params, { actor, dryRun })` takes these steps:
1. Checks the actor's role, then validates the parameters. Unknown or mistyped parameters give `invalid`.
2. Resolves each object reference. A reference that does not exist gives `invalid`; one outside
   the actor's row scope gives `denied`.
3. Runs the preconditions. Any failure gives `rejected`, with the names of the failed checks.
4. Plans the edits and checks them against the policy. For the bound type, the actor needs the
   type's write role, the row has to be in scope both before and after the edit, and every
   written column has to pass the column rules. Edits to undeclared types give `failed`.
5. Applies the edits in one transaction. The store's transactions nest (savepoints), so a refusal on
   any edit rolls back every earlier edit of that action.

With `dryRun: true`, the same edits run inside `store.simulate()`, which always rolls back. The
result is the planned edits plus their before/after states (`simulated`). Because the dry-run uses
the real schema, cardinality and revision checks, a dry-run that passes means a commit would pass
against the same data.

Every attempt gets one entry in the store's **audit log**, including denials, invalid calls and
dry-runs. The log is hash-chained: each body carries `prev`, the previous entry's sha256, the same
scheme as the server ledger. SQLite triggers refuse UPDATE and DELETE. `verifyAudit()` re-walks the
chain and reports where it breaks if someone rewrites history with raw file access. A committed
action and its audit entry share one transaction. Callers cannot set the chain fields
(`seq`, `prev`, `hash`).

**Policy** (`OntologyPolicy`) denies by default; a type without a rule cannot be read or written.
Each rule can set:
- `read` and `write` roles;
- `rowScope: { property, attribute, bypassRoles }` (ABAC): a row is in scope when
  `row[property] === actor.attributes[attribute]`;
- `columns` overrides.

Properties the registry marks `sensitive` are readable and writable only by `sensitiveRoles`.
`redact(actor, type, row)` removes the columns the actor may not read and lists them in
`_redacted`. `rowFilter(actor, type)` returns a `where` fragment that limits a search to the actor's rows.

The fabric roles are `tenant-user` and `agent`, both scoped to `attributes.tenantId`; `operator`,
fleet-wide; and `admin`, which also sees sensitive columns such as `Dataset.uri` and `Artifact.uri`.
Actions (`openFabricActions(store)`):

| Action | Roles | Effect |
| --- | --- | --- |
| `submit_job` | all | Creates the job and links `owns`, `reads` and `usesModel`. With `node`, it also links `runsOn`, adds the job's slots to the node's `usedSlots` and sets the job `running`; without one it stays `queued`. Preconditions: job id free, datasets owned by the tenant, node online, enough free slots. |
| `cancel_job` | all | Sets a queued or running job `cancelled` and records the reason. It also unlinks the node and gives back the slots. |
| `reassign_node` | operator, admin | Moves a queued or running job to another online node that has capacity, moving its slots. A queued job becomes `running`. |

`engine.describe({ actor })` returns MCP-style tool descriptors (`ontology.<action>`) with a JSON
input schema. Object parameters are tagged `x-ontology-object`, every descriptor carries
`supportsDryRun`, and the list is filtered to the actions the actor's roles can run.

## API and agent surface
`ontology/api.js` (`createOntologyApi({ store, graph, policy, engine })`) wraps the store, lineage graph
and ActionEngine in one governed surface. It has two layers over the same router:

- `request({ method, path, query, body, actor }) -> { status, body }` — transport-agnostic (used by tests);
- `handleHttp(req, res, url, { actor }) -> boolean` — a Node `http` handler in the same style as
  `server/*.js`. The mounting server authenticates the caller and passes `actor`; the actor is never
  read from the request body.

Routes (prefix `/api/ontology`):

| Method | Path | What it does |
| --- | --- | --- |
| GET | `/` | Catalog: Object Types (with versions/tags), Link Types, Metrics and the action tools the actor may use. |
| GET | `/objects/:type` | Filtered search. Query: `where` (JSON, same operators as `findObjects`), `orderBy`, `desc`, `limit`, `offset`. Returns `{ total, count, objects }`. |
| GET | `/objects/:type/:pk` | One object (redacted), or 404 when missing or outside the actor's row scope. |
| GET | `/objects/:type/:pk/links` | One-hop neighbours; `linkType`, `direction` (`out`/`in`/`both`). |
| GET | `/traverse` | Depth-limited walk; `objectType`, `pk`, `maxDepth`, `direction`, `linkTypes`, `targetTypes`, `limit`. |
| GET | `/paths` | Simple paths; `fromType`, `fromPk`, `toType`, `toPk`, `maxDepth`, `direction`, `linkTypes`, `maxPaths`. |
| GET | `/metrics` | Metric definitions with a `readable` flag per actor. |
| GET | `/metrics/:name` | Metric value, or group-by with `groupBy` (1-4 properties) and `bucketMs`; `where` narrows rows. |
| GET | `/lineage/impact`, `/lineage/upstream` | Downstream/upstream analysis; `node`, `maxDepth`, `kinds`. |
| GET | `/lineage/edges` | Recorded lineage edges; optional `from`, `to`. |
| GET | `/audit` | Append-only action audit log; `kind`, `actorId`, `sinceSeq`, `limit`, `verify=true`. Admin only. |
| GET | `/tools` | MCP-style tool descriptors visible to the actor (`kind: query` or `kind: action`). |
| POST | `/tools/:name` | Invoke a query tool or an Action Type; body is the tool input (action input may include `dryRun: true`). |
| POST | `/actions/:name` | Run an Action Type directly (same body rules as `/tools/ontology.<name>`). |

Query tools: `ontology.catalog`, `ontology.search_objects`, `ontology.get_object`, `ontology.traverse`,
`ontology.paths`, `ontology.metric`, `ontology.impact`, `ontology.upstream`. Action tools are
`ontology.<action>` from `engine.describe({ actor })`, so an agent sees only the actions its roles may run.

Policy is enforced on every read, not just on writes:

- a type without a read role is `403`; a row outside the ABAC row scope is `404` (it looks missing);
- the actor's `rowFilter` is merged into every `where` (search, metric, group-by) and wins on conflicts,
  so a caller cannot widen its scope by filtering on the scoped property;
- columns the actor may not read are redacted in every result (search, get, neighbours, traversal) and
  cannot be used in `where`, `orderBy` or `groupBy` (`403`), so hidden values cannot be probed;
- traversal and paths keep only routes whose every hop is readable and in row scope;
- lineage reads need at least one readable object type; the audit log needs the `admin` role.

Action results map to HTTP statuses by outcome: `applied`/`simulated` -> 200, `invalid` -> 400,
`denied` -> 403, `rejected` (precondition) and `failed` (store refused) -> 409. The response body is
the ActionEngine result (`outcome`, `edits`, `results`, `errors`, `audit`). Unknown tool/action -> 404,
wrong method -> 405, missing/invalid actor -> 401, malformed JSON or body over 64 KB -> 400/413.

`server/ontology.js` (`ontologyFromEnv(env, dataFile)`) builds the service from the environment:
off unless `FABRIC_ONTOLOGY=1`; stores live at `<dataFile base>.ontology.db` and
`<dataFile base>.ontology-lineage.db` (override with `FABRIC_ONTOLOGY_DB` /
`FABRIC_ONTOLOGY_LINEAGE_DB`). A fresh store is seeded with the FABRIC compute domain; a reopened
store keeps its own registry and data. When enabled, the relay mounts the API at `/api/ontology`
behind the operator token (the relay's root credential, mapped to the ontology `admin` role).

### Scoped agent tokens

The operator token maps to the `admin` role. To give an AI agent its own credential, set
`FABRIC_ONTOLOGY_AGENTS` to a JSON array of `{ "id", "token", "roles"?, "attributes"?, "expiresAt"? (ISO date or epoch ms; expired tokens are rejected) }` (token at
least 16 characters; roles from `tenant-user`, `agent`, `operator`, default `agent`; `admin` is
refused). Each token becomes the fixed actor `agent:<id>`, so RBAC, row scope (for example
`attributes.tenantId`) and column redaction apply to it, and the audit log records that actor.
Tokens are held as SHA-256 digests and compared in constant time.


## Extending
Add the object type, then its links, then its metrics, in that order (links and metrics refuse unknown types).
To change a schema, go through `updateObjectType`. Never edit stored JSON by hand.
After any registry change, run `lineage.syncFromRegistry(registry)`, then record new upstream and
downstream edges with `addEdge`.
To add an action, give it a definition with `apiName`, `objectType`, `roles`, `writes`, `parameters`,
`preconditions` and `apply`, and register it with `engine.register(def)`. Plan edits with `expectedRev`
from the rows you read so concurrent writers are caught. Do not write to the store directly from agent code.
