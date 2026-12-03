// Store launch rule 3 (2026-12-03): the iOS privacy manifest declares what the app collects.
// HRVST usage (always on, Cumulus ID linked) is product interaction data for analytics.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const appJsonPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "app.json");
const appJson = JSON.parse(readFileSync(appJsonPath, "utf8"));
const manifest = appJson.expo.ios.privacyManifests;

test("the privacy manifest declares HRVST usage as linked product interaction for analytics", () => {
  const entry = manifest.NSPrivacyCollectedDataTypes.find(
    (d: { NSPrivacyCollectedDataType: string }) => d.NSPrivacyCollectedDataType === "NSPrivacyCollectedDataTypeProductInteraction",
  );
  assert.ok(entry, "ProductInteraction entry is missing");
  assert.equal(entry.NSPrivacyCollectedDataTypeLinked, true);
  assert.equal(entry.NSPrivacyCollectedDataTypeTracking, false);
  assert.ok(entry.NSPrivacyCollectedDataTypePurposes.includes("NSPrivacyCollectedDataTypePurposeAnalytics"));
});

test("the privacy manifest does not declare tracking and keeps the UserDefaults reason", () => {
  assert.equal(manifest.NSPrivacyTracking, false);
  assert.deepEqual(manifest.NSPrivacyTrackingDomains, []);
  const defaults = manifest.NSPrivacyAccessedAPITypes.find(
    (a: { NSPrivacyAccessedAPIType: string }) => a.NSPrivacyAccessedAPIType === "NSPrivacyAccessedAPICategoryUserDefaults",
  );
  assert.deepEqual(defaults.NSPrivacyAccessedAPITypeReasons, ["CA92.1"]);
});

test("export compliance is declared and no Cognito setting is present", () => {
  assert.equal(appJson.expo.ios.config.usesNonExemptEncryption, false);
  assert.doesNotMatch(readFileSync(appJsonPath, "utf8"), /cognito/i);
});
