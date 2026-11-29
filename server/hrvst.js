// HRVST usage sharing. The collector in public/hrvst-usage.js is the official script from
// InfinitumCorp/hrvst (src/collector/hrvst-usage.js). This module only decides whether the
// relay may name a server. HRVST's own repo does not publish a production host: the operator
// sets FABRIC_HRVST_URL to that server's https origin. Nothing is guessed.
//
// Defense and VEIL builds are refused, matching HRVST's own rule. FabriC++ commercial builds
// are allowed. Usage still waits for the person's own opt-in inside the collector.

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
