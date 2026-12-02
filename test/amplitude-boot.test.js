// public/amplitude-boot.js: starts analytics only on a clean URL, and never on this machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../public/amplitude-boot.js', import.meta.url), 'utf8');

function boot(href) {
  const u = new URL(href);
  const started = [];
  const timers = [];
  vm.runInNewContext(src, {
    location: { hostname: u.hostname, hash: u.hash, search: u.search },
    URLSearchParams,
    setTimeout: (f) => timers.push(f),
    initInfinitumAmplitude: (key) => started.push(key),
  });
  return { started, timers };
}

test('amplitude boot: a clean public URL starts it with the public key', () => {
  const { started } = boot('https://relay.infinitumfabric.app/?profile=ana4phk');
  assert.equal(started.length, 1);
  assert.match(started[0], /^[0-9a-f]{32}$/);
});

test('amplitude boot: waits while the URL carries a sign-in secret', () => {
  const { started, timers } = boot('https://relay.infinitumfabric.app/#cid_token=secret');
  assert.equal(started.length, 0);
  assert.equal(timers.length, 1, 'tries again once the page has cleaned its URL');
  assert.equal(boot('https://relay.infinitumfabric.app/?code=abc').started.length, 0);
});

test('amplitude boot: never on a relay on this machine', () => {
  for (const href of ['http://localhost:8787/', 'http://127.0.0.1:8795/', 'http://fabric.localhost/', 'http://[::1]:8787/']) {
    const { started, timers } = boot(href);
    assert.deepEqual([started.length, timers.length], [0, 0], href);
  }
});
