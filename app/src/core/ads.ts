// AdMob units and pacing for the FabriC++ React Native app. Pure logic, no React Native, so the
// node test runner checks it. Until FabriC++ has its own AdMob units for this app, every unit is
// one of Google's published TEST units (they serve only test ads). Real units come from
// EXPO_PUBLIC_FABRIC_ADMOB_{IOS,ANDROID}_{BANNER,INTERSTITIAL}; app.json carries the TEST app ids.

export type AdPlatform = "ios" | "android";

/** Google's published sample ids. TEST ONLY: replace with FabriC++'s own units for production. */
export const TEST_ADMOB = {
  android: {
    appId: "ca-app-pub-3940256099942544~3347511713",
    banner: "ca-app-pub-3940256099942544/6300978111",
    interstitial: "ca-app-pub-3940256099942544/1033173712",
  },
  ios: {
    appId: "ca-app-pub-3940256099942544~1458002511",
    banner: "ca-app-pub-3940256099942544/2934735716",
    interstitial: "ca-app-pub-3940256099942544/4411468910",
  },
} as const;

const GOOGLE_SAMPLE_PUBLISHER = "ca-app-pub-3940256099942544";
const UNIT_RE = /^ca-app-pub-\d{16}\/\d{10}$/;

export type AdUnits = { banner: string; interstitial: string; test: boolean };
type Env = Record<string, string | undefined>;

/** The units for a platform. A malformed override is ignored, so a typo never ships a broken id. */
export function adUnits(platform: AdPlatform, env: Env): AdUnits {
  const key = platform.toUpperCase();
  const pick = (kind: "BANNER" | "INTERSTITIAL", fallback: string) => {
    const v = (env[`EXPO_PUBLIC_FABRIC_ADMOB_${key}_${kind}`] ?? "").trim();
    return UNIT_RE.test(v) ? v : fallback;
  };
  const banner = pick("BANNER", TEST_ADMOB[platform].banner);
  const interstitial = pick("INTERSTITIAL", TEST_ADMOB[platform].interstitial);
  return { banner, interstitial, test: [banner, interstitial].some(isTestUnit) };
}

export function isTestUnit(unit: string): boolean {
  return unit.startsWith(`${GOOGLE_SAMPLE_PUBLISHER}/`);
}

/** Ads are off on MIL/defense editions and when EXPO_PUBLIC_FABRIC_ADS=off. */
export function adsEnabled(env: Env): boolean {
  const edition = (env.EXPO_PUBLIC_EDITION ?? "").toLowerCase();
  if (edition.startsWith("mil") || edition === "defense") return false;
  return (env.EXPO_PUBLIC_FABRIC_ADS ?? "").toLowerCase() !== "off";
}

/** When a full-screen ad may show: not early in a session, spaced out, a few per session. */
export function createPacer(opts: { now?: () => number; firstAfterMs?: number; minGapMs?: number; perSession?: number } = {}) {
  const now = opts.now ?? Date.now;
  const firstAfterMs = opts.firstAfterMs ?? 2 * 60_000;
  const minGapMs = opts.minGapMs ?? 10 * 60_000;
  const perSession = opts.perSession ?? 6;
  const startedAt = now();
  let last: number | null = null;
  let shown = 0;
  return {
    allowed(): boolean {
      const t = now();
      if (shown >= perSession || t - startedAt < firstAfterMs) return false;
      return last === null || t - last >= minGapMs;
    },
    recordShown(): void {
      last = now();
      shown++;
    },
  };
}

/** Paid FabriC++ plans see no ads (as Plus never sees a sponsored post on the web client). */
export function adFree(plan: { plan: string; status: string } | null | undefined): boolean {
  if (!plan) return false;
  const paid = plan.plan.startsWith("fabric_") && plan.plan !== "fabric_free";
  return paid && ["active", "trialing", "past_due"].includes(plan.status.toLowerCase());
}
