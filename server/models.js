// Model files for on-device AI (shared/models.js), passed through from the model source and
// cached on disk, so pages load nothing from another origin and the source sees one download per
// file per relay instead of one per device. Only the listed models and their needed files.
//
//   FABRIC_MODELS=0               turn it off (browsers with a built-in model still have AI)
//   FABRIC_MODEL_SOURCE=<url>     where to fetch from (default https://huggingface.co; or a mirror
//                                 with the same /<org>/<repo>/resolve/main/<file> layout)
//   FABRIC_MODEL_DIR=<dir>        cache (default data/models); files put here by hand are served too
//   FABRIC_MODEL_PINS=0           serve whatever the source sends (default: only the exact bytes
//                                 pinned in server/model-pins.json; regenerate with tools/pin-models.mjs)
//
// Pinning: every file has a SHA-256 and size in model-pins.json, and is fetched from the commit
// it was pinned at (so a newer upload at the source does not break downloads). A download is hashed as it
// passes through; one that does not match is cut off before its last byte reaches the device and
// is never cached. Cached files are checked again once per relay process before they are served.
//
// What the relay learns: which models a device downloads (so which languages someone translates
// between), not what is translated. Models run on the device; text never comes back here.

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { allowedModelFile } from '../shared/models.js';

const PATH_RE = /^\/models\/([A-Za-z0-9_.-]{1,64}\/[A-Za-z0-9_.-]{1,96})\/resolve\/main\/([A-Za-z0-9_./-]{1,128})$/;
const MAX_FILE = 1.5e9;
const MAX_PER_IP = 6; // downloads at once
const MAX_FILLS = Number(process.env.FABRIC_MODEL_MAX_FILLS) || 12; // uncached downloads at once, all addresses
const STALL_MS = 60_000; // a download with no bytes either way this long is dropped

const PINS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'model-pins.json');

/** model-pins.json (or the same shape) → Map of "<model>/<file>" → { sha256, size, revision } */
export function pinMap(json) {
  const map = new Map();
  for (const [id, m] of Object.entries(json?.models || {})) {
    for (const [file, pin] of Object.entries(m.files || {})) {
      if (!/^[0-9a-f]{64}$/.test(pin.sha256) || !Number.isSafeInteger(pin.size)) throw new Error(`bad pin for ${id}/${file}`);
      const revision = /^[0-9a-f]{40}$/.test(m.revision || '') ? m.revision : 'main';
      map.set(`${id}/${file}`, { sha256: pin.sha256, size: pin.size, revision });
    }
  }
  return map;
}

export function modelsFromEnv(env = process.env, root = '.') {
  if (env.FABRIC_MODELS === '0') return null;
  const source = (env.FABRIC_MODEL_SOURCE || 'https://huggingface.co').replace(/\/$/, '');
  if (!/^https?:\/\/[^\s/]+(\/[^\s]*)?$/.test(source)) throw new Error('FABRIC_MODEL_SOURCE must be an http(s) URL');
  const pins = env.FABRIC_MODEL_PINS === '0' ? null : pinMap(JSON.parse(fs.readFileSync(PINS_FILE, 'utf8')));
  return { source, dir: env.FABRIC_MODEL_DIR || path.join(root, 'data', 'models'), pins };
}

/** SHA-256 of a file on disk, streamed. */
function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    fs.createReadStream(file).on('data', (c) => h.update(c)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

const typeOf = (file) => (file.endsWith('.json') ? 'application/json' : file.endsWith('.jinja') ? 'text/plain; charset=utf-8' : 'application/octet-stream');

/**
 * GET/HEAD with node's own http client, following redirects. (Not fetch: with two downloads at
 * once, a fetch body that has waited for a slow device can stop delivering for good.) Answers in
 * the shape of a fetch Response, with a node stream as the body.
 */
export function nodeFetch(url, { method = 'GET', headers = {} } = {}, hops = 0) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, { method, headers }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (hops >= 5) return reject(new Error('too many redirects'));
        return resolve(nodeFetch(new URL(res.headers.location, u).href, { method, headers }, hops + 1));
      }
      resolve({
        status: res.statusCode,
        ok: res.statusCode >= 200 && res.statusCode < 300,
        headers: { get: (k) => { const v = res.headers[k.toLowerCase()]; return v == null ? null : String(v); } },
        body: res,
        async arrayBuffer() { const parts = []; for await (const c of res) parts.push(c); return Buffer.concat(parts); },
      });
    });
    req.setTimeout(30_000, () => req.destroy(new Error('model source timed out')));
    req.on('error', reject);
    req.end();
  });
}

/** At most `limit` bytes of a body (web or node stream); the rest is never read. */
export async function readUpTo(body, limit) {
  if (!body) return Buffer.alloc(0);
  const stream = body.getReader ? Readable.fromWeb(body) : body;
  const parts = [];
  let n = 0;
  try {
    for await (const c of stream) {
      parts.push(c);
      n += c.length;
      if (n >= limit) break;
    }
  } finally {
    if (n >= limit) stream.destroy();
  }
  return Buffer.concat(parts).subarray(0, limit);
}

const cancelBody = (body) => { try { if (body?.cancel) body.cancel().catch(() => {}); else body?.destroy?.(); } catch { /* gone */ } };

export function createModelProxy({ source, dir, pins = null, fetchImpl = nodeFetch, log = () => {} }) {
  const busy = new Map(); // ip → downloads running
  let filling = 0; // uncached downloads running, all addresses together (each can be 1.5 GB of disk)
  const verified = new Map(); // cached file → "size:mtime" it was checked at
  const stamp = (st) => `${st.size}:${st.mtimeMs}`;

  /** Is the cached file the pinned one? Checked once per file per process; a bad one is removed. */
  async function cacheOk(local, pin, label) {
    if (!pin) return true;
    const st = fs.statSync(local);
    if (verified.get(local) === stamp(st)) return true;
    if (st.size === pin.size && (await hashFile(local)) === pin.sha256) { verified.set(local, stamp(st)); return true; }
    log(`[models] ${label}: cached file does not match its pin; removed`);
    verified.delete(local);
    fs.rmSync(local, { force: true });
    return false;
  }

  /** The source, retried on a dropped connection (before any byte has gone to the browser). */
  async function fetchUpstream(url, method, range = null) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fetchImpl(url, {
          method, redirect: 'follow',
          // the bytes as stored: fetch would unzip a compressed body, and its length would no longer match
          headers: { 'accept-encoding': 'identity', ...(range ? { range } : {}) },
        });
      } catch (e) {
        if (attempt >= 3) throw e;
        await new Promise((r) => setTimeout(r, 300 * attempt));
      }
    }
  }

  /** Handles /models/…; returns false for any other path. */
  async function handle(req, res, url, ip) {
    if (!url.pathname.startsWith('/models/')) return false;
    const m = PATH_RE.exec(url.pathname);
    if (!m || m[2].includes('..') || !allowedModelFile(m[1], m[2])) { res.writeHead(404); res.end('not found'); return true; }
    const [, id, file] = m;
    const pin = pins ? pins.get(`${id}/${file}`) : null;
    if (pins && !pin) { res.writeHead(404); res.end('not found'); return true; } // not at the source when pinned
    const local = path.join(dir, id, file);
    const headers = (size) => ({ 'content-type': typeOf(file), 'cache-control': 'public, max-age=604800, immutable', 'accept-ranges': 'bytes', ...(size != null ? { 'content-length': size } : {}) });
    // Transformers.js asks for "bytes=0-0" first to learn a file's size
    const range = /^bytes=(\d{1,12})-(\d{0,12})$/.exec(String(req.headers.range || ''));

    if (fs.existsSync(local) && await cacheOk(local, pin, `${id}/${file}`)) {
      const { size } = fs.statSync(local);
      if (range) {
        const start = Number(range[1]);
        const end = Math.min(size - 1, range[2] ? Number(range[2]) : size - 1);
        if (start >= size || end < start) { res.writeHead(416, { 'content-range': `bytes */${size}` }); res.end(); return true; }
        res.writeHead(206, { ...headers(end - start + 1), 'content-range': `bytes ${start}-${end}/${size}` });
        if (req.method === 'HEAD') { res.end(); return true; }
        fs.createReadStream(local, { start, end }).on('error', () => res.destroy()).pipe(res);
        return true;
      }
      res.writeHead(200, headers(size));
      if (req.method === 'HEAD') { res.end(); return true; }
      fs.createReadStream(local).on('error', () => res.destroy()).pipe(res);
      return true;
    }
    if (range) {
      // part of a file not cached yet: pass the range through, small, not cached
      const want = Number(range[2] || 0) - Number(range[1]);
      if (!range[2] || want < 0 || want > 1 << 20) { res.writeHead(416); res.end(); return true; }
      try {
        const up = await fetchUpstream(`${source}/${id}/resolve/${pin?.revision || 'main'}/${file}`, 'GET', req.headers.range);
        if (up.status !== 206) {
          cancelBody(up.body); // a source that ignores ranges: don't read the whole file for one byte
          res.writeHead(up.status === 404 ? 404 : up.ok ? 416 : 502); res.end(); return true;
        }
        const buf = await readUpTo(up.body, want + 1); // a source sending more than asked is cut off, not buffered
        const cr = up.headers.get('content-range');
        res.writeHead(206, { ...headers(buf.length), ...(cr ? { 'content-range': cr } : {}) });
        res.end(req.method === 'HEAD' ? undefined : buf);
      } catch (e) {
        if (!res.headersSent) { res.writeHead(502); res.end('model source unavailable'); }
      }
      return true;
    }
    if ((busy.get(ip) || 0) >= MAX_PER_IP) { res.writeHead(429, { 'retry-after': '5' }); res.end('too many downloads at once'); return true; }
    if (filling >= MAX_FILLS) { res.writeHead(503, { 'retry-after': '30' }); res.end('busy, try again shortly'); return true; }
    busy.set(ip, (busy.get(ip) || 0) + 1);
    filling += 1;
    const tmp = `${local}.${randomBytes(6).toString('hex')}.part`;
    try {
      const up = await fetchUpstream(`${source}/${id}/resolve/${pin?.revision || 'main'}/${file}`, req.method === 'HEAD' ? 'HEAD' : 'GET');
      if (!up.ok) { res.writeHead(up.status === 404 ? 404 : 502); res.end(up.status === 404 ? 'not found' : 'model source unavailable'); return true; }
      const encoded = (up.headers.get('content-encoding') || 'identity') !== 'identity';
      const size = encoded ? null : Number(up.headers.get('content-length')) || null;
      if (size && size > MAX_FILE) { res.writeHead(502); res.end('model file too large'); return true; }
      // an encoded body is refused with or without a pin: it would reach the device without its
      // content-encoding (so as garbage) and be cached as if it were the file
      if (encoded || (pin && size && size !== pin.size)) {
        cancelBody(up.body);
        log(`[models] ${id}/${file}: the source sent ${encoded ? 'an encoded body' : `${size} bytes`}, pinned ${pin.size}`);
        res.writeHead(502); res.end('model file does not match its pin'); return true;
      }
      // with a pin the length is known, so a device sees a cut-off download as failed, not complete
      res.writeHead(200, headers(pin ? pin.size : size));
      if (req.method === 'HEAD' || !up.body) { res.end(); return true; }
      // to the browser and into the cache at once; the cache file appears only when complete
      fs.mkdirSync(path.dirname(local), { recursive: true });
      const out = fs.createWriteStream(tmp);
      // a full disk or a removed directory: fail this download, never the whole relay
      let outError = null;
      out.on('error', (e) => { outError = e; });
      const hash = createHash('sha256');
      let got = 0;
      let gone = false;
      res.on('close', () => { if (!res.writableFinished) gone = true; });
      const body = up.body.getReader ? Readable.fromWeb(up.body) : up.body;
      // wait until a stream can take more (a slow device slows the fetch), or give up
      const drained = (w) => new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('stalled')), STALL_MS);
        const done = () => { clearTimeout(t); w.off('close', closed); resolve(); };
        const closed = () => { clearTimeout(t); w.off('drain', done); reject(new Error('client went away')); };
        w.once('drain', done);
        w.once('close', closed);
      });
      let stall = null;
      const arm = () => { clearTimeout(stall); stall = setTimeout(() => body.destroy(new Error('stalled')), STALL_MS); };
      try {
        arm();
        for await (const chunk of body) {
          arm();
          if (gone) throw new Error('client went away');
          got += chunk.length;
          if (got > MAX_FILE || (pin && got > pin.size)) throw new Error('model file too large');
          if (outError) throw outError;
          hash.update(chunk);
          out.write(chunk);
          // the last bytes wait for the hash check, so a device never gets a whole file that is wrong
          if (pin && got === pin.size) {
            if (hash.digest('hex') !== pin.sha256) throw new Error('does not match its pinned SHA-256; not cached');
          }
          res.write(chunk);
          // check each after the other: one may drain while we wait for the other
          if (out.writableNeedDrain) await drained(out);
          if (res.writableNeedDrain) await drained(res);
        }
      } catch (e) {
        body.destroy();
        out.destroy();
        throw e;
      } finally {
        clearTimeout(stall);
      }
      if (pin && got !== pin.size) throw new Error(`ended at ${got} bytes, pinned ${pin.size}; not cached`);
      res.end();
      out.end();
      await finished(out); // rejects if the file could not be written (the end callback alone may not)
      if (outError) throw outError;
      if (!size || got === size) {
        fs.renameSync(tmp, local);
        if (pin) verified.set(local, stamp(fs.statSync(local)));
      }
      log(`[models] cached ${id}/${file} (${(got / 1e6).toFixed(1)} MB)`);
    } catch (e) {
      log(`[models] ${id}/${file}: ${e.message || e}${e.cause ? ` (${e.cause.code || e.cause.message})` : ""}`);
      if (!res.headersSent) { res.writeHead(502); res.end('model source unavailable'); } else res.destroy();
    } finally {
      filling -= 1;
      fs.rm(tmp, { force: true }, () => {});
      const n = (busy.get(ip) || 1) - 1;
      if (n) busy.set(ip, n); else busy.delete(ip);
    }
    return true;
  }

  return { handle };
}
