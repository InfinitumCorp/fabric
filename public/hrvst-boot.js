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
