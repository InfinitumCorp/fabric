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

test("app code reads Expo public env vars only as literal process.env.EXPO_PUBLIC_* members", async () => {
  // Expo replaces process.env.EXPO_PUBLIC_X at build time; any other read sees an empty object.
  const { readdirSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
      d.name === "node_modules" ? [] : d.isDirectory() ? files(join(dir, d.name)) : /\.(ts|tsx)$/.test(d.name) && !d.name.endsWith(".test.ts") ? [join(dir, d.name)] : []);
  const root = join(import.meta.dirname, "..", "..");
  const offenders = [...files(join(root, "src")), join(root, "App.tsx")]
    .filter((f) => !/geo-cli|fetchGeo|geoDat|geoSettings/.test(f)) // node-only CLI helpers
    .flatMap((f) => [...readFileSync(f, "utf8").matchAll(/process\.env(?!\.EXPO_PUBLIC_[A-Z0-9_]+)/g)].map(() => f));
  assert.deepEqual(offenders, []);
});

test("an offline or hung HRVST host neither rejects nor hangs", async () => {
  const orig = globalThis.fetch;
  try {
    globalThis.fetch = (async () => { throw new TypeError("Network request failed"); }) as typeof fetch;
    await enableHrvst("cid-token", { EXPO_PUBLIC_HRVST_URL: "https://hrvst.example" });
    globalThis.fetch = ((_u: string, init?: RequestInit) => new Promise((_r, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    })) as typeof fetch;
    const t0 = Date.now();
    await enableHrvst("cid-token", { EXPO_PUBLIC_HRVST_URL: "https://hrvst.example" }, 50);
    assert.ok(Date.now() - t0 < 5_000);
  } finally {
    globalThis.fetch = orig;
  }
});
