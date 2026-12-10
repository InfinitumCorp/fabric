export class PaymentsDisabledError extends Error {
  constructor() { super("payments_disabled"); }
}

type Opts = { baseUrl: string; token: () => Promise<string>; fetch: typeof fetch; paymentsEnabled: boolean; timeoutMs?: number };

export const REVENUE_TIMEOUT_MS = 20_000;
type Plan = { plan: "fabric_personal" | "fabric_business"; status: string; seats: number; features: string[] };

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const count = (v: unknown): number => (isCount(v) ? v : 0);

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
      // only the two FABRIC plans; other fields shown as text are cleaned rather than passed through
      if (!f || (f.plan !== "fabric_personal" && f.plan !== "fabric_business")) throw new Error("no_fabric_entitlement");
      return {
        plan: f.plan,
        status: typeof f.status === "string" ? f.status : "",
        seats: Number.isInteger(f.seats) && f.seats > 0 ? f.seats : 1,
        features: Array.isArray(f.features) ? f.features.filter((x): x is string => typeof x === "string") : [],
      };
    },
    async grantDataConsent(): Promise<void> {
      await call("POST", "/v1/consents", { product: "fabric", purpose: "data_licensing" });
    },
    async withdrawDataConsent(): Promise<{ withdrawn: number; delisted: number }> {
      const r = await call<{ withdrawn?: unknown; delisted?: unknown } | null>("DELETE", "/v1/consents/fabric?purpose=data_licensing");
      return { withdrawn: count(r?.withdrawn), delisted: count(r?.delisted) };
    },
    async earnings(): Promise<{ availableCents: number; pendingCents: number }> {
      // money is shown as is: an answer that isn't whole, non-negative cents is an error, not "$NaN"
      const r = await call<{ availableCents?: unknown; pendingCents?: unknown } | null>("GET", "/v1/earnings");
      const availableCents = r?.availableCents;
      const pendingCents = r?.pendingCents;
      if (!isCount(availableCents) || !isCount(pendingCents)) throw new Error("bad_earnings");
      return { availableCents, pendingCents };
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
