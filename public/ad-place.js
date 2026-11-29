// Tells a native shell where a WhatsApp-style ad may sit. Status and public channels only.
// 1:1 chats, private groups and private channels never ask for one. Browsers and desktop have
// no AdMob SDK, so this is a no-op there.

export function setFabricAdPlace(place) {
  const ok = place === 'status' || place === 'channel';
  try { globalThis.FabricShell?.setAdPlace?.(ok ? place : ''); } catch { /* not the Android shell */ }
}
