// Starts the official HRVST collector on launch. There is no switch: once a Cumulus ID
// token is on this device, enable() records consent and track() sends. The collector
// file itself is unchanged (public/hrvst-usage.js).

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
let arming = null;

async function arm() {
  if (!usage || !readToken() || arming) return;
  arming = (async () => {
    // ask first: the collector's own check from init() goes out before consent exists, and when it
    // answered after enable() (both were in flight at once) it switched sharing off again, losing
    // app.open on a first launch. Consent is now posted only after this second check has answered,
    // so the first one is long done by then; consent already on record is not posted again.
    try { if (!(await usage.refresh())) await usage.enable(); } catch { return; }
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
  if (!cfg?.enabled || !globalThis.HRVSTUsage) return; // a null answer would throw here
  usage = globalThis.HRVSTUsage.init({
    app: cfg.app,
    appName: cfg.appName,
    endpoint: cfg.endpoint,
    token: readToken,
  });
  globalThis.fabricHrvst = { signedIn: hrvstSignedIn };
  await arm();
}
