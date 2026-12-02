// Always-on HRVST usage for the Expo app. Same consent and event paths as
// public/hrvst-usage.js. No switch. Does nothing until EXPO_PUBLIC_HRVST_URL is an https origin
// (HRVST does not publish a host) and a Cumulus ID token is already on the device.
// Defense editions are refused.

const APP = "fabric";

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

export async function enableHrvst(
  token: string,
  env: Record<string, string | undefined> = process.env,
  os: string = "web",
): Promise<void> {
  const edition = String(env.EXPO_PUBLIC_EDITION || "").trim().toLowerCase();
  if (/^(mil|defense|veil)($|[-_])/.test(edition)) return;
  const raw = String(env.EXPO_PUBLIC_HRVST_URL || "").trim();
  if (!token) return;
  let url: URL;
  try { url = new URL(raw); } catch { return; }
  if (url.protocol !== "https:" || url.username || url.password) return;
  const endpoint = `${url.origin}/v1/usage`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const consent = await fetch(`${endpoint}/consents`, { method: "POST", headers, body: JSON.stringify({ app: APP }) });
  if (!consent.ok) return;
  await fetch(`${endpoint}/events`, {
    method: "POST",
    headers,
    body: JSON.stringify({ app: APP, events: [openEvent(os)] }),
  });
}
