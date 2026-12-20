# Unity Ontology

A Databricks-style ontology layer for Fabric, providing a governed registry of objects, links, metrics, and actions to ensure AI agents operate on canonical data.

## Model
- **Objects**: Entities with typed properties, schemas, and primary keys.
- **Links**: Relationships between objects with cardinality constraints.
- **Metrics**: Canonical KPIs calculated from data.
- **Actions**: Bound operations for lifecycle management.

## Registry
`ontology/registry.ts` manages the lifecycle and validation of the ontology definitions.
