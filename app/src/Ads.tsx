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

const ENABLED = adsEnabled(process.env as Record<string, string | undefined>) && (Platform.OS === "ios" || Platform.OS === "android");
const UNITS = adUnits(Platform.OS === "ios" ? "ios" : "android", process.env as Record<string, string | undefined>);

let consent: Promise<{ ok: boolean; npa: boolean }> | null = null;

/** Ask for consent once (shows Google's form only where the law requires it), then start the SDK. */
export function adsReady(): Promise<{ ok: boolean; npa: boolean }> {
  if (!ENABLED) return Promise.resolve({ ok: false, npa: true });
  consent ??= AdsConsent.gatherConsent()
    .then((info) => ({ ok: info.canRequestAds, npa: false }))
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
    const client = createRevenueClient({ baseUrl: revenueUrl(process.env.EXPO_PUBLIC_REVENUE_URL), token: async () => token, fetch, paymentsEnabled: false });
    // no FABRIC entitlement (or the API unreachable) means the free plan
    client.fabricPlan().catch(() => null)
      .then((plan) => (adFree(plan) ? { ok: false, npa: true } : adsReady()))
      .then((r) => live && setState(r));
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
  if (!ENABLED) return;
  if (!interstitial || !interstitialLoaded) { void preloadInterstitial(); return; }
  if (!pacer.allowed()) return;
  interstitial.show().catch(() => { interstitial = null; void preloadInterstitial(); });
}

const styles = StyleSheet.create({
  slot: { alignSelf: "stretch", alignItems: "center", marginTop: 16 },
  // rendered off-layout until loaded, so a failed or slow ad never moves the screen
  hidden: { position: "absolute", width: 0, height: 0, overflow: "hidden", opacity: 0 },
});
