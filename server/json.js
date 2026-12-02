// JSON from outside (clients, bot owners, webhooks). JSON can carry an object with a "toString" or
// "valueOf" key that isn't a function; String() or Number() on it then throws, anywhere in the
// relay, including inside error handlers. Those keys mean nothing to FABRIC, so they are dropped
// while parsing, once, instead of guarding every String() call.

const POISON = new Set(['toString', 'valueOf', 'toJSON', 'toLocaleString']);

/** JSON.parse for untrusted text: same result, minus keys that break String()/Number(). */
export function parseUntrusted(text) {
  return JSON.parse(text, (k, v) => (POISON.has(k) ? undefined : v));
}
