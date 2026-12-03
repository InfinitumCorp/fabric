// Supabase as the relay's system of record. The relay keeps working from its local SQLite file;
// this module copies a consistent snapshot of it to Supabase (through the fabric-store edge
// function) whenever it has changed, and restores it on a fresh host before the relay opens it.
//
// Snapshots are sealed before they leave this machine, so Supabase holds only ciphertext.
// Without the key a snapshot cannot be read or restored.
//
//   FABRIC_SUPABASE_STORE   https://<project>.supabase.co/functions/v1/fabric-store
//   FABRIC_SUPABASE_KEY     gateway key; its SHA-256 is listed in fabric.gateway_keys
//   FABRIC_BACKUP_KEY       64 bytes (512 bits), base64url. Snapshots are written as FBK2:
//                           AES-256-GCM + ChaCha20-Poly1305 cascade, HKDF-SHA-512 (shared/cascade.js).
//                           A 32-byte key still works and writes the older FBK1 format (AES-256-GCM).
//   FABRIC_BACKUP_LEGACY_KEY  32 bytes, base64url, only to read FBK1 snapshots after moving to a 64-byte key
//   FABRIC_BACKUP_NAME      snapshot name (default "relay")
//   FABRIC_BACKUP_MINUTES   how often to check for changes (default 2)

import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { sealCascade, openCascade } from '../shared/cascade.js';

const MAGIC = Buffer.from('FBK1');   // legacy: AES-256-GCM under a 32-byte key
const MAGIC2 = Buffer.from('FBK2');  // cascade: 64-byte key, fabric-enc-v2 envelope
const CASCADE_PURPOSE = 'backup';
const NAME = /^[a-z0-9-]{1,40}$/;

export function backupFromEnv(env = process.env) {
  if (!env.FABRIC_SUPABASE_STORE) return null;
  const url = new URL(env.FABRIC_SUPABASE_STORE);
  if (url.protocol !== 'https:') throw new Error('FABRIC_SUPABASE_STORE must be https');
  if (!env.FABRIC_SUPABASE_KEY || env.FABRIC_SUPABASE_KEY.length < 32) throw new Error('FABRIC_SUPABASE_KEY missing or too short');
  const key = Buffer.from(env.FABRIC_BACKUP_KEY || '', 'base64url');
  if (key.length !== 64 && key.length !== 32) throw new Error('FABRIC_BACKUP_KEY must be 64 bytes (512 bits, base64url); 32 bytes is accepted only as a legacy key');
  const legacyKey = env.FABRIC_BACKUP_LEGACY_KEY ? Buffer.from(env.FABRIC_BACKUP_LEGACY_KEY, 'base64url') : null;
  if (legacyKey && legacyKey.length !== 32) throw new Error('FABRIC_BACKUP_LEGACY_KEY must be 32 bytes, base64url');
  const name = env.FABRIC_BACKUP_NAME || 'relay';
  if (!NAME.test(name)) throw new Error('FABRIC_BACKUP_NAME must match [a-z0-9-]{1,40}');
  const minutes = Number(env.FABRIC_BACKUP_MINUTES || 2);
  return { url: url.toString(), gatewayKey: env.FABRIC_SUPABASE_KEY, key, legacyKey, name, intervalMs: Math.max(0.1, minutes) * 60_000 };
}

/** Seals a snapshot. A 64-byte key writes FBK2 (cascade); a 32-byte key writes the legacy FBK1. */
export function seal(key, plain, name) {
  if (key.length === 64) {
    return Buffer.concat([MAGIC2, Buffer.from(sealCascade(key, CASCADE_PURPOSE, name, plain), 'utf8')]);
  }
  if (key.length !== 32) throw new Error('snapshot key must be 64 bytes (or 32 for legacy)');
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(name));
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), body]);
}

/** Opens a snapshot. FBK2 needs the 64-byte key; FBK1 needs a 32-byte key (the legacy key). */
export function open(key, sealed, name, legacyKey = null) {
  if (sealed.length < 32) throw new Error('not a FABRIC snapshot');
  if (sealed.subarray(0, 4).equals(MAGIC2)) {
    if (key.length !== 64) throw new Error('FBK2 snapshot needs the 64-byte backup key');
    return Buffer.from(openCascade(key, CASCADE_PURPOSE, name, sealed.subarray(4).toString('utf8')));
  }
  if (!sealed.subarray(0, 4).equals(MAGIC)) throw new Error('not a FABRIC snapshot');
  const legacy = key.length === 32 ? key : legacyKey;
  if (!legacy || legacy.length !== 32) throw new Error('FBK1 snapshot needs the legacy 32-byte backup key (FABRIC_BACKUP_LEGACY_KEY)');
  const d = createDecipheriv('aes-256-gcm', legacy, sealed.subarray(4, 16));
  d.setAAD(Buffer.from(name));
  d.setAuthTag(sealed.subarray(16, 32));
  return Buffer.concat([d.update(sealed.subarray(32)), d.final()]);
}

export function createBackup({ url, gatewayKey, key, legacyKey = null, name, intervalMs = 120_000, fetchImpl = globalThis.fetch, log = console.log }) {
  if (key.length === 32) log('[backup] FABRIC_BACKUP_KEY is 32 bytes (legacy FBK1); set a 64-byte key to write the cascade format');
  const endpoint = `${url}${url.includes('?') ? '&' : '?'}name=${encodeURIComponent(name)}`;
  const headers = { 'x-fabric-key': gatewayKey };
  let timer = null;
  let lastChanges = -1;
  let running = null;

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
