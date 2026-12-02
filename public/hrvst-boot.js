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

/**
 * The signed-in person's Cumulus ID (the token's `sub`), so events that could not be sent before the
 * page closed wait on this device only for that same person (the collector's `owner`). Read locally
 * for that binding only; the HRVST server verifies the token itself. Anything unreadable is no owner,
 * and then nothing is kept on the device.
 */
export function tokenOwner(token = readToken()) {
  if (typeof token !== 'string') return null;
  const part = token.split('.')[1];
  if (!part || part.length > 4096) return null;
  try {
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '='));
    const sub = JSON.parse(json)?.sub;
    return typeof sub === 'string' && /^[A-Za-z0-9_.:@|-]{1,128}$/.test(sub) ? sub : null;
  } catch { return null; }
}

let usage = null;

/** The only events FabriC++ sends, and the only values each prop may take. */
export const USAGE_EVENTS = {
  'app.open': { platform: /^(web|android|ios|desktop)$/, os: /^(windows|macos|linux|android|ios|chromeos|other)$/ },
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

/**
 * Which FabriC++ app this page runs in, by the same rule the relay uses (server/data-sales.js): the
 * shells add FabricAndroid/, FabricDesktop/ or FabriciOS/ to the User-Agent; anything else is web.
 * HRVST's catalog requires `platform` on app.open and drops the event without it.
 */
export function appPlatform(ua = globalThis.navigator?.userAgent || '') {
  if (/\bFabricAndroid\//.test(ua)) return 'android';
  if (/\bFabricDesktop\//.test(ua)) return 'desktop';
  if (/\bFabriciOS\//.test(ua)) return 'ios';
  return 'web';
}

/** The operating system as one of HRVST's catalog words; never the User-Agent itself. */
export function appOs(ua = globalThis.navigator?.userAgent || '') {
  if (/Android/i.test(ua)) return 'android';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'ios';
  if (/CrOS/.test(ua)) return 'chromeos';
  if (/Windows/i.test(ua)) return 'windows';
  if (/Mac OS X|Macintosh/i.test(ua)) return 'macos';
  if (/Linux/i.test(ua)) return 'linux';
  return 'other';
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
    const open = usageEvent('app.open', { platform: appPlatform(), os: appOs() });
    usage.track(open.name, open.props);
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
    owner: () => tokenOwner(),
  });
  globalThis.fabricHrvst = { signedIn: hrvstSignedIn };
  await arm();
}
