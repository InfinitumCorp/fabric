// Two first-time sign-ins for the same new address, racing: the second must not take over the first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRelay } from '../server/relay.js';
import { signIn, client } from './phone-helpers.js';
import { generateUserIdentity, generateSigningKey, ownershipProof } from '../shared/crypto.js';
import { signDeviceList, newDeviceId, nextDeviceList } from '../shared/devices.js';

test('register: two new accounts racing for one address, only one gets it', async (t) => {
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {} });
  t.after(() => relay.close());
  for (let round = 0; round < 3; round++) {
    const handle = `@race${round}x.veil`;
    const rs = await Promise.allSettled([signIn(relay.port, handle), signIn(relay.port, handle)]);
    for (const r of rs) if (r.status === 'fulfilled') t.after(() => r.value.ws.close());
    const won = rs.filter((r) => r.status === 'fulfilled');
    assert.equal(won.length, 1, rs.map((r) => r.reason?.message || 'registered').join(' / '));
    assert.match(rs.find((r) => r.status === 'rejected').reason.message, /handle taken/);
  }
});

test('update_devices: an older list that finishes checking last does not replace a newer one', async (t) => {
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {} });
  t.after(() => relay.close());
  const acct = await generateSigningKey();
  const dev = { id: newDeviceId(), keys: await generateUserIdentity() };
  const entry = (d) => ({ id: d.id, name: 'test', dh: d.keys.dh.publicJwk, sig: d.keys.sig.publicJwk, addedAt: 1 });
  const handle = '@listrace.veil';
  const v1 = await signDeviceList(acct.privateJwk, { handle, version: 1, account: acct.publicJwk, devices: [entry(dev)] });
  const c = client(relay.port);
  t.after(() => c.ws.close());
  const hello = await c.next((m) => m.type === 'hello');
  c.send({ type: 'register', handle, deviceId: dev.id, list: v1, proof: await ownershipProof(dev.keys.dh.privateJwk, hello.relayKey, hello.nonce) });
  assert.equal((await c.next((m) => m.type === 'registered' || m.type === 'error')).type, 'registered');
  const extra = { id: newDeviceId(), keys: await generateUserIdentity() };
  const v2 = await signDeviceList(acct.privateJwk, nextDeviceList(v1.payload, { add: [entry(extra)] }));
  const v3 = await signDeviceList(acct.privateJwk, nextDeviceList(v2.payload, { remove: [extra.id] }));
  await Promise.allSettled([c.ask({ type: 'update_devices', list: v3 }, 'devices_updated'), c.ask({ type: 'update_devices', list: v2 }, 'devices_updated')]);
  const relist = client(relay.port);
  t.after(() => relist.ws.close());
  await relist.next((m) => m.type === 'hello');
  const dir = await relist.ask({ type: 'lookup', handle }, 'directory');
  assert.equal(dir.list.payload.version, 3, 'the removed device stays removed');
});

test('a socket that signs in again as another device gives up the first; consent repeats add no ledger rows', async (t) => {
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {} });
  t.after(() => relay.close());
  const acct = await generateSigningKey();
  const devs = await Promise.all([0, 1].map(async () => ({ id: newDeviceId(), keys: await generateUserIdentity() })));
  const entry = (d) => ({ id: d.id, name: 'test', dh: d.keys.dh.publicJwk, sig: d.keys.sig.publicJwk, addedAt: 1 });
  const handle = '@twodev.veil';
  const v1 = await signDeviceList(acct.privateJwk, { handle, version: 1, account: acct.publicJwk, devices: devs.map(entry) });
  const register = async (c, d) => {
    const hello = c.hello ??= await c.next((m) => m.type === 'hello');
    c.send({ type: 'register', handle, deviceId: d.id, list: v1, proof: await ownershipProof(d.keys.dh.privateJwk, hello.relayKey, hello.nonce) });
    assert.equal((await c.next((m) => m.type === 'registered' || m.type === 'error')).type, 'registered');
  };
  const a = client(relay.port);
  t.after(() => a.ws.terminate());
  await register(a, devs[0]);
  await register(a, devs[1]); // the same socket, now as the second device
  let closed = null;
  a.ws.on('close', (code) => { closed = code; });
  const b = client(relay.port);
  t.after(() => b.ws.terminate());
  await register(b, devs[0]); // the first device signs in for real elsewhere
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(closed, null, 'the socket that moved on to the second device is not kicked');

  const ledger = async () => (await (await fetch(`http://127.0.0.1:${relay.port}/api/ledger`)).json()).length;
  b.send({ type: 'consent', consent: { usage: true } });
  await new Promise((r) => setTimeout(r, 100));
  const n = await ledger();
  for (let i = 0; i < 5; i++) b.send({ type: 'consent', consent: { usage: true } });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await ledger(), n, 'an unchanged choice is not written again');
  b.send({ type: 'consent', consent: { usage: false } });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(await ledger(), n + 1);
});

test('upload_prekeys: a device removed while its prekeys were being checked keeps none', async (t) => {
  const { generateSignedPreKey, generateOneTimePreKeys, publicPreKeys } = await import('../shared/ratchet.js');
  const { deviceAddr } = await import('../shared/devices.js');
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {} });
  t.after(() => relay.close());
  for (let round = 0; round < 3; round++) {
    const acct = await generateSigningKey();
    const devs = await Promise.all([0, 1].map(async () => ({ id: newDeviceId(), keys: await generateUserIdentity() })));
    const entry = (d) => ({ id: d.id, name: 'test', dh: d.keys.dh.publicJwk, sig: d.keys.sig.publicJwk, addedAt: 1 });
    const handle = `@prerace${round}.veil`;
    const v1 = await signDeviceList(acct.privateJwk, { handle, version: 1, account: acct.publicJwk, devices: devs.map(entry) });
    const socks = [];
    for (const d of devs) {
      const c = client(relay.port);
      t.after(() => c.ws.terminate());
      const hello = await c.next((m) => m.type === 'hello');
      c.send({ type: 'register', handle, deviceId: d.id, list: v1, proof: await ownershipProof(d.keys.dh.privateJwk, hello.relayKey, hello.nonce) });
      assert.equal((await c.next((m) => m.type === 'registered' || m.type === 'error')).type, 'registered');
      socks.push(c);
    }
    const [a, b] = socks;
    const spk = await generateSignedPreKey(devs[1].keys.sig.privateJwk, 1);
    const up = publicPreKeys(spk, await generateOneTimePreKeys(1, 3));
    const v2 = await signDeviceList(acct.privateJwk, nextDeviceList(v1.payload, { remove: [devs[1].id] }));
    b.send({ type: 'upload_prekeys', ...up }); // still checking its signatures when...
    await a.ask({ type: 'update_devices', list: v2 }, 'devices_updated'); // ...the account removes it
    await new Promise((r) => setTimeout(r, 150));
    const addr = deviceAddr(handle, devs[1].id);
    assert.equal(relay.store.getSpk(addr), null, `round ${round}: no signed prekey kept for the removed device`);
  }
});
