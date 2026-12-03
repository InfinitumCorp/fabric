// Store-review rules for the FabriC++ React Native app (STORE-LAUNCH-RULES.md). Pure logic, no React
// Native imports, so the node test runner checks it.

export type StorePlatform = "ios" | "android" | "web" | "windows" | "macos";
type Env = Record<string, string | undefined>;

const mil = (env: Env) => (env.EXPO_PUBLIC_EDITION ?? "").toLowerCase().startsWith("mil");

/**
 * No Stripe Checkout or portal link inside the iOS app: the plans are digital goods, and Apple's
 * rules (3.1.1) don't allow sending people to an outside payment page from the app. Plans keep
 * working on the web and on other platforms; MIL editions have no billing at all.
 */
export function billingHidden(platform: StorePlatform, env: Env): boolean {
  return mil(env) || platform === "ios";
}

/**
 * Ads are non-personalized on iOS: the app never asks for App Tracking Transparency (no
 * NSUserTrackingUsageDescription), so it has no permission to track and must not. Elsewhere the
 * UMP answer decides.
 */
export function nonPersonalizedAds(platform: StorePlatform, umpSaysNonPersonalized: boolean): boolean {
  return platform === "ios" || umpSaysNonPersonalized;
}

/** Where the person reads the privacy policy, deletes the account and finds help, from inside the app. */
export const PRIVACY_POLICY_URL = "https://infinitumcorporation.ai/privacy-policy";
export const ACCOUNT_DELETE_URL = "https://infinitumfabric.app/account/delete";

/** Providers the sign-in screen may name: only what the issuer's /api/auth/providers lists. */
export type SocialProvider = "google" | "apple";

export function providersUrl(issuer: string): string {
  return `${new URL(issuer).origin}/api/auth/providers`;
}

/** Reads the provider list from any of the shapes the issuer returns; unknown names are dropped. */
export function parseProviders(body: unknown): SocialProvider[] {
  const raw = Array.isArray(body)
    ? body
    : body && typeof body === "object" && Array.isArray((body as { providers?: unknown }).providers)
      ? (body as { providers: unknown[] }).providers
      : [];
  const names = raw.map((p) => (typeof p === "string" ? p : p && typeof p === "object" ? String((p as { id?: unknown; name?: unknown }).id ?? (p as { name?: unknown }).name ?? "") : ""));
  const out: SocialProvider[] = [];
  for (const n of names) {
    const k = n.toLowerCase();
    if ((k === "google" || k === "apple") && !out.includes(k)) out.push(k);
  }
  return out;
}

/**
 * App Store Review 4.8: an iOS or macOS app that offers Google sign-in must also offer Sign in with
 * Apple. Until the issuer lists Apple, the sign-in screen does not name Google there (Cumulus ID
 * itself still offers it on its own page). Other platforms name whatever the issuer lists.
 */
export function providersToName(platform: StorePlatform, providers: SocialProvider[]): SocialProvider[] {
  const apple = providers.includes("apple");
  if ((platform === "ios" || platform === "macos") && !apple) return [];
  return providers;
}

/** "Use your Cumulus ID, Google or Apple account" built from what is really offered. */
export function signInHint(providers: SocialProvider[]): string {
  const names = ["Cumulus ID", ...providers.map((p) => (p === "google" ? "Google" : "Apple"))];
  const last = names.pop() as string;
  return `Use your ${names.length ? `${names.join(", ")} or ${last}` : last} account`;
}
