// Starts the official HRVST collector (public/hrvst-usage.js) once the relay names a server.
// track() sends nothing until the person turns the switch on. enable() runs only from that click.

export async function mountHrvst() {
  const host = document.getElementById('hrvst-share');
  const note = document.getElementById('hrvst-note');
  if (!host) return;
  let cfg = { enabled: false };
  try { cfg = await (await fetch('/api/hrvst')).json(); } catch { /* relay answered nothing */ }
  if (!cfg.enabled || !globalThis.HRVSTUsage) {
    if (note) note.textContent = 'This relay has no HRVST server configured, so usage sharing stays off.';
    return;
  }
  const usage = globalThis.HRVSTUsage.init({
    app: cfg.app,
    appName: cfg.appName,
    endpoint: cfg.endpoint,
    token: () => globalThis.CumulusID?.token?.() || null,
  });
  usage.renderToggle(host);
  globalThis.fabricHrvst = usage;
  if (note && cfg.silo) {
    note.replaceChildren();
    const a = document.createElement('a');
    a.href = cfg.silo;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = 'Open your HRVST silo';
    note.append(a);
  }
  usage.track('app.open');
}
