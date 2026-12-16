// The web client's own files (public/ and shared/). A browser may keep a copy but must ask before
// every use (no-cache + ETag), so an updated relay is picked up at once and an unchanged file
// costs a 304 instead of the whole thing again. Text is gzipped for clients that take it; these
// are public files with no secrets and nothing from the request in them. Read, hashed and
// compressed once, then held in memory until the file on disk changes.
// The vendor scripts from node_modules go out the same way, but may be reused for a while unasked.

import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const gzip = promisify(zlib.gzip);
const COMPRESSIBLE = /^(text\/|application\/(json|manifest\+json|wasm)|image\/svg\+xml)/;
const MIN_GZIP = 1024; // smaller than this, the gzip header is not worth it

/** Whether an Accept-Encoding header takes gzip (a q of 0 refuses it). */
export function takesGzip(header) {
  for (const part of String(header || '').split(',')) {
    const [name, ...params] = part.split(';').map((s) => s.trim().toLowerCase());
    if (name !== 'gzip') continue;
    const q = params.find((p) => p.startsWith('q='));
    return !q || Number(q.slice(2)) > 0;
  }
  return false;
}

/** Whether an If-None-Match header names this ETag (weak comparison, as GET asks for). */
function matches(header, etag) {
  const bare = (t) => t.trim().replace(/^W\//, '');
  return String(header || '').split(',').some((t) => t.trim() === '*' || bare(t) === bare(etag));
}

export function createStatic() {
  const cache = new Map(); // file -> { stamp, ready: Promise<{ etag, raw, packed }> }

  async function load(file, type, rewrite) {
    const s = await stat(file);
    const stamp = `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
    let entry = cache.get(file);
    if (entry?.stamp !== stamp) {
      const ready = (async () => {
        const source = await readFile(file);
        const raw = rewrite ? Buffer.from(rewrite(source.toString('utf8'))) : source;
        const packed = raw.length >= MIN_GZIP && COMPRESSIBLE.test(type) ? await gzip(raw) : null;
        // weak: the same tag stands for the gzipped and the plain bytes
        const etag = `W/"${createHash('sha256').update(raw).digest('base64url').slice(0, 27)}"`;
        return { etag, raw, packed };
      })();
      entry = { stamp, ready };
      cache.set(file, entry);
      ready.catch(() => { if (cache.get(file) === entry) cache.delete(file); });
    }
    return entry.ready;
  }

  /**
   * Answer a GET or HEAD with `file`, which the caller has already checked is one it serves.
   * `rewrite` changes the text before it is tagged and compressed; its result is cached with the
   * file, so a given file must always be served with the same one.
   */
  return async function serve(req, res, file, type, { cacheControl = 'no-cache', rewrite } = {}) {
    const { etag, raw, packed } = await load(file, type, rewrite);
    const headers = { etag, 'cache-control': cacheControl, ...(packed ? { vary: 'accept-encoding' } : {}) };
    if (matches(req.headers['if-none-match'], etag)) {
      res.writeHead(304, headers);
      return res.end();
    }
    const zipped = packed && takesGzip(req.headers['accept-encoding']);
    const body = zipped ? packed : raw;
    res.writeHead(200, { ...headers, 'content-type': type, 'content-length': body.length, ...(zipped ? { 'content-encoding': 'gzip' } : {}) });
    res.end(req.method === 'HEAD' ? undefined : body);
  };
}
