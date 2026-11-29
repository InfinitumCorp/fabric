import test from "node:test";
import assert from "node:assert/strict";
import { enableHrvst } from "./hrvst.ts";

test("HRVST stays quiet without an https origin and on a defense build", async () => {
  let calls = 0;
  const orig = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response("{}", { status: 204 });
  }) as typeof fetch;
  try {
    await enableHrvst("token", {});
    await enableHrvst("token", { EXPO_PUBLIC_HRVST_URL: "http://hrvst.example" });
    await enableHrvst("token", { EXPO_PUBLIC_EDITION: "mil", EXPO_PUBLIC_HRVST_URL: "https://hrvst.example" });
    await enableHrvst("", { EXPO_PUBLIC_HRVST_URL: "https://hrvst.example" });
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = orig;
  }
});

test("a signed-in token posts consent and then an event", async () => {
  const paths: string[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    paths.push(String(url));
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  try {
    await enableHrvst("cid-token", { EXPO_PUBLIC_HRVST_URL: "https://hrvst.example/ignored" });
    assert.deepEqual(paths, [
      "https://hrvst.example/v1/usage/consents",
      "https://hrvst.example/v1/usage/events",
    ]);
  } finally {
    globalThis.fetch = orig;
  }
});
