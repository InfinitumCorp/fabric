// Always-on HRVST usage for the Expo app. Same consent and event paths as
// public/hrvst-usage.js. No switch. Does nothing until EXPO_PUBLIC_HRVST_URL is an https origin
// (HRVST does not publish a host) and a Cumulus ID token is already on the device.
// Defense editions are refused.

const APP = "fabric";
const VERSION = /^\d{1,4}(\.\d{1,4}){0,3}(-[a-z0-9.]{1,16})?$/;

/** Where the app runs, as React Native's Platform.OS gives it. */
export type HrvstDevice = { os: string; version?: string };

/**
 * `app.open` properties as HRVST's event catalog (src/harvest-catalog.ts) wants them: `platform`
 * is required there, or the server drops the event. Platform, OS family and app version only.
 */
export function appOpenProps(device: HrvstDevice): Record<string, string> | null {
  const os = device.os === "android" || device.os === "ios" ? device.os : null;
  if (!os) return null;
  const props: Record<string, string> = { platform: os, os };
  if (device.version && VERSION.test(device.version)) props.app_version = device.version;
  return props;
}

const EID = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** 15 random characters (HRVST takes 8-40) for HRVST's duplicate check, as the official collector makes them. */
export function eventId(): string {
  const bytes = new Uint8Array(15);
  const c = (globalThis as { crypto?: { getRandomValues?: (b: Uint8Array) => Uint8Array } }).crypto;
  if (c?.getRandomValues) c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => EID[b & 63]).join("").slice(0, 20);
}

export async function enableHrvst(
  token: string,
  env: Record<string, string | undefined> = process.env,
  device: HrvstDevice = { os: "android" },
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
  const props = appOpenProps(device);
  if (!props) return;
  await fetch(`${endpoint}/events`, {
    method: "POST",
    headers,
    body: JSON.stringify({ app: APP, events: [{ name: "app.open", at: new Date().toISOString(), eid: eventId(), props }] }),
  });
}
