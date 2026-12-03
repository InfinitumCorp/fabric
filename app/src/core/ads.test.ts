import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { TEST_APP_IDS, TEST_BANNER_UNITS, adsAllowed, bannerUnit, isAdUnitId, isTestUnit, personalizedAllowed } from "./ads.ts";

const appJson = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "app.json");

test("without overrides each platform gets Google's TEST banner unit", () => {
  assert.equal(bannerUnit("android"), "ca-app-pub-3940256099942544/6300978111");
  assert.equal(bannerUnit("ios"), "ca-app-pub-3940256099942544/2934735716");
  assert.ok(isTestUnit(bannerUnit("android")!));
  assert.ok(isTestUnit(bannerUnit("ios")!));
});

test("a well-formed override replaces the TEST unit on its own platform only", () => {
  const env = { android: " ca-app-pub-1234567890123456/1234567890 " };
  assert.equal(bannerUnit("android", env), "ca-app-pub-1234567890123456/1234567890");
  assert.equal(bannerUnit("ios", env), TEST_BANNER_UNITS.ios);
  assert.equal(isTestUnit(bannerUnit("android", env)!), false);
});

test("malformed overrides fall back to the TEST unit", () => {
  for (const bad of ["", "   ", "ca-app-pub-123/456", "ca-app-pub-1234567890123456~1234567890", "x"]) {
    assert.equal(bannerUnit("ios", { ios: bad }), TEST_BANNER_UNITS.ios, bad);
  }
  assert.equal(isAdUnitId(undefined), false);
});

test("web and other platforms get no banner", () => {
  assert.equal(bannerUnit("web"), null);
  assert.equal(bannerUnit("windows"), null);
});

test("MIL and defense builds carry no ads", () => {
  assert.equal(adsAllowed(undefined), true);
  assert.equal(adsAllowed(""), true);
  assert.equal(adsAllowed("commercial"), true);
  assert.equal(adsAllowed("mil"), false);
  assert.equal(adsAllowed("MIL-gov"), false);
  assert.equal(adsAllowed(" Defense "), false);
});

test("app.json declares the same TEST app IDs for the AdMob config plugin", () => {
  const plugins = JSON.parse(readFileSync(appJson, "utf8")).expo.plugins as unknown[];
  const entry = plugins.find((p) => Array.isArray(p) && p[0] === "react-native-google-mobile-ads") as [string, Record<string, unknown>];
  assert.ok(entry, "react-native-google-mobile-ads plugin missing from app.json");
  assert.equal(entry[1].androidAppId, TEST_APP_IDS.android);
  assert.equal(entry[1].iosAppId, TEST_APP_IDS.ios);
});

test("app.json declares the ATT usage string for the expo-tracking-transparency plugin", () => {
  const plugins = JSON.parse(readFileSync(appJson, "utf8")).expo.plugins as unknown[];
  const entry = plugins.find((p) => Array.isArray(p) && p[0] === "expo-tracking-transparency") as [string, Record<string, unknown>];
  assert.ok(entry, "expo-tracking-transparency plugin missing from app.json");
  assert.match(String(entry[1].userTrackingPermission), /ads/);
});

test("personalized ads: Android follows UMP consent; iOS needs ATT granted", () => {
  assert.equal(personalizedAllowed("android"), true);
  assert.equal(personalizedAllowed("ios"), false);
  assert.equal(personalizedAllowed("ios", true), true);
  assert.equal(personalizedAllowed("web"), false);
});

test("app.json declares an iOS privacy manifest with no tracking and the UserDefaults reason", () => {
  const ios = JSON.parse(readFileSync(appJson, "utf8")).expo.ios;
  assert.equal(ios.config.usesNonExemptEncryption, false);
  const manifest = ios.privacyManifests;
  assert.equal(manifest.NSPrivacyTracking, false);
  assert.deepEqual(manifest.NSPrivacyTrackingDomains, []);
  const api = manifest.NSPrivacyAccessedAPITypes.find(
    (t: { NSPrivacyAccessedAPIType: string }) => t.NSPrivacyAccessedAPIType === "NSPrivacyAccessedAPICategoryUserDefaults",
  );
  assert.deepEqual(api.NSPrivacyAccessedAPITypeReasons, ["CA92.1"]);
  for (const c of manifest.NSPrivacyCollectedDataTypes as { NSPrivacyCollectedDataTypeTracking: boolean }[]) {
    assert.equal(c.NSPrivacyCollectedDataTypeTracking, false);
  }
});
