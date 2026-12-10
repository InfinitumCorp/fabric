import { test } from "node:test";
import assert from "node:assert/strict";
import { createRevenueClient, formatUsd, PaymentsDisabledError } from "./revenue.ts";

function fakeFetch(routes: Record<string, unknown>, calls: string[]): typeof fetch {
  return (async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${new URL(url).pathname}${new URL(url).search}`;
    calls.push(key);
    assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer t1");
    if (!(key in routes)) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify(routes[key]), { status: 200 });
  }) as typeof fetch;
}

test("reads the FABRIC plan, consents, withdraws and reads real earnings", async () => {
  const calls: string[] = [];
  const rc = createRevenueClient({
    baseUrl: "http://rev.test", token: async () => "t1", paymentsEnabled: false,
    fetch: fakeFetch({
      "GET /v1/me/entitlements": { orgId: "o1", credits_cents: 0, products: [
        { product: "scalus", plan: "scalus_free", status: "free", seats: 1, features: [] },
        { product: "fabric", plan: "fabric_personal", status: "free", seats: 1, features: [] }] },
      "POST /v1/consents": { id: "cns_1" },
      "DELETE /v1/consents/fabric?purpose=data_licensing": { withdrawn: 1, delisted: 2 },
      "GET /v1/earnings": { availableCents: 0, pendingCents: 0 },
    }, calls),
  });
  assert.deepEqual(await rc.fabricPlan(), { plan: "fabric_personal", status: "free", seats: 1, features: [] });
  await rc.grantDataConsent();
  assert.deepEqual(await rc.withdrawDataConsent(), { withdrawn: 1, delisted: 2 });
  assert.deepEqual(await rc.earnings(), { availableCents: 0, pendingCents: 0 });
  assert.equal(formatUsd(0), "$0.00");
  assert.equal(formatUsd(7000), "$70.00");
  assert.deepEqual(calls, ["GET /v1/me/entitlements", "POST /v1/consents", "DELETE /v1/consents/fabric?purpose=data_licensing", "GET /v1/earnings"]);
});

test("checkout and payouts make no request while payments are off", async () => {
  const calls: string[] = [];
  const rc = createRevenueClient({ baseUrl: "http://rev.test", token: async () => "t1", paymentsEnabled: false, fetch: fakeFetch({}, calls) });
  await assert.rejects(rc.startCheckout(), PaymentsDisabledError);
  await assert.rejects(rc.requestPayout(), PaymentsDisabledError);
  assert.deepEqual(calls, []);
});

test("a missing FABRIC entitlement is an error, not a guessed plan", async () => {
  const rc = createRevenueClient({ baseUrl: "http://rev.test", token: async () => "t1", paymentsEnabled: false,
    fetch: fakeFetch({ "GET /v1/me/entitlements": { products: [] } }, []) });
  await assert.rejects(rc.fabricPlan(), /no_fabric_entitlement/);
});

test("a hung billing host times out; a body without products is no entitlement, not a TypeError", async () => {
  const hang = createRevenueClient({
    baseUrl: "http://rev.test", token: async () => "t1", paymentsEnabled: false, timeoutMs: 50,
    fetch: ((_u: string, init?: RequestInit) => new Promise((_r, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("aborted"))))) as typeof fetch,
  });
  await assert.rejects(hang.earnings(), /revenue_timeout/);
  const empty = createRevenueClient({
    baseUrl: "http://rev.test", token: async () => "t1", paymentsEnabled: false,
    fetch: (async () => new Response("null", { status: 200 })) as typeof fetch,
  });
  await assert.rejects(empty.fabricPlan(), /no_fabric_entitlement/);
});

test("fabric plan: an unknown plan id is no entitlement; malformed fields are cleaned", async () => {
  const rc = (products: unknown) => createRevenueClient({
    baseUrl: "http://rev.test", token: async () => "t1", paymentsEnabled: false,
    fetch: (async () => new Response(JSON.stringify({ products }), { status: 200 })) as typeof fetch,
  });
  await assert.rejects(rc([{ product: "fabric", plan: { id: 1 } }]).fabricPlan(), /no_fabric_entitlement/);
  assert.deepEqual(
    await rc([{ product: "fabric", plan: "fabric_business", status: 7, seats: 2.5, features: ["a", 1] }]).fabricPlan(),
    { plan: "fabric_business", status: "", seats: 1, features: ["a"] },
  );
});

test("earnings that aren't whole, non-negative cents are an error; withdraw counts are cleaned", async () => {
  for (const bad of [{ availableCents: "70", pendingCents: 0 }, { availableCents: 1.5, pendingCents: 0 }, { availableCents: -1, pendingCents: 0 }, { availableCents: 0 }, null]) {
    const rc = createRevenueClient({ baseUrl: "http://rev.test", token: async () => "t1", paymentsEnabled: false, fetch: fakeFetch({ "GET /v1/earnings": bad }, []) });
    await assert.rejects(rc.earnings(), /bad_earnings/, JSON.stringify(bad));
  }
  const rc = createRevenueClient({
    baseUrl: "http://rev.test", token: async () => "t1", paymentsEnabled: false,
    fetch: fakeFetch({ "GET /v1/earnings": { availableCents: 7000, pendingCents: 5, extra: "x" }, "DELETE /v1/consents/fabric?purpose=data_licensing": { withdrawn: "2", delisted: 3 } }, []),
  });
  assert.deepEqual(await rc.earnings(), { availableCents: 7000, pendingCents: 5 });
  assert.deepEqual(await rc.withdrawDataConsent(), { withdrawn: 0, delisted: 3 });
});
