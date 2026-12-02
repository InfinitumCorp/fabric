// Starts the official HRVST collector (public/hrvst-usage.js, copied unchanged from
// InfinitumCorp/hrvst src/collector/hrvst-usage.js) on launch. There is no switch: the collector
// creates the collection record itself once a Cumulus ID token is on this device, and sends from
// then on. Nothing runs unless the relay names an HRVST server (FABRIC_HRVST_URL).
//
// Only coarse usage leaves the page: an event name from the fixed list below and a few small,
// non-identifying properties. Never message text, contacts, handles, numbers or chat IDs.

const TOKEN_KEY = 'fabric-cid-token';

/**
 * The events this app records, and the property values each may carry. `app.open` follows HRVST's
 * event catalog (src/harvest-catalog.ts): `platform` is required there, or the server drops it.
 */
export const HRVST_EVENTS = Object.freeze({
  'app.open': {
    platform: /^(web|android|ios|desktop)$/,
    os: /^(windows|macos|linux|android|ios|chromeos|other)$/,
    app_version: /^\d{1,4}(\.\d{1,4}){0,3}(-[a-z0-9.]{1,16})?$/,
    build: /^[A-Za-z0-9._-]{1,24}$/,
    install_source: /^(store|sideload|unknown)$/,
  },
  'tab.open': { tab: /^[a-z][a-z0-9_-]{0,23}$/ },
  'message.send': { kind: /^(text|photo|video|file|voice|sticker)$/ },
  'call.start': { video: 'boolean' },
  // A crash or ANR of an earlier run of the Android app (FabricShell.pastExits): its kind only.
  'error.app': { kind: /^(crash|anr)$/, fatal: 'boolean', app_version: /^\d{1,4}(\.\d{1,4}){0,3}(-[a-z0-9.]{1,16})?$/ },
});

/** Properties an event must carry, or it is not sent. */
const REQUIRED = Object.freeze({ 'app.open': ['platform'], 'error.app': ['kind'] });

/**
 * Where this page runs, from the user agent: the Android app (`FabricAndroid/x`), the desktop app
 * (`FabricDesktop/x`) or a browser. Only the platform, the OS family and the app version.
 */
export function hrvstPlatform(ua = globalThis.navigator?.userAgent || '') {
  const shell = /FabricAndroid\/([0-9][0-9a-z.-]*)/.exec(ua);
  const desk = /FabricDesktop\/([0-9][0-9a-z.-]*)/.exec(ua);
  const os = /CrOS/.test(ua) ? 'chromeos' : /Android/.test(ua) ? 'android' : /iPhone|iPad|iPod/.test(ua) ? 'ios'
    : /Windows/.test(ua) ? 'windows' : /Mac OS X|Macintosh/.test(ua) ? 'macos' : /Linux/.test(ua) ? 'linux' : 'other';
  if (shell) return { platform: 'android', os, app_version: shell[1] };
  if (desk) return { platform: 'desktop', os, app_version: desk[1] };
  return { platform: 'web', os };
}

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
 * Who the token belongs to, as a 64-bit hash of its `sub` claim (the Cumulus ID), or null. The
 * collector keeps unsent events on the device only under this key and resends them only when the
 * same person is signed in again, so one person's events never go out under another's token.
 * The Cumulus ID itself is not written to the device.
 */
export function hrvstOwner(token = readToken()) {
  if (typeof token !== 'string') return null;
  const part = token.split('.')[1];
  if (!part) return null;
  let sub = '';
  try {
    const json = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=')));
    sub = typeof json?.sub === 'string' ? json.sub : '';
  } catch { return null; }
  if (!sub) return null;
  const fnv = (seed) => {
    let h = seed >>> 0;
    for (let i = 0; i < sub.length; i++) { h ^= sub.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h.toString(16).padStart(8, '0');
  };
  return `o${fnv(0x811c9dc5)}${fnv(0x01234567)}`;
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
  if ((REQUIRED[name] || []).some((key) => !(key in out))) return null;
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

/** Crash and ANR kinds the Android shell kept from earlier runs ("crash,anr"); [] anywhere else. */
export function shellExits(shell = globalThis.FabricShell) {
  if (!shell || typeof shell.pastExits !== 'function') return [];
  let raw = '';
  try { raw = String(shell.pastExits() || ''); } catch { return []; }
  return raw.split(',').filter((k) => k === 'crash' || k === 'anr').slice(0, 10);
}

/** The Android shell's build number and install source (store, sideload, unknown); {} anywhere else. */
export function shellInstall(shell = globalThis.FabricShell) {
  if (!shell || typeof shell.installInfo !== 'function') return {};
  let raw = '';
  try { raw = String(shell.installInfo() || ''); } catch { return {}; }
  const [build, source] = raw.split(',');
  return { ...(build ? { build } : {}), ...(source ? { install_source: source } : {}) };
}

function openOnce() {
  if (opened || !usage || !readToken()) return;
  opened = true;
  const where = hrvstPlatform();
  hrvstTrack('app.open', { ...where, ...(where.platform === 'android' ? shellInstall() : {}) });
  for (const kind of shellExits()) {
    hrvstTrack('error.app', { kind, fatal: true, ...(where.app_version ? { app_version: where.app_version } : {}) });
  }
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
  usage = globalThis.HRVSTUsage.init({ app: cfg.app, endpoint: cfg.endpoint, token: readToken, owner: () => hrvstOwner() });
  globalThis.fabricHrvst = { signedIn: hrvstSignedIn };
  openOnce();
}
