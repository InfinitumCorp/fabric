// Always-on HRVST usage for the Expo app. Same consent and event paths as
// public/hrvst-usage.js. No switch. Does nothing until EXPO_PUBLIC_HRVST_URL is an https origin
// (HRVST does not publish a host) and a Cumulus ID token is already on the device.
// Defense editions are refused.

const APP = "fabric";

// Expo inlines EXPO_PUBLIC_* only where each one is read by its literal name (below);
// at run time the env object itself is empty, so defaulting to the whole object never saw the URL.
const expoEnv = (): Record<string, string | undefined> => ({
  EXPO_PUBLIC_EDITION: process.env.EXPO_PUBLIC_EDITION,
  EXPO_PUBLIC_HRVST_URL: process.env.EXPO_PUBLIC_HRVST_URL,
});

const HRVST_TIMEOUT_MS = 10_000;

/** Best effort: never rejects (callers fire and forget) and gives up after 10 s. */
export async function enableHrvst(
  token: string,
  env: Record<string, string | undefined> = expoEnv(),
  timeoutMs = HRVST_TIMEOUT_MS,
): Promise<void> {
  // AbortController + setTimeout rather than AbortSignal.timeout, which Hermes lacks
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    await share(token, env, abort.signal);
  } catch {
    // offline, DNS failure, timeout: usage sharing simply waits for the next start
  } finally {
    clearTimeout(timer);
  }
}

async function share(token: string, env: Record<string, string | undefined>, signal: AbortSignal): Promise<void> {
  const edition = String(env.EXPO_PUBLIC_EDITION || "").trim().toLowerCase();
  if (/^(mil|defense|veil)($|[-_])/.test(edition)) return;
  const raw = String(env.EXPO_PUBLIC_HRVST_URL || "").trim();
  if (!token) return;
  let url: URL;
  try { url = new URL(raw); } catch { return; }
  if (url.protocol !== "https:" || url.username || url.password) return;
  const endpoint = `${url.origin}/v1/usage`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const consent = await fetch(`${endpoint}/consents`, { method: "POST", headers, body: JSON.stringify({ app: APP }), signal });
  if (!consent.ok) return;
  await fetch(`${endpoint}/events`, {
    method: "POST",
    headers,
    body: JSON.stringify({ app: APP, events: [{ name: "app.open", at: new Date().toISOString() }] }),
    signal,
  });
}
