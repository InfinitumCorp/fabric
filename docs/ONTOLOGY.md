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

## Extending
Add the object type, then its links, then its metrics, in that order (links and metrics refuse unknown types).
To change a schema, go through `updateObjectType`. Never edit stored JSON by hand.
