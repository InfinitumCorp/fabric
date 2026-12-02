// Starts the official HRVST collector (public/hrvst-usage.js, copied unchanged from
// InfinitumCorp/hrvst src/collector/hrvst-usage.js) on launch. There is no switch: the collector
// creates the collection record itself once a Cumulus ID token is on this device, and sends from
// then on. Nothing runs unless the relay names an HRVST server (FABRIC_HRVST_URL).
//
// Only coarse usage leaves the page: an event name from the fixed list below and a few small,
// non-identifying properties. Never message text, contacts, handles, numbers or chat IDs.

const TOKEN_KEY = 'fabric-cid-token';

/** The events this app records, and the property values each may carry. */
export const HRVST_EVENTS = Object.freeze({
  'app.open': {},
  'tab.open': { tab: /^[a-z][a-z0-9_-]{0,23}$/ },
  'message.send': { kind: /^(text|photo|video|file|voice|sticker)$/ },
  'call.start': { video: 'boolean' },
});

function readToken() {
  try { return sessionStorage.getItem(TOKEN_KEY) || null; } catch { return null; }
}

function writeToken(token) {
  try {
    if (token) sessionStorage.setItem(TOKEN_KEY, token);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch { /* storage blocked */ }
}

/** Keeps only an allowed event and its allowed properties; null for anything else. */
export function hrvstEvent(name, props = {}) {
  const spec = HRVST_EVENTS[name];
  if (!spec) return null;
  const out = {};
  for (const [key, rule] of Object.entries(spec)) {
    const v = props?.[key];
    if (rule === 'boolean' ? typeof v === 'boolean' : typeof v === 'string' && rule.test(v)) out[key] = v;
  }
  return { name, props: out };
}

let usage = null;
let opened = false;

/** Record one coarse action. Safe to call before mount or sign-in (it is dropped or queued). */
export function hrvstTrack(name, props) {
  const ev = hrvstEvent(name, props);
  if (!ev || !usage) return;
  usage.track(ev.name, Object.keys(ev.props).length ? ev.props : undefined);
}

function openOnce() {
  if (opened || !usage || !readToken()) return;
  opened = true;
  hrvstTrack('app.open');
}

/** Called when Cumulus://ID sign-in finishes on this device. */
export function hrvstSignedIn(idToken) {
  if (typeof idToken === 'string' && idToken) writeToken(idToken);
  // The collector listens for this and creates the collection record.
  try { window.dispatchEvent(new Event('cumulus-id')); } catch { /* no window */ }
  openOnce();
}

export async function mountHrvst() {
  let cfg = { enabled: false };
  try { cfg = await (await fetch('/api/hrvst')).json(); } catch { return; }
  if (!cfg.enabled || !globalThis.HRVSTUsage) return;
  usage = globalThis.HRVSTUsage.init({ app: cfg.app, endpoint: cfg.endpoint, token: readToken });
  globalThis.fabricHrvst = { signedIn: hrvstSignedIn };
  openOnce();
}
