import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ACCOUNT_DELETE_URL, PRIVACY_POLICY_URL, billingHidden, nonPersonalizedAds, parseProviders, providersToName, providersUrl, signInHint } from "./store.ts";

const appJson = JSON.parse(readFileSync("app.json", "utf8")).expo;

test("billing: no outside payment page on iOS or MIL editions, still on Android and web", () => {
  assert.equal(billingHidden("ios", {}), true);
  assert.equal(billingHidden("android", {}), false);
  assert.equal(billingHidden("web", {}), false);
  assert.equal(billingHidden("android", { EXPO_PUBLIC_EDITION: "mil" }), true);
});

test("ads: iOS never personalizes (no ATT prompt); elsewhere the consent answer decides", () => {
  assert.equal(nonPersonalizedAds("ios", false), true);
  assert.equal(nonPersonalizedAds("android", false), false);
  assert.equal(nonPersonalizedAds("android", true), true);
});

test("providers: only google and apple, from whatever shape the issuer answers with", () => {
  assert.deepEqual(parseProviders([{ id: "google", label: "Google" }, { id: "apple", label: "Apple" }, { id: "github", label: "GitHub" }]), ["google", "apple"]);
  assert.deepEqual(parseProviders({ providers: ["Apple", "apple", "microsoft"] }), ["apple"]);
  assert.deepEqual(parseProviders(null), []);
  assert.deepEqual(parseProviders("google"), []);
  assert.equal(providersUrl("https://id.cumuluscloud.app/realms/cumulus"), "https://id.cumuluscloud.app/api/auth/providers");
  assert.equal(providersUrl("https://ru.id.cumuluscloud.app/realms/cumulus"), "https://ru.id.cumuluscloud.app/api/auth/providers");
});

test("sign-in hint names only what is offered", () => {
  assert.equal(signInHint([]), "Use your Cumulus ID account");
  assert.equal(signInHint(["google"]), "Use your Cumulus ID or Google account");
  assert.equal(signInHint(["google", "apple"]), "Use your Cumulus ID, Google or Apple account");
});

test("App Store 4.8: iOS and macOS name Google only when Sign in with Apple is offered too", () => {
  assert.deepEqual(providersToName("ios", ["google"]), []);
  assert.deepEqual(providersToName("macos", ["google"]), []);
  assert.deepEqual(providersToName("ios", ["google", "apple"]), ["google", "apple"]);
  assert.deepEqual(providersToName("ios", ["apple"]), ["apple"]);
  assert.deepEqual(providersToName("android", ["google"]), ["google"]);
  assert.deepEqual(providersToName("web", ["google"]), ["google"]);
});

test("Cognito is not offered anywhere in the app's sources (sign-in is Cumulus ID only)", () => {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..");
  // Test files may name Cognito to prove it is refused (cid.test.ts); only shipped sources and config count.
  const files = [...readdirSync(dir, { recursive: true })].map(String).filter((f) => /\.(tsx?|json)$/.test(f) && !/\.test\.ts$/.test(f));
  for (const f of files) {
    const text = readFileSync(join(dir, f), "utf8");
    assert.doesNotMatch(text, /cognito/i, `${f} mentions Cognito`);
  }
});

test("store links are https and point at the product sites", () => {
  for (const u of [PRIVACY_POLICY_URL, ACCOUNT_DELETE_URL]) assert.match(u, /^https:\/\//);
  assert.equal(new URL(ACCOUNT_DELETE_URL).pathname, "/account/delete");
});

test("iOS privacy manifest: required-reason APIs, no tracking, no ATT string, team id set", () => {
  const m = appJson.ios.privacyManifests;
  assert.equal(m.NSPrivacyTracking, false);
  const reasons = Object.fromEntries(m.NSPrivacyAccessedAPITypes.map((t: { NSPrivacyAccessedAPIType: string; NSPrivacyAccessedAPITypeReasons: string[] }) => [t.NSPrivacyAccessedAPIType, t.NSPrivacyAccessedAPITypeReasons]));
  assert.deepEqual(reasons.NSPrivacyAccessedAPICategoryUserDefaults, ["CA92.1"]);
  assert.deepEqual(reasons.NSPrivacyAccessedAPICategoryFileTimestamp, ["C617.1"]);
  assert.deepEqual(reasons.NSPrivacyAccessedAPICategorySystemBootTime, ["35F9.1"]);
  assert.deepEqual(reasons.NSPrivacyAccessedAPICategoryDiskSpace, ["E174.1"]);
  for (const d of m.NSPrivacyCollectedDataTypes) assert.equal(d.NSPrivacyCollectedDataTypeTracking, false);
  assert.ok(m.NSPrivacyCollectedDataTypes.some((d: { NSPrivacyCollectedDataType: string }) => d.NSPrivacyCollectedDataType === "NSPrivacyCollectedDataTypeEmailAddress"));
  assert.equal(appJson.ios.appleTeamId, "WBD4HHG5RP");
  assert.equal(appJson.ios.config.usesNonExemptEncryption, false);
  assert.equal(appJson.ios.infoPlist?.NSUserTrackingUsageDescription, undefined);
});

test("AdMob app ids in app.json are Google's TEST ids", () => {
  const plugin = appJson.plugins.find((p: unknown) => Array.isArray(p) && p[0] === "react-native-google-mobile-ads")[1];
  assert.match(plugin.androidAppId, /^ca-app-pub-3940256099942544~/);
  assert.match(plugin.iosAppId, /^ca-app-pub-3940256099942544~/);
});
