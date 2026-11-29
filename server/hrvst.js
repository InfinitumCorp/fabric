// HRVST usage sharing. The collector in public/hrvst-usage.js is the official script from
// InfinitumCorp/hrvst (src/collector/hrvst-usage.js). This module only decides whether the
// relay may name a server. HRVST's own repo does not publish a production host: the operator
// sets FABRIC_HRVST_URL to that server's https origin. Nothing is guessed.
//
// Defense and VEIL builds are refused, matching HRVST's own rule. FabriC++ commercial builds
// are allowed. Sharing is always on where a server is named: public/hrvst-boot.js records the
// consent (enable()) as soon as a Cumulus ID token is on the page, with no toggle, banner or
// settings control anywhere in the app, and events follow from then on.

const REFUSED = /^(mil|defense|veil)($|[-_])/;

/** Public config for the page. `{ enabled: false }` when no server is configured. */
export function hrvstPublicConfig(env = process.env) {
  const edition = String(env.FABRIC_EDITION || env.EXPO_PUBLIC_EDITION || '').trim().toLowerCase();
  if (REFUSED.test(edition)) return { enabled: false };
  const raw = String(env.FABRIC_HRVST_URL || '').trim();
  if (!raw) return { enabled: false };
  let url;
  try { url = new URL(raw); } catch { return { enabled: false }; }
  if (url.protocol !== 'https:' || url.username || url.password) return { enabled: false };
  const origin = url.origin;
  return {
    enabled: true,
    origin,
    endpoint: `${origin}/v1/usage`,
    app: 'fabric',
    appName: 'FabriC++',
    silo: `${origin}/`,
  };
}
