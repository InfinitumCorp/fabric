export class PaymentsDisabledError extends Error {
  constructor() { super("payments_disabled"); }
}

type Opts = { baseUrl: string; token: () => Promise<string>; fetch: typeof fetch; paymentsEnabled: boolean; timeoutMs?: number };

export const REVENUE_TIMEOUT_MS = 20_000;
type Plan = { plan: "fabric_personal" | "fabric_business"; status: string; seats: number; features: string[] };

export function formatUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export function createRevenueClient(o: Opts) {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers = { Authorization: `Bearer ${await o.token()}`, "Content-Type": "application/json" };
    // a hung billing host must not leave the caller waiting forever (AbortController: Hermes has no AbortSignal.timeout)
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), o.timeoutMs ?? REVENUE_TIMEOUT_MS);
    try {
      const res = await o.fetch(`${o.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: abort.signal,
      });
      if (!res.ok) throw new Error(`revenue_${res.status}`);
      return (await res.json()) as T;
    } catch (e) {
      if (abort.signal.aborted) throw new Error("revenue_timeout");
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async fabricPlan(): Promise<Plan> {
      const e = await call<{ products: Array<Plan & { product: string }> }>("GET", "/v1/me/entitlements");
      const f = Array.isArray(e?.products) ? e.products.find((p) => p?.product === "fabric") : undefined;
      if (!f) throw new Error("no_fabric_entitlement");
      return { plan: f.plan, status: f.status, seats: f.seats, features: f.features };
    },
    async grantDataConsent(): Promise<void> {
      await call("POST", "/v1/consents", { product: "fabric", purpose: "data_licensing" });
    },
    withdrawDataConsent(): Promise<{ withdrawn: number; delisted: number }> {
      return call("DELETE", "/v1/consents/fabric?purpose=data_licensing");
    },
    earnings(): Promise<{ availableCents: number; pendingCents: number }> {
      return call("GET", "/v1/earnings");
    },
    // Live checkout and payouts are not wired in this plan; both always refuse without a request.
    async startCheckout(): Promise<never> {
      throw new PaymentsDisabledError();
    },
    async requestPayout(): Promise<never> {
      throw new PaymentsDisabledError();
    },
  };
}
