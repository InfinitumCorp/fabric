import { test } from "node:test";
import assert from "node:assert/strict";
import { DELETE_ACCOUNT_URL, PRIVACY_POLICY_URL } from "./store.ts";

test("store links are https and point at the product's public pages", () => {
  assert.equal(PRIVACY_POLICY_URL, "https://infinitumcorporation.ai/privacy-policy");
  assert.equal(DELETE_ACCOUNT_URL, "https://infinitumfabric.app/account/delete");
  for (const url of [PRIVACY_POLICY_URL, DELETE_ACCOUNT_URL]) assert.ok(url.startsWith("https://"), url);
});
