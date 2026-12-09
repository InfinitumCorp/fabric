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
