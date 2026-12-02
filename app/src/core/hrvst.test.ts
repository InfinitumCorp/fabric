import test from "node:test";
import assert from "node:assert/strict";
import { appOpenProps, enableHrvst } from "./hrvst.ts";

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

test("app.open carries the platform the HRVST catalog requires", async () => {
  assert.deepEqual(appOpenProps({ os: "ios", version: "0.1.0" }), { platform: "ios", os: "ios", app_version: "0.1.0" });
  assert.deepEqual(appOpenProps({ os: "android", version: "0.1.0 beta" }), { platform: "android", os: "android" });
  assert.equal(appOpenProps({ os: "web" }), null);
  const bodies: unknown[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  try {
    await enableHrvst("cid-token", { EXPO_PUBLIC_HRVST_URL: "https://hrvst.example" }, { os: "ios", version: "0.1.0" });
    const ev = (bodies[1] as { events: Array<{ name: string; eid: string; props: Record<string, string> }> }).events[0]!;
    assert.equal(ev.name, "app.open");
    assert.match(ev.eid, /^[A-Za-z0-9_-]{8,40}$/, "an id for HRVST's duplicate check");
    assert.deepEqual(ev.props, { platform: "ios", os: "ios", app_version: "0.1.0" });
  } finally {
    globalThis.fetch = orig;
  }
});
