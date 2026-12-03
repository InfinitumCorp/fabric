import test from "node:test";
import assert from "node:assert/strict";
import { enableHrvst, openEvent, trackHrvst } from "./hrvst.ts";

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

test("trackHrvst posts one signed-in event, drops identity keys and caps properties", async () => {
  const bodies: any[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    bodies.push({ auth: (init.headers as Record<string, string>).authorization, body: JSON.parse(String(init.body)) });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  try {
    const env = { EXPO_PUBLIC_HRVST_URL: "https://hrvst.example" };
    await trackHrvst("cid-token", "screen.view", { route: "home", email: "x@y.z", user_id: "u1", Bad: 1 }, env, new Date(0));
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].auth, "Bearer cid-token");
    assert.equal(bodies[0].body.app, "fabric");
    const [event] = bodies[0].body.events;
    assert.equal(event.name, "screen.view");
    assert.deepEqual(event.props, { route: "home" });
    const many: Record<string, number> = {};
    for (let i = 0; i < 20; i += 1) many[`p_${i}`] = i;
    await trackHrvst("cid-token", "feature.use", many, env);
    assert.equal(Object.keys(bodies[1].body.events[0].props).length, 8);
    await trackHrvst("cid-token", "Not Valid", {}, env);
    await trackHrvst("cid-token", "ok", {}, {});
    assert.equal(bodies.length, 2);
  } finally {
    globalThis.fetch = orig;
  }
});

test("app.open carries the platform HRVST's catalog requires, and a random event id", async () => {
  const bodies: any[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  try {
    await enableHrvst("cid-token", { EXPO_PUBLIC_HRVST_URL: "https://hrvst.example" }, "ios");
    const [event] = bodies[1].events;
    assert.equal(event.name, "app.open");
    assert.deepEqual(event.props, { platform: "ios", os: "ios" });
    assert.match(event.eid, /^[A-Za-z0-9_-]{20}$/);
    assert.notEqual(openEvent("android").eid, openEvent("android").eid);
    assert.deepEqual(openEvent("android").props, { platform: "android", os: "android" });
    assert.deepEqual(openEvent("windows").props, { platform: "web", os: "other" });
  } finally {
    globalThis.fetch = orig;
  }
});
