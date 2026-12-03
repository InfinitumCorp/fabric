import React, { useEffect, useState } from "react";
import { Platform, StyleSheet, View } from "react-native";
import mobileAds, { AdsConsent, BannerAd, BannerAdSize } from "react-native-google-mobile-ads";
import { adsAllowed, bannerUnit, personalizedAllowed } from "./core/ads";

const UNIT = bannerUnit(Platform.OS, {
  android: process.env.EXPO_PUBLIC_ADMOB_BANNER_ANDROID,
  ios: process.env.EXPO_PUBLIC_ADMOB_BANNER_IOS,
});
const ALLOWED = adsAllowed(process.env.EXPO_PUBLIC_EDITION);

type Ready = { personalized: boolean } | null;

/** Asks for consent (Google UMP) once, then starts the SDK. Null while waiting or when refused. */
function useAdsReady(): Ready {
  const [ready, setReady] = useState<Ready>(null);
  useEffect(() => {
    if (!UNIT || !ALLOWED) return;
    let live = true;
    (async () => {
      // iOS: non-personalized until App Tracking Transparency is granted (not wired yet).
      let personalized = personalizedAllowed(Platform.OS);
      try {
        const info = await AdsConsent.gatherConsent();
        if (!info.canRequestAds) return;
      } catch {
        // consent service unreachable: non-personalized ads only, as in the Android apps
        personalized = false;
      }
      await mobileAds().initialize();
      if (live) setReady({ personalized });
    })().catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return ready;
}

/**
 * A standard anchored banner. Takes no space until an ad has loaded, and none again if it fails,
 * so the screen around it looks as before. Not shown on MIL/defense builds or on the web.
 */
export function AdBanner() {
  const ready = useAdsReady();
  const [failed, setFailed] = useState(false);
  if (!UNIT || !ALLOWED || !ready || failed) return null;
  return (
    <View style={styles.slot}>
      <BannerAd
        unitId={UNIT}
        size={BannerAdSize.ANCHORED_ADAPTIVE_BANNER}
        requestOptions={{ requestNonPersonalizedAdsOnly: !ready.personalized }}
        onAdFailedToLoad={() => setFailed(true)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  slot: { alignItems: "center", marginTop: 16 },
});
