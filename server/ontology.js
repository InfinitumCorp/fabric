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
import { createHash, timingSafeEqual } from 'node:crypto';
import { seedFabricOntology, openFabricActions, seedFabricLineage } from '../ontology/fabric-domain.js';
import { openOntologyStore } from '../ontology/store.js';
import { openLineageGraph } from '../ontology/lineage.js';
import { createOntologyApi } from '../ontology/api.js';

const AGENT_ROLES = new Set(['tenant-user', 'agent', 'operator']);
const digest = (t) => createHash('sha256').update(String(t)).digest();

/**
 * Scoped credentials for AI agents: FABRIC_ONTOLOGY_AGENTS is a JSON array of
 * { id, token, roles?, attributes? }. Each token maps to a fixed actor, so row/column policy applies
 * to it (e.g. attributes.tenantId). The admin role can never be granted this way.
 */
export function parseAgentTokens(raw) {
  if (!raw) return [];
  let list;
  try { list = JSON.parse(raw); } catch { throw new Error('FABRIC_ONTOLOGY_AGENTS must be JSON'); }
  if (!Array.isArray(list)) throw new Error('FABRIC_ONTOLOGY_AGENTS must be an array');
  const ids = new Set();
  return list.map((a) => {
    if (!a || typeof a !== 'object' || typeof a.id !== 'string' || !a.id) throw new Error('agent needs an id');
    if (ids.has(a.id)) throw new Error(`duplicate agent id ${a.id}`);
    ids.add(a.id);
    if (typeof a.token !== 'string' || a.token.length < 16) throw new Error(`agent ${a.id}: token must be at least 16 characters`);
    const roles = a.roles ?? ['agent'];
    if (!Array.isArray(roles) || !roles.length || roles.some((r) => !AGENT_ROLES.has(r))) {
      throw new Error(`agent ${a.id}: roles must be from ${[...AGENT_ROLES].join(', ')}`);
    }
    const attributes = a.attributes ?? {};
    if (typeof attributes !== 'object' || Array.isArray(attributes) || attributes === null) throw new Error(`agent ${a.id}: attributes must be an object`);
    let expiresAt = null;
    if (a.expiresAt !== undefined && a.expiresAt !== null) {
      expiresAt = typeof a.expiresAt === 'number' ? a.expiresAt : Date.parse(a.expiresAt);
      if (!Number.isFinite(expiresAt)) throw new Error(`agent ${a.id}: expiresAt must be a date or epoch ms`);
    }
    return { id: a.id, hash: digest(a.token), expiresAt, actor: { id: `agent:${a.id}`, roles: [...new Set(roles)], attributes: { ...attributes } } };
  });
}

/** Actor for an Authorization header, or null. Compares token hashes in constant time. */
export function agentActorFor(agents, authorization, now = Date.now()) {
  const m = /^Bearer (.+)$/.exec(authorization || '');
  if (!m || !agents?.length) return null;
  const h = digest(m[1]);
  let found = null;
  for (const a of agents) if (timingSafeEqual(h, a.hash)) found = a;
  if (found && found.expiresAt !== null && found.expiresAt !== undefined && now >= found.expiresAt) return null;
  return found ? structuredClone(found.actor) : null;
}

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
  const agents = parseAgentTokens(env.FABRIC_ONTOLOGY_AGENTS);
  return {
    api, agents, store, graph, storeFile, lineageFile,
    close() {
      try { store.close(); } finally { graph.close(); }
    },
  };
}
