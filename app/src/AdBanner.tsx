import React, { useEffect, useState } from "react";
import { Platform, StyleSheet, View } from "react-native";
import mobileAds, { AdsConsent, BannerAd, BannerAdSize } from "react-native-google-mobile-ads";
import { PermissionStatus, getTrackingPermissionsAsync, requestTrackingPermissionsAsync } from "expo-tracking-transparency";
import { adsAllowed, bannerUnit, personalizedAllowed } from "./core/ads";

const UNIT = bannerUnit(Platform.OS, {
  android: process.env.EXPO_PUBLIC_ADMOB_BANNER_ANDROID,
  ios: process.env.EXPO_PUBLIC_ADMOB_BANNER_IOS,
});
const ALLOWED = adsAllowed(process.env.EXPO_PUBLIC_EDITION);

type Ready = { personalized: boolean } | null;

/** iOS only: asks for App Tracking Transparency once. Resolves true only when the user grants it. */
async function attGranted(): Promise<boolean> {
  if (Platform.OS !== "ios") return false;
  try {
    const current = await getTrackingPermissionsAsync();
    if (current.status === PermissionStatus.GRANTED) return true;
    if (current.status === PermissionStatus.UNDETERMINED) {
      const asked = await requestTrackingPermissionsAsync();
      return asked.status === PermissionStatus.GRANTED;
    }
    return false;
  } catch {
    return false; // ATT unavailable: non-personalized ads only
  }
}

/** Asks for consent (Google UMP) and, on iOS, ATT once, then starts the SDK. Null while waiting or when refused. */
function useAdsReady(): Ready {
  const [ready, setReady] = useState<Ready>(null);
  useEffect(() => {
    if (!UNIT || !ALLOWED) return;
    let live = true;
    (async () => {
      let personalized = false;
      try {
        const info = await AdsConsent.gatherConsent();
        if (!info.canRequestAds) return;
        // Personalized ads need UMP consent (Android) or ATT (iOS). Otherwise non-personalized only.
        const att = Platform.OS === "ios" ? await attGranted() : false;
        personalized = personalizedAllowed(Platform.OS, att);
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
