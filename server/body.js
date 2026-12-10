// Request bodies: bytes are joined before decoding, so a UTF-8 character split across two
// chunks is not turned into U+FFFD. `max` counts bytes; past it `tooLarge()` is thrown.

/** @returns {Promise<string>} */
export async function readBody(req, max, tooLarge = () => Object.assign(new Error('body too large'), { status: 413 })) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const b = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    size += b.length;
    if (size > max) throw tooLarge();
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// JSON from outside. Keys that JavaScript calls when it turns a value into text or a number
// (toString, valueOf) or into JSON (toJSON) are dropped: with {"toString": 1}, String(v), `${v}`,
// Number(v) and [v].join() throw in whichever handler converts a value before checking its type.
const HOOKS = new Set(['toString', 'valueOf', 'toJSON']);
const dropHooks = (k, v) => (HOOKS.has(k) ? undefined : v);
/** JSON.parse for untrusted text; throws on bad JSON like JSON.parse. */
export const parseJson = (text) => JSON.parse(text, dropHooks);
