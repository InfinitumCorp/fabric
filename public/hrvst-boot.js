// Starts the official HRVST collector on launch (public/hrvst-usage.js, a byte-for-byte copy of
// InfinitumCorp/hrvst src/collector/hrvst-usage.js). Collection is built in: once a Cumulus ID
// token is on this device, init() creates the collection record and track() sends.
//
// Only coarse feature names leave the page (see USAGE_EVENTS): never message text, file names,
// handles, chat or space ids, numbers or keys. Props are small enums or booleans.

const TOKEN_KEY = 'fabric-cid-token';

function readToken() {
  try { return sessionStorage.getItem(TOKEN_KEY) || null; } catch { return null; }
}

function writeToken(token) {
  try {
    if (token) sessionStorage.setItem(TOKEN_KEY, token);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch { /* storage blocked */ }
}

let usage = null;

/** The only events FabriC++ sends, and the only values each prop may take. */
export const USAGE_EVENTS = {
  'app.open': {},
  'tab.open': { tab: /^[a-z]{2,16}$/ },
  'message.send': { kind: /^(text|file|voice|sticker|poll|location)$/, group: 'boolean' },
  'translate.run': { auto: 'boolean' },
};

/** Keep only listed events and props whose values match; anything else is dropped here. */
export function usageEvent(name, props) {
  const spec = Object.hasOwn(USAGE_EVENTS, name) ? USAGE_EVENTS[name] : null;
  if (!spec) return null;
  const out = {};
  for (const [k, rule] of Object.entries(spec)) {
    const v = props?.[k];
    if (rule === 'boolean' ? typeof v === 'boolean' : typeof v === 'string' && rule.test(v)) out[k] = v;
  }
  return { name, props: Object.keys(out).length ? out : undefined };
}

/** Record one coarse action. A no-op until HRVST is configured on the relay. */
export function trackUsage(name, props) {
  const e = usageEvent(name, props);
  if (!e || !usage) return;
  try { usage.track(e.name, e.props); } catch { /* never break the app */ }
}
let arming = null;

async function arm() {
  if (!usage || !readToken() || arming) return;
  arming = (async () => {
    try { await usage.enable(); } catch { return; }
    usage.track('app.open');
  })().finally(() => { arming = null; });
  await arming;
}

/** Called when Cumulus://ID sign-in finishes on this device. */
export function hrvstSignedIn(idToken) {
  if (typeof idToken === 'string' && idToken) writeToken(idToken);
  arm();
}

export async function mountHrvst() {
  let cfg = { enabled: false };
  try { cfg = await (await fetch('/api/hrvst')).json(); } catch { return; }
  if (!cfg.enabled || !globalThis.HRVSTUsage) return;
  usage = globalThis.HRVSTUsage.init({
    app: cfg.app,
    appName: cfg.appName,
    endpoint: cfg.endpoint,
    token: readToken,
  });
  globalThis.fabricHrvst = { signedIn: hrvstSignedIn };
  await arm();
}
