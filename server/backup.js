// Supabase as the relay's system of record. The relay keeps working from its local SQLite file;
// this module copies a consistent snapshot of it to Supabase (through the fabric-store edge
// function) whenever it has changed, and restores it on a fresh host before the relay opens it.
//
// Snapshots are sealed before they leave this machine, so Supabase holds only ciphertext:
//   FBK2 (fabric-enc-v2): a 64-byte FABRIC_BACKUP_KEY (512-bit key material) seals the snapshot
//     with the AES-256-GCM + ChaCha20-Poly1305 cascade and HKDF-SHA-512 sub-keys (shared/enc512.js).
//     There is no AES-512; the format is "512-bit key material (cascade, HKDF-SHA-512)".
//   FBK1 (legacy): a 32-byte key seals the snapshot with AES-256-GCM. Still readable so existing
//     snapshots restore, and still written only while the operator has not supplied a 64-byte key.
//     Set a 64-byte FABRIC_BACKUP_KEY and keep the old key as FABRIC_BACKUP_LEGACY_KEY to migrate:
//     the next upload is FBK2 and it replaces the legacy snapshot.
//
//   FABRIC_SUPABASE_STORE   https://<project>.supabase.co/functions/v1/fabric-store
//   FABRIC_SUPABASE_KEY     gateway key; its SHA-256 is listed in fabric.gateway_keys
//   FABRIC_BACKUP_KEY       64 bytes base64url (preferred). 32 bytes is accepted as legacy only.
//   FABRIC_BACKUP_LEGACY_KEY 32 bytes base64url, optional, only to read FBK1 snapshots during migration
//   FABRIC_BACKUP_NAME      snapshot name (default "relay")
//   FABRIC_BACKUP_MINUTES   how often to check for changes (default 2)

import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { seal as sealV2, open as openV2, labelFor, FORMAT_ID, isMasterKey } from '../shared/enc512.js';

const MAGIC_V1 = Buffer.from('FBK1');
const MAGIC_V2 = Buffer.from('FBK2');
const NAME = /^[a-z0-9-]{1,40}$/;

export function backupFromEnv(env = process.env) {
  if (!env.FABRIC_SUPABASE_STORE) return null;
  const url = new URL(env.FABRIC_SUPABASE_STORE);
  if (url.protocol !== 'https:') throw new Error('FABRIC_SUPABASE_STORE must be https');
  if (!env.FABRIC_SUPABASE_KEY || env.FABRIC_SUPABASE_KEY.length < 32) throw new Error('FABRIC_SUPABASE_KEY missing or too short');
  const key = Buffer.from(env.FABRIC_BACKUP_KEY || '', 'base64url');
  if (key.length !== 64 && key.length !== 32) throw new Error('FABRIC_BACKUP_KEY must be 64 bytes (fabric-enc-v2), base64url; a 32-byte key is legacy');
  const legacyKey = env.FABRIC_BACKUP_LEGACY_KEY ? Buffer.from(env.FABRIC_BACKUP_LEGACY_KEY, 'base64url') : null;
  if (legacyKey && legacyKey.length !== 32) throw new Error('FABRIC_BACKUP_LEGACY_KEY must be 32 bytes, base64url');
  const name = env.FABRIC_BACKUP_NAME || 'relay';
  if (!NAME.test(name)) throw new Error('FABRIC_BACKUP_NAME must match [a-z0-9-]{1,40}');
  const minutes = Number(env.FABRIC_BACKUP_MINUTES || 2);
  return { url: url.toString(), gatewayKey: env.FABRIC_SUPABASE_KEY, key, legacyKey, name, intervalMs: Math.max(0.1, minutes) * 60_000 };
}

const v2Label = (name) => labelFor({ scope: 'unit', id: name, object: 'snapshot', purpose: 'backup' });

/** Seals a snapshot. A 64-byte key writes FBK2 (fabric-enc-v2); a 32-byte key writes legacy FBK1. */
export function seal(key, plain, name) {
  if (isMasterKey(key)) {
    const env = sealV2(key, v2Label(name), plain, Buffer.from(name));
    return Buffer.concat([MAGIC_V2, Buffer.from(env)]);
  }
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(name));
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([MAGIC_V1, iv, c.getAuthTag(), body]);
}

/** Opens a snapshot. FBK2 needs the 64-byte key; FBK1 uses the 32-byte key or `legacyKey`. */
export function open(key, sealed, name, legacyKey = null) {
  if (sealed.length < 32) throw new Error('not a FABRIC snapshot');
  if (sealed.subarray(0, 4).equals(MAGIC_V2)) {
    if (!isMasterKey(key)) throw new Error('FBK2 snapshot needs the 64-byte FABRIC_BACKUP_KEY');
    return Buffer.from(openV2(key, v2Label(name), sealed.subarray(4), Buffer.from(name)));
  }
  if (!sealed.subarray(0, 4).equals(MAGIC_V1)) throw new Error('not a FABRIC snapshot');
  const k = key.length === 32 ? key : legacyKey;
  if (!k || k.length !== 32) throw new Error('FBK1 legacy snapshot needs the 32-byte key (FABRIC_BACKUP_LEGACY_KEY)');
  const d = createDecipheriv('aes-256-gcm', k, sealed.subarray(4, 16));
  d.setAAD(Buffer.from(name));
  d.setAuthTag(sealed.subarray(16, 32));
  return Buffer.concat([d.update(sealed.subarray(32)), d.final()]);
}

export function createBackup({ url, gatewayKey, key, legacyKey = null, name, intervalMs = 120_000, fetchImpl = globalThis.fetch, log = console.log }) {
  const endpoint = `${url}${url.includes('?') ? '&' : '?'}name=${encodeURIComponent(name)}`;
  const headers = { 'x-fabric-key': gatewayKey };
  let timer = null;
  let lastChanges = -1;
  let running = null;
  let legacyWarned = false;

  /** Writes the stored snapshot to `file` if `file` does not exist yet. Returns true if restored. */
  async function restoreIfMissing(file) {
    if (fs.existsSync(file)) return false;
    const res = await fetchImpl(endpoint, { headers });
    if (res.status === 404) { log('[backup] no snapshot in Supabase yet; starting empty'); return false; }
    if (!res.ok) throw new Error(`[backup] restore failed: ${res.status}`);
    const plain = open(key, Buffer.from(await res.arrayBuffer()), name, legacyKey);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.restore-${process.pid}`;
    fs.writeFileSync(tmp, plain);
    fs.renameSync(tmp, file);
    log(`[backup] restored ${plain.length} bytes from Supabase`);
    return true;
  }

  /** Uploads a snapshot of `store` if anything changed since the last upload (or `force`). */
  async function push(store, { force = false } = {}) {
    if (running) return running;
    running = (async () => {
      const changes = Number(store.db.prepare('SELECT total_changes() AS n').get().n);
      if (!force && changes === lastChanges) return false;
      if (!isMasterKey(key) && !legacyWarned) {
        legacyWarned = true;
        log(`[backup] FABRIC_BACKUP_KEY is 32 bytes: writing legacy FBK1. Set a 64-byte key (${FORMAT_ID}) to migrate.`);
      }
      const dir = fs.mkdtempSync(path.join(path.dirname(store.file || '.') || '.', '.snap-'));
      const tmp = path.join(dir, 'snap.db');
      try {
        store.db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
        const body = seal(key, fs.readFileSync(tmp), name);
        const res = await fetchImpl(endpoint, { method: 'PUT', headers: { ...headers, 'content-type': 'application/octet-stream' }, body });
        if (!res.ok) throw new Error(`upload ${res.status}`);
        lastChanges = changes;
        return true;
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    })().catch((err) => { log(`[backup] ${err.message}`); return false; }).finally(() => { running = null; });
    return running;
  }

  return {
    restoreIfMissing,
    push,
    start(store) {
      timer = setInterval(() => push(store), intervalMs);
      timer.unref?.();
      return push(store, { force: true });
    },
    stop() { clearInterval(timer); timer = null; },
  };
}
