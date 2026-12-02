import { test } from "node:test";
import assert from "node:assert/strict";
import { TEST_ADMOB, adFree, adUnits, adsEnabled, createPacer, isTestUnit } from "./ads.ts";

test("ads: Google TEST units unless a well-formed unit is configured", () => {
  assert.deepEqual(adUnits("ios", {}), { ...pickUnits("ios"), test: true });
  assert.deepEqual(adUnits("android", {}), { ...pickUnits("android"), test: true });
  const real = "ca-app-pub-1234567890123456/1234567890";
  const u = adUnits("ios", { EXPO_PUBLIC_FABRIC_ADMOB_IOS_BANNER: real, EXPO_PUBLIC_FABRIC_ADMOB_IOS_INTERSTITIAL: ` ${real} ` });
  assert.deepEqual(u, { banner: real, interstitial: real, test: false });
  // an Android override does not leak to iOS; a malformed one is ignored
  assert.equal(adUnits("ios", { EXPO_PUBLIC_FABRIC_ADMOB_ANDROID_BANNER: real }).banner, TEST_ADMOB.ios.banner);
  assert.equal(adUnits("android", { EXPO_PUBLIC_FABRIC_ADMOB_ANDROID_BANNER: "ca-app-pub-1~2" }).banner, TEST_ADMOB.android.banner);
  assert.ok(isTestUnit(TEST_ADMOB.android.interstitial));
  assert.ok(!isTestUnit(real));
});

test("ads: off on MIL and defense editions, or when switched off", () => {
  assert.equal(adsEnabled({}), true);
  assert.equal(adsEnabled({ EXPO_PUBLIC_EDITION: "MIL" }), false);
  assert.equal(adsEnabled({ EXPO_PUBLIC_EDITION: "defense" }), false);
  assert.equal(adsEnabled({ EXPO_PUBLIC_FABRIC_ADS: "off" }), false);
});

test("ads: interstitials wait, are spaced and capped per session", () => {
  let t = 1_000;
  const p = createPacer({ now: () => t, firstAfterMs: 100, minGapMs: 1_000, perSession: 2 });
  assert.equal(p.allowed(), false);
  t += 100;
  assert.equal(p.allowed(), true);
  p.recordShown();
  t += 999;
  assert.equal(p.allowed(), false);
  t += 1;
  assert.equal(p.allowed(), true);
  p.recordShown();
  t += 1e6;
  assert.equal(p.allowed(), false);
});

function pickUnits(p: "ios" | "android") {
  return { banner: TEST_ADMOB[p].banner, interstitial: TEST_ADMOB[p].interstitial };
}

test("ads: paid FabriC++ plans see none", () => {
  assert.equal(adFree(null), false);
  assert.equal(adFree({ plan: "fabric_personal", status: "active" }), true);
  assert.equal(adFree({ plan: "fabric_business", status: "TRIALING" }), true);
  assert.equal(adFree({ plan: "fabric_personal", status: "canceled" }), false);
  assert.equal(adFree({ plan: "fabric_free", status: "active" }), false);
  assert.equal(adFree({ plan: "veil_plus", status: "active" }), false);
});
