// The FABRIC ontology API mounted by the relay when FABRIC_ONTOLOGY=1.
//
// Two SQLite files live next to the relay database (or at FABRIC_ONTOLOGY_DB /
// FABRIC_ONTOLOGY_LINEAGE_DB): the ontology instance store (registry + objects + links + audit)
// and the lineage graph. A fresh store is seeded with the FABRIC compute domain
// (ontology/fabric-domain.js); a reopened store keeps its own registry.
//
// The relay exposes it under /api/ontology, protected by the relay's operator token, which is the
// relay's root credential and maps to the ontology `admin` role (see server/relay.js).

import path from 'node:path';
import { seedFabricOntology, openFabricActions, seedFabricLineage } from '../ontology/fabric-domain.js';
import { openOntologyStore } from '../ontology/store.js';
import { openLineageGraph } from '../ontology/lineage.js';
import { createOntologyApi } from '../ontology/api.js';

export function ontologyFromEnv(env = process.env, dataFile = null) {
  if (env.FABRIC_ONTOLOGY !== '1') return null;
  const base = dataFile ? String(dataFile).replace(/\.db$/i, '') : path.join(process.cwd(), 'data', 'fabric');
  const storeFile = env.FABRIC_ONTOLOGY_DB || `${base}.ontology.db`;
  const lineageFile = env.FABRIC_ONTOLOGY_LINEAGE_DB || `${base}.ontology-lineage.db`;

  const store = openOntologyStore(storeFile);
  if (!store.registry.objectTypes.size) {
    seedFabricOntology(store.registry);
    store.saveRegistry();
  }
  const { engine, policy } = openFabricActions(store);
  const graph = openLineageGraph(lineageFile);
  seedFabricLineage(graph, store.registry);
  const api = createOntologyApi({ store, graph, policy, engine });
  return {
    api, store, graph, storeFile, lineageFile,
    close() {
      try { store.close(); } finally { graph.close(); }
    },
  };
}
