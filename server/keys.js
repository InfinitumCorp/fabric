// Where the server gets its inf512-v1 master key. It never lives in git: FABRIC_MASTER_KEY is
// 64 random bytes, base64url (generate with `node tools/inf512-key.mjs`), from the host's secret store.
// FABRIC_BACKUP_KEY (32 bytes) keeps working as the master for snapshots; it is expanded with HKDF-SHA-512.
import { masterFromB64, infoFor } from '../shared/inf512.js';

export async function masterFromEnv(env = process.env) {
  const text = env.FABRIC_MASTER_KEY || '';
  return text ? masterFromB64(text) : null;
}
export const infoFile = (name) => infoFor('fabric', 'state-file', name);
export const infoBackup = (name) => infoFor('fabric', 'backup', name);
