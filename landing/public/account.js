/*
 * FABRIC plan and billing (web). Plans come from the Infinitum revenue API (<meta name="revenue-url">).
 * The page never holds a Stripe key: it sends the signed-in person's Cumulus ID access token (from the
 * Cumulus://ID account bar) and navigates to the Checkout or portal URL the revenue API returns.
 * Stripe comes back here with ?billing=success or ?billing=cancelled.
 */
(() => {
  const DEFAULT = "https://infinitum-revenue.infinitumcorp.workers.dev";
  const meta = ((document.querySelector('meta[name="revenue-url"]') || {}).content || "").trim();
  const BASE = (/^https:\/\//.test(meta) ? meta : DEFAULT).replace(/\/+$/, "");
  const BUSINESS = "fabric_business";
  const $ = (id) => document.getElementById(id);
  const returnUrl = () => `${location.origin}${location.pathname}`;
  const token = () => (window.CumulusBar && window.CumulusBar.token()) || null;
  let plans = [];
  let busy = false;
  // load() runs at start and again when the account bar signs in; only the newest run may paint,
  // or a slower signed-out run would overwrite the plan with "could not be loaded"
  let loads = 0;

  const show = (el, text) => { el.textContent = text || ""; el.hidden = !text; };
  const price = (p) => p.priceCents === 0 ? "Free"
    : `$${p.priceCents % 100 ? (p.priceCents / 100).toFixed(2) : p.priceCents / 100} / ${p.interval}${p.perSeat ? " per seat" : ""}`;

  async function call(method, path, body) {
    const headers = { Accept: "application/json" };
    if (path !== "/v1/catalog") headers.Authorization = `Bearer ${token() || ""}`;
    if (body) headers["Content-Type"] = "application/json";
    // a request that hangs must fail (as the app's do after 20 s), not leave the button busy for good
    const signal = typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined;
    let res;
    try {
      res = await fetch(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal });
    } catch { throw new Error("Billing is not available right now."); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((data.error && data.error.message) || `Billing request failed (${res.status})`);
    return data;
  }

  function renderPlans(current) {
    $("plans").replaceChildren(...plans.map((p) => {
      const li = document.createElement("li");
      const name = document.createElement("span");
      name.textContent = p.name;
      if (current && current.plan === p.id) {
        const tag = document.createElement("span");
        tag.className = "current";
        tag.textContent = "Current";
        name.append(tag);
      }
      const cost = document.createElement("span");
      cost.className = "muted";
      cost.textContent = price(p);
      li.append(name, cost);
      return li;
    }));
  }

  async function load() {
    const run = ++loads;
    show($("error"), "");
    try {
      const c = await call("GET", "/v1/catalog");
      if (run !== loads) return;
      // as the apps do (app/src/core/revenue.ts fabricPlans): a plan without an id or name, with a price
      // that isn't whole non-negative cents or an interval other than month/year is left out (it would
      // read "$NaN / undefined"), and one entry per id
      const seen = new Set();
      plans = (Array.isArray(c.plans) ? c.plans : []).filter((p) => {
        if (!p || typeof p !== "object" || p.product !== "fabric" || p.channel === "contract") return false;
        if (typeof p.id !== "string" || !p.id || typeof p.name !== "string" || seen.has(p.id)) return false;
        if (!Number.isInteger(p.priceCents) || p.priceCents < 0 || (p.interval !== "month" && p.interval !== "year")) return false;
        seen.add(p.id);
        return true;
      });
    } catch { if (run !== loads) return; show($("error"), "Plans could not be loaded."); }
    let current = null;
    if (token()) {
      try {
        const e = await call("GET", "/v1/me/entitlements");
        if (run !== loads) return;
        current = (e.products || []).find((p) => p.product === "fabric") || null;
      } catch (err) { if (run !== loads) return; show($("error"), err.message); }
    }
    const name = current && ((plans.find((p) => p.id === current.plan) || {}).name || current.plan);
    $("current").textContent = !token() ? "Sign in with your Cumulus://ID to see your plan and upgrade."
      : current ? `Current plan: ${name} · ${current.status}${current.seats > 1 ? ` · ${current.seats} seats` : ""}`
      : "Your plan could not be loaded.";
    $("upgrade").hidden = !token() || !!(current && current.plan === BUSINESS);
    $("portal").hidden = !token();
    renderPlans(current);
  }

  async function go(button, label, getUrl) {
    if (busy) return;
    busy = true;
    const text = button.textContent;
    button.disabled = true;
    button.textContent = label;
    show($("error"), "");
    try {
      const url = await getUrl();
      // only a web address leaves this page: a javascript: or other URL from the API is refused
      if (typeof url !== "string" || !/^https:\/\/[^\s/]/i.test(url)) throw new Error("Billing is not available right now.");
      location.assign(url);
    } catch (err) {
      show($("error"), err.message || "Billing is not available right now.");
      button.disabled = false;
      button.textContent = text;
      busy = false;
    }
  }

  $("upgrade-form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    const f = ev.currentTarget;
    const seats = Math.min(Math.max(Math.floor(Number(f.seats.value)) || 1, 1), 10000);
    const org = f.org.value.trim().slice(0, 200);
    go($("upgrade-btn"), "Opening checkout…", async () => {
      await call("POST", "/v1/me/org", org ? { kind: "business", name: org } : { kind: "business" });
      return (await call("POST", "/v1/subscriptions/checkout", { planId: BUSINESS, quantity: seats, returnUrl: returnUrl() })).url;
    });
  });
  $("portal").addEventListener("click", () =>
    go($("portal"), "Opening…", async () => (await call("POST", "/v1/billing/portal", { returnUrl: returnUrl() })).url));

  const result = new URLSearchParams(location.search).get("billing");
  show($("notice"), result === "success" ? "Payment complete. Your plan is active."
    : result === "cancelled" ? "Checkout cancelled. No charge was made." : "");
  if (result) history.replaceState(null, "", location.pathname);

  window.addEventListener("cumulus-id", () => load());
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", load); else load();
})();
