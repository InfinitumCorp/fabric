// inf512-v1 encryption for data the relay stores as plaintext today.
//
// "inf512-v1" means 512-bit key material (there is no AES-512): a 64-byte master key,
// AES-256-GCM under HKDF-SHA-512 subkeys, frozen `INF5` envelope format. The reference
// implementation is vendored unmodified in third_party/inf512-v1/; its vectors are the contract.
//
// What is sealed here:
//   phone_log.event / phone_audio.box   the relay's copy of call/text history and voicemail audio
//                                       (already end-to-end encrypted to devices by
//                                       shared/sealbox.js; this hides even the box structure from
//                                       a stolen database), bound to handle|seq|kind;
//   cloud_backups.blob                  the relay-wrapped client backup (no recovery key here),
//                                       bound to the handle;
//   scalvs.json / bots/*.json           keys, sessions and ratchet state of relay-resident
//                                       FabriC++ devices; whoever holds these files can read what
//                                       people sent them.
//
// Master key: INF512_MASTER_KEY, 64 random bytes as hex (128 chars) or base64, one per relay
// deployment. Without it everything behaves exactly as before вЂ” plaintext at rest вЂ” and one
// warning is logged on first use. Encryption must never be a silent behaviour change.

import fs from 'node:fs';
import path from 'node:path';
import { sealGcm, openGcm } from '../third_party/inf512-v1/js/node.js';

const PRODUCT = 'fabric';
const MAGIC = [0x49, 0x4e, 0x46, 0x35]; // "INF5"
let cached; // undefined = not read yet, null = configured off
let warned = false;

/** 64-byte master key from env/config; null when not configured. Throws on a malformed value. */
export function masterFromEnv(env = process.env) {
  const raw = String(env.INF512_MASTER_KEY || '').trim();
  if (!raw) return null;
  let buf;
  if (/^[0-9a-fA-F]{128}$/.test(raw)) buf = Buffer.from(raw, 'hex');
  else buf = Buffer.from(raw, 'base64');
  if (buf.length !== 64) throw new Error('INF512_MASTER_KEY must be 64 bytes as hex or base64');
  return new Uint8Array(buf);
}

/** Cached master for this process; null when none is configured (plaintext at rest). */
export function atRestMaster(env = process.env) {
  if (cached === undefined) {
    try {
      cached = masterFromEnv(env);
    } catch (e) {
      throw new Error(`${e.message}; unset INF512_MASTER_KEY to store plaintext instead`);
    }
    if (!cached && !warned) {
      console.log('[atrest] INF512_MASTER_KEY not set: relay-held data stays unencrypted at rest');
      warned = true;
    }
  }
  return cached;
}

/** Test hook: forget the cached master so another config can be exercised. */
export function resetAtRestMaster() { cached = undefined; warned = false; }

const infoOf = (purpose, id) => {
  // format from third_party/inf512-v1/src/format.ts: "inf512-v1|<product>|<purpose>|<id>"
  const i = String(id);
  if (!i || i.includes('|')) throw new Error('inf512 record id must be non-empty without "|"');
  return `inf512-v1|${PRODUCT}|${purpose}|${i}`;
};

/**
 * Seal UTF-8 `text` with `purpose` and record `id` (both bound into the HKDF info string).
 * Returns base64 (safe in TEXT columns and JSON files), or null when no master is configured вЂ”
 * callers keep their existing plaintext then.
 */
export function sealText(purpose, id, text) {
  const master = atRestMaster();
  if (!master) return null;
  return Buffer.from(sealGcm(master, infoOf(purpose, id), Buffer.from(text, 'utf8'))).toString('base64');
}

/**
 * Open a value written by sealText. Returns null when there is no master, the value is not an
 * envelope (legacy plaintext вЂ” callers migrate by re-sealing on their next write), or the bytes
 * are unparseable garbage. A real envelope that fails authentication (wrong key, tampered byte)
 * throws, so corruption is never mistaken for legacy data.
 */
export function openText(purpose, id, stored) {
  const master = atRestMaster();
  if (!master || typeof stored !== 'string') return null;
  let env;
  try {
    env = Buffer.from(stored, 'base64');
  } catch {
    return null;
  }
  if ([...MAGIC].some((m, i) => env[i] !== m)) return null; // not ours: legacy plaintext
  try {
    return Buffer.from(openGcm(master, infoOf(purpose, id), new Uint8Array(env))).toString('utf8');
  } catch (e) {
    e.atRest = `${purpose}/${id}`;
    throw e;
  }
}

/**
 * Read-modify-write one JSON state file through a vault: opens whatever is on disk (INF5
 * envelope written earlier, or legacy plaintext JSON from before this change), saves sealed.
 * With no master configured both directions pass plain JSON through unchanged.
 */
export function fileVault(file, { purpose }) {
  const ensureDir = () => fs.mkdirSync(path.dirname(file), { recursive: true });
  const write = (text) => {
    ensureDir();
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  return {
    /** Parsed contents, or null when the file does not exist yet. */
    load() {
      if (!fs.existsSync(file)) return null;
      const raw = fs.readFileSync(file, 'utf8');
      return JSON.parse(openText(purpose, pathId(file), raw) ?? raw);
    },
    /** Serialise and seal. Overwrites only via tmp+rename, so a crash never halves a file. */
    save(obj) { write(encode(purpose, pathId(file), JSON.stringify(obj))); },
    /**
     * Re-seal the file in place under the current master:
     * - no argument: migrates a legacy plaintext file (or one sealed under the current master)
     *   into an INF5 envelope — the first-enable step of a rollout;
     * - `previous` (a 64-byte Uint8Array): the master that sealed the file before a key rotation.
     *
     * Returns true when the file now sits on disk sealed under the current master, false when
     * there was nothing to do (missing file, encryption off) or nothing could be opened.
     */
    reseal(previous = null) {
      const master = atRestMaster();
      if (!fs.existsSync(file) || !master) return false;
      const raw = fs.readFileSync(file, 'utf8');
      const id = pathId(file);
      let json = null;
      try {
        json = openText(purpose, id, raw); // current master; null for legacy plaintext
      } catch {
        json = null; // wrong or rotated-away master; fall through to `previous`
      }
      if (json == null && isPlainJson(raw)) json = raw;
      if (json == null && previous) {
        try {
          json = Buffer.from(openGcm(previous, infoOf(purpose, id), new Uint8Array(Buffer.from(raw, 'base64')))).toString('utf8');
        } catch {
          return false; // neither key opens it: leave the file alone rather than destroy it
        }
      }
      if (json == null) return false;
      write(encode(purpose, id, json));
      return true;
    },
  };
}

const isPlainJson = (raw) => {
  try { void JSON.parse(raw); return true; } catch { return false; }
};

/** Stable, non-secret short id so envelopes can move with their file (one info string per file). */
const pathId = (file) => 'file-' + Buffer.from(String(file)).toString('base64url').replace(/[-_]/g, '').slice(-24).toLowerCase();

function encode(purpose, id, json) {
  return sealText(purpose, id, json) ?? json;
}

