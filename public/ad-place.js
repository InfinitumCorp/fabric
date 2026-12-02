// Tells a native shell where a WhatsApp-style ad may sit. Status and public channels only.
// 1:1 chats, private groups and private channels never ask for one. Browsers and desktop have
// no AdMob SDK, so this is a no-op there. Same rule as the relay's own sponsored posts: no ad
// until the plan is known and includes ads (Plus never sees one), and none on a channel whose
// owner turned ads off.

let place = '';
let allowed = false; // unknown plan: no ads

function apply() {
  const ok = allowed && (place === 'status' || place === 'channel');
  try { globalThis.FabricShell?.setAdPlace?.(ok ? place : ''); } catch { /* not the Android shell */ }
}

export function setFabricAdPlace(next) {
  place = next === 'status' || next === 'channel' ? next : '';
  apply();
}

/** The plan from plus_status: plan.ads is true on plans that show ads. */
export function setFabricAdsAllowed(ok) {
  if (allowed === Boolean(ok)) return;
  allowed = Boolean(ok);
  apply();
}
