// Always-on HRVST usage for the Expo app. Same consent and event paths as
// public/hrvst-usage.js. No switch. Does nothing until EXPO_PUBLIC_HRVST_URL is an https origin
// (HRVST does not publish a host) and a Cumulus ID token is already on the device.
// Defense editions are refused.

const APP = "fabric";
const EVENT_NAME = /^[a-z][a-z0-9_.:-]{0,63}$/;
const MAX_PROPS = 8;
// Identity, location, device and session keys never leave the app (HRVST drops them too).
const BLOCKED_KEYS = new Set([
  "email", "phone", "name", "first_name", "last_name", "address", "ip", "lat", "lng", "latitude", "longitude",
  "device", "device_id", "user", "user_id", "userid", "session", "session_id", "token", "auth", "password",
  "user_agent", "useragent", "ua",
]);

type Env = Record<string, string | undefined>;

/** HRVST's catalog requires `platform` on app.open (one of web, android, ios, desktop) and drops it otherwise. */
export function openEvent(os: string, now = new Date()): { name: "app.open"; at: string; eid: string; props: { platform: string; os: string } } {
  const platform = os === "ios" ? "ios" : os === "android" ? "android" : "web";
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const bytes = new Uint8Array(20);
  globalThis.crypto.getRandomValues(bytes);
  // A random event id (not tied to the person or the device) lets the server drop a resent launch.
  const eid = Array.from(bytes, (b) => alphabet[b & 63]).join("");
  return { name: "app.open", at: now.toISOString(), eid, props: { platform, os: platform === "web" ? "other" : platform } };
}

/** The HRVST usage base (`<origin>/v1/usage`), or null when no https origin is configured or the build is refused. */
export function usageEndpoint(env: Env = process.env): string | null {
  const edition = String(env.EXPO_PUBLIC_EDITION || "").trim().toLowerCase();
  if (/^(mil|defense|veil)($|[-_])/.test(edition)) return null;
  const raw = String(env.EXPO_PUBLIC_HRVST_URL || "").trim();
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  return `${url.origin}/v1/usage`;
}

/** Keeps at most 8 small primitive properties and drops identity keys. */
export function cleanProps(props: Record<string, unknown> = {}): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(props)) {
    if (Object.keys(out).length >= MAX_PROPS) break;
    if (!/^[a-z][a-z0-9_]{0,40}$/.test(key) || BLOCKED_KEYS.has(key)) continue;
    if (typeof value === "string") out[key] = value.slice(0, 200);
    else if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    else if (typeof value === "boolean") out[key] = value;
  }
  return out;
}

export async function enableHrvst(
  token: string,
  env: Env = process.env,
  os: string = "web",
): Promise<void> {
  if (!token) return;
  const endpoint = usageEndpoint(env);
  if (!endpoint) return;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const consent = await fetch(`${endpoint}/consents`, { method: "POST", headers, body: JSON.stringify({ app: APP }) });
  if (!consent.ok) return;
  await fetch(`${endpoint}/events`, {
    method: "POST",
    headers,
    body: JSON.stringify({ app: APP, events: [openEvent(os)] }),
  });
}

/** Records one signed-in action (for example a screen view). Quiet when HRVST is not configured. */
export async function trackHrvst(
  token: string,
  name: string,
  props: Record<string, unknown> = {},
  env: Env = process.env,
  now = new Date(),
): Promise<void> {
  if (!token || !EVENT_NAME.test(name)) return;
  const endpoint = usageEndpoint(env);
  if (!endpoint) return;
  const event = { name, at: now.toISOString(), props: cleanProps(props) };
  await fetch(`${endpoint}/events`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ app: APP, events: [event] }),
  });
}
