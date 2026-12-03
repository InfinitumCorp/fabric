// AdMob for the Expo app (Android and iOS). No FabriC++ AdMob units exist for this app yet, so it
// uses Google's official TEST units, marked as such. Real units replace them through
// EXPO_PUBLIC_ADMOB_BANNER_ANDROID / EXPO_PUBLIC_ADMOB_BANNER_IOS at build time, and the TEST app
// IDs in app.json ("react-native-google-mobile-ads") must be replaced with the matching app IDs.
// Units from other apps (including android-native's) are never reused here.

export type AdPlatform = "android" | "ios";

/** Google's sample app IDs (TEST). Mirrored in app.json; a test checks they agree. */
export const TEST_APP_IDS: Readonly<Record<AdPlatform, string>> = {
  android: "ca-app-pub-3940256099942544~3347511713",
  ios: "ca-app-pub-3940256099942544~1458002511",
};

/** Google's sample banner units (TEST). */
export const TEST_BANNER_UNITS: Readonly<Record<AdPlatform, string>> = {
  android: "ca-app-pub-3940256099942544/6300978111",
  ios: "ca-app-pub-3940256099942544/2934735716",
};

const UNIT = /^ca-app-pub-\d{16}\/\d{10}$/;

export function isAdUnitId(id: string | undefined): id is string {
  return typeof id === "string" && UNIT.test(id.trim());
}

/** The banner unit for this platform: a well-formed override, or Google's TEST unit. */
export function bannerUnit(
  platform: string,
  env: { android?: string; ios?: string } = {},
): string | null {
  if (platform !== "android" && platform !== "ios") return null; // web and others: no AdMob
  const override = env[platform]?.trim();
  return isAdUnitId(override) ? override : TEST_BANNER_UNITS[platform];
}

export function isTestUnit(id: string): boolean {
  return id.startsWith("ca-app-pub-3940256099942544/");
}

/**
 * Whether ads may be personalized on this platform. Android follows the UMP consent form. iOS may
 * use personalized ads only after App Tracking Transparency is granted (AdBanner asks for ATT after
 * UMP; any other outcome keeps iOS non-personalized, as store rules 3 require).
 */
export function personalizedAllowed(platform: string, attGranted = false): boolean {
  if (platform === "android") return true;
  if (platform === "ios") return attGranted;
  return false;
}

/** Defense (MIL) builds carry no ads, the same rule that hides plans and billing there. */
export function adsAllowed(edition: string | undefined): boolean {
  const e = (edition ?? "").trim().toLowerCase();
  return !e.startsWith("mil") && e !== "defense";
}
