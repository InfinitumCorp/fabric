/*
 * HRVST usage sharing for Infinitum web apps. Copy this file into the app (do not load it from
 * another origin) and add the HRVST origin to the app's CSP connect-src.
 *
 *   const usage = HRVSTUsage.init({
 *     app: "cumulus-notes",                          // the app's id at HRVST
 *     endpoint: "https://hrvst.example/v1/usage",    // this HRVST server
 *     token: () => window.CumulusID.token(),         // the person's Cumulus ID token
 *     lang: "ru",                                    // optional; defaults to the page language
 *   });
 *   usage.renderToggle(document.getElementById("share-usage"));  // the opt-in switch
 *   usage.track("note.create", { words: 120 });                  // does nothing until switched on
 *
 * Rules this script keeps:
 * - Nothing is sent until the person turns sharing on for this app, and only for as long as it stays on.
 *   The server refuses events without that consent as well.
 * - Only an event name and a few small properties are sent. Identity, contact or location keys are
 *   dropped here and again on the server. No IP, device or browser string is stored.
 * - Turning sharing off deletes what HRVST kept for this app.
 * - Call enable() only from the person's own click; renderToggle() does that for you.
 */
(() => {
  const TEXT = {
    en: {
      label: "Share how I use {app} with my HRVST silo",
      hint: "Only which features you use and when, never what you write. It stays yours: you can sell it for credits or turn this off, which deletes it.",
      off: "Sharing is off.",
      on: "Sharing is on.",
      error: "Could not reach HRVST. Try again later.",
    },
    ru: {
      label: "Передавать в моё хранилище HRVST, как я пользуюсь {app}",
      hint: "Только какими функциями и когда вы пользуетесь, но не то, что вы пишете. Данные остаются вашими: их можно продать за кредиты или отключить передачу — тогда они удаляются.",
      off: "Передача выключена.",
      on: "Передача включена.",
      error: "Не удалось связаться с HRVST. Попробуйте позже.",
    },
  };
  const NAME = /^[a-z][a-z0-9_.:-]{0,63}$/;
  const BLOCKED = /(^|_)(email|mail|phone|tel|name|address|ip|lat|lng|lon|geo|location|gps|device|ua|agent|token|password|card|cid|user|uid|id|account|session|cookie)(_|$)/;
  const FLUSH_MS = 15_000;
  const FLUSH_AT = 20;
  const QUEUE_MAX = 200; // while signed out nothing can be sent; keep the newest, not an ever-growing list

  function init(options) {
    const app = String(options.app || "");
    const endpoint = String(options.endpoint || "").replace(/\/+$/, "");
    const token = typeof options.token === "function" ? options.token : () => null;
    const lang = String(options.lang || document.documentElement.lang || "en").toLowerCase().startsWith("ru") ? "ru" : "en";
    const text = (key) => TEXT[lang][key].replace("{app}", options.appName || app);
    let enabled = false;
    let queue = [];
    let timer = null;
    const listeners = new Set();

    async function call(path, body, keepalive) {
      const t = token();
      if (!t) throw new Error("not signed in");
      const res = await fetch(`${endpoint}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${t}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: "omit",
        keepalive: !!keepalive,
      });
      if (!res.ok) throw new Error(`HRVST ${res.status}`);
      return res.json();
    }

    function set(next) {
      enabled = next;
      if (!enabled) queue = [];
      for (const fn of listeners) fn(enabled);
    }

    /** Ask HRVST whether the person has sharing on for this app. */
    async function refresh() {
      const overview = await call("");
      if (!Array.isArray(overview?.consents)) throw new Error("HRVST answer without consents");
      set(overview.consents.some((c) => c?.app === app));
      return enabled;
    }

    function flush(keepalive) {
      clearTimeout(timer);
      timer = null;
      if (!enabled || !queue.length || !token()) return;
      const events = queue.splice(0, 100);
      call("/events", { app, events }, keepalive).catch(() => { /* dropped: usage is best effort */ });
      // more than one batch waiting (it built up while signed out): send the rest later
      if (queue.length && !keepalive) timer = setTimeout(() => flush(false), FLUSH_MS);
    }

    function clean(props) {
      if (!props || typeof props !== "object") return undefined;
      const out = {};
      let n = 0;
      for (const [k, v] of Object.entries(props)) {
        if (n >= 8 || !/^[a-z][a-z0-9_]{0,31}$/.test(k) || BLOCKED.test(k)) continue;
        if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && v.length <= 80)) {
          out[k] = v;
          n++;
        }
      }
      return n ? out : undefined;
    }

    /** Record one action. Does nothing unless the person turned sharing on. */
    function track(name, props) {
      if (!enabled || !NAME.test(String(name))) return;
      const p = clean(props);
      queue.push({ name: String(name), at: new Date().toISOString(), ...(p ? { props: p } : {}) });
      if (queue.length > QUEUE_MAX) queue.splice(0, queue.length - QUEUE_MAX);
      if (queue.length >= FLUSH_AT) flush(false);
      else if (!timer) timer = setTimeout(() => flush(false), FLUSH_MS);
    }

    async function enable() {
      await call("/consents", { app });
      set(true);
    }

    async function disable() {
      queue = [];
      await call(`/consents/${encodeURIComponent(app)}/revoke`, {});
      set(false);
    }

    /** A labelled switch the person flips themselves. Built with textContent only. */
    function renderToggle(host) {
      const box = document.createElement("input");
      box.type = "checkbox";
      const label = document.createElement("label");
      const title = document.createElement("span");
      title.textContent = text("label");
      label.append(box, " ", title);
      const hint = document.createElement("p");
      hint.textContent = text("hint");
      const state = document.createElement("p");
      state.setAttribute("role", "status");
      const show = (on) => { box.checked = on; state.textContent = text(on ? "on" : "off"); };
      listeners.add(show);
      box.addEventListener("change", async () => {
        box.disabled = true;
        try { await (box.checked ? enable() : disable()); } catch { show(enabled); state.textContent = text("error"); }
        box.disabled = false;
      });
      host.replaceChildren(label, hint, state);
      show(enabled);
      refresh().catch(() => {});
      return host;
    }

    window.addEventListener("pagehide", () => flush(true));
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flush(true); });
    refresh().catch(() => {});

    return { track, enable, disable, refresh, renderToggle, isEnabled: () => enabled, onChange: (fn) => listeners.add(fn) };
  }

  window.HRVSTUsage = { init };
})();
