// The Android shell's native ad follows the same rule as sponsored posts: plan first, then place.
import test from 'node:test';
import assert from 'node:assert/strict';

test('shell ads: none until the plan allows them; Status and public channels only', async () => {
  const calls = [];
  globalThis.FabricShell = { setAdPlace: (p) => calls.push(p) };
  const { setFabricAdPlace, setFabricAdsAllowed } = await import('../public/ad-place.js');
  setFabricAdPlace('channel');
  assert.deepEqual(calls, ['']); // plan not known yet
  setFabricAdsAllowed(true);
  assert.equal(calls.at(-1), 'channel'); // the open place is re-applied once ads are allowed
  setFabricAdPlace('chat');
  assert.equal(calls.at(-1), '');
  setFabricAdPlace('status');
  assert.equal(calls.at(-1), 'status');
  setFabricAdsAllowed(false); // became Plus while on Status
  assert.equal(calls.at(-1), '');
  setFabricAdPlace('channel');
  assert.equal(calls.at(-1), '');
  delete globalThis.FabricShell;
  setFabricAdPlace('status'); // a browser: nothing to call, nothing thrown
});
