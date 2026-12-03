// AdMob for the FabriC++ React Native app (iOS and Android builds). One UMP consent flow, then a
// banner that stays collapsed until an ad loads, and a paced interstitial for natural breaks.
// Units come from ./core/ads: Google's TEST units until FabriC++'s own are configured.
import React, { useEffect, useState } from "react";
import { Platform, StyleSheet, View } from "react-native";
import mobileAds, {
  AdEventType,
  AdsConsent,
  BannerAd,
  BannerAdSize,
  InterstitialAd,
} from "react-native-google-mobile-ads";
import { adFree, adUnits, adsEnabled, createPacer } from "./core/ads";
import { createRevenueClient, revenueUrl } from "./core/revenue";
import { nonPersonalizedAds } from "./core/store";

const ENABLED = adsEnabled(process.env as Record<string, string | undefined>) && (Platform.OS === "ios" || Platform.OS === "android");
const UNITS = adUnits(Platform.OS === "ios" ? "ios" : "android", process.env as Record<string, string | undefined>);

let consent: Promise<{ ok: boolean; npa: boolean }> | null = null;
// The signed-in person's plan decides ads for the banner and the interstitial alike.
// Null until a token is known: no interstitial is loaded before the plan was checked.
let plan: { token: string; free: Promise<boolean> } | null = null;

/** True when the person is on the free plan (no FABRIC entitlement, or the API unreachable). */
export function freePlan(token: string): Promise<boolean> {
  if (plan?.token !== token) {
    const client = createRevenueClient({ baseUrl: revenueUrl(process.env.EXPO_PUBLIC_REVENUE_URL), token: async () => token, fetch, paymentsEnabled: false });
    plan = { token, free: client.fabricPlan().catch(() => null).then((p) => !adFree(p)) };
  }
  return plan.free;
}

/** Ask for consent once (shows Google's form only where the law requires it), then start the SDK. */
export function adsReady(): Promise<{ ok: boolean; npa: boolean }> {
  if (!ENABLED) return Promise.resolve({ ok: false, npa: true });
  consent ??= AdsConsent.gatherConsent()
    // iOS: no App Tracking Transparency prompt, so only non-personalized ads (core/store.ts)
    .then((info) => ({ ok: info.canRequestAds, npa: nonPersonalizedAds(Platform.OS, false) }))
    // consent service unreachable: non-personalized ads only, as on the native Android app
    .catch(() => ({ ok: true, npa: true }))
    .then(async (r) => {
      if (r.ok) await mobileAds().initialize();
      return r;
    });
  return consent;
}

/** Banner for an ad surface. Takes no space until an ad has loaded; none on a paid plan. */
export function FabricAdBanner({ token }: { token: string }) {
  const [state, setState] = useState<{ ok: boolean; npa: boolean } | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    freePlan(token)
      .then((free) => (free ? adsReady() : { ok: false, npa: true }))
      .then((r) => {
        if (!live) return;
        setState(r);
        // the plan allows ads: have an interstitial ready for the next natural break
        if (r.ok) void preloadInterstitial();
      });
    return () => { live = false; };
  }, [token]);
  if (!state?.ok || failed) return null;
  return (
    <View style={loaded ? styles.slot : styles.hidden}>
      <BannerAd
        unitId={UNITS.banner}
        size={BannerAdSize.BANNER}
        requestOptions={{ requestNonPersonalizedAdsOnly: state.npa }}
        onAdLoaded={() => setLoaded(true)}
        onAdFailedToLoad={() => setFailed(true)}
      />
    </View>
  );
}

const pacer = createPacer();
let interstitial: InterstitialAd | null = null;
let interstitialLoaded = false;

/** Load an interstitial ahead of time so a break never waits on the network. */
export async function preloadInterstitial(): Promise<void> {
  // paid plans see no interstitial either, and none loads before the plan is known
  if (!plan || !(await plan.free)) return;
  const r = await adsReady();
  if (!r.ok || interstitial) return;
  const ad = InterstitialAd.createForAdRequest(UNITS.interstitial, { requestNonPersonalizedAdsOnly: r.npa });
  interstitial = ad;
  interstitialLoaded = false;
  ad.addAdEventListener(AdEventType.LOADED, () => { interstitialLoaded = true; });
  ad.addAdEventListener(AdEventType.ERROR, () => { interstitial = null; interstitialLoaded = false; });
  ad.addAdEventListener(AdEventType.OPENED, () => pacer.recordShown());
  ad.addAdEventListener(AdEventType.CLOSED, () => {
    interstitial = null;
    interstitialLoaded = false;
    void preloadInterstitial();
  });
  ad.load();
}

/** Someone left an ad surface (never a chat): show the loaded interstitial if the pacer allows. */
export function onLeftAdPlace(): void {
  if (!ENABLED || !plan) return;
  if (!interstitial || !interstitialLoaded) { void preloadInterstitial(); return; }
  if (!pacer.allowed()) return;
  const ad = interstitial;
  void plan.free.then((free) => {
    if (!free || ad !== interstitial) return;
    ad.show().catch(() => { interstitial = null; void preloadInterstitial(); });
  });
}

/** Signed out: forget the plan and drop a loaded interstitial, so the next person's plan decides. */
export function resetAds(): void {
  plan = null;
  interstitial = null;
  interstitialLoaded = false;
}

const styles = StyleSheet.create({
  slot: { alignSelf: "stretch", alignItems: "center", marginTop: 16 },
  // rendered off-layout until loaded, so a failed or slow ad never moves the screen
  hidden: { position: "absolute", width: 0, height: 0, overflow: "hidden", opacity: 0 },
});
