import test from 'node:test';
import assert from 'node:assert/strict';
import { Vault, memoryBackend, PBKDF2_ITERATIONS } from '../shared/vault.js';
import {
  generateUserIdentity, publicIdentity, ecdh, signBytes, verifyBytes, generateIdentity,
} from '../shared/crypto.js';
import { SessionManager, emptyStore } from '../shared/session.js';

const FAST = { iterations: 1000 }; // tests only; real vaults use PBKDF2_ITERATIONS
const STATE = { handle: '@alice.veil', threads: { '@bob.veil': [{ text: 'the launch code is 0600' }] } };

async function sameKeys(jwkIdentity, vaultIdentity) {
  // the non-extractable keys must behave exactly like the originals
  const peer = await generateIdentity();
  assert.deepEqual(await ecdh(vaultIdentity.dh.privateKey, peer.publicJwk), await ecdh(jwkIdentity.dh.privateJwk, peer.publicJwk));
  const msg = new TextEncoder().encode('check');
  assert.ok(await verifyBytes(jwkIdentity.sig.publicJwk, await signBytes(vaultIdentity.sig.privateKey, msg), msg));
}

/** Everything in the backend that is not a CryptoKey, as text. */
const dump = (backend) => JSON.stringify([...backend.map.entries()].filter(([, v]) => !(v instanceof CryptoKey)));

test('device mode: keys come back non-extractable and still work', async () => {
  const backend = memoryBackend();
  const jwks = await generateUserIdentity();
  const created = await new Vault(backend, FAST).create({ identity: jwks, state: STATE });
  await sameKeys(jwks, created);

  const { identity, state } = await new Vault(backend, FAST).unlock();
  assert.deepEqual(state, STATE);
  for (const part of ['dh', 'sig']) {
    assert.equal(identity[part].privateKey.extractable, false);
    await assert.rejects(crypto.subtle.exportKey('jwk', identity[part].privateKey));
  }
  await sameKeys(jwks, identity);
  assert.equal(backend.map.get('deviceKey').extractable, false);
});

test('nothing sensitive is stored in the clear', async () => {
  const backend = memoryBackend();
  const jwks = await generateUserIdentity();
  await new Vault(backend, FAST).create({ identity: jwks, state: STATE });
  const text = dump(backend);
  assert.ok(!text.includes('launch code'));
  assert.ok(!text.includes(jwks.dh.privateJwk.d));
  assert.ok(!text.includes(jwks.sig.privateJwk.d));
  assert.ok(text.includes(jwks.dh.publicJwk.x), 'public keys are fine to keep readable');
});

test('passphrase mode: locked without it, wrong one refused, right one opens', async () => {
  const backend = memoryBackend();
  await new Vault(backend, FAST).create({ identity: await generateUserIdentity(), state: STATE, passphrase: 'correct horse battery' });
  assert.equal(backend.map.get('deviceKey'), undefined, 'no device key to steal');
  const v = new Vault(backend, FAST);
  await assert.rejects(v.unlock(), (e) => e.code === 'locked');
  await assert.rejects(v.unlock('wrong horse battery'), (e) => e.code === 'bad-passphrase');
  assert.equal(v.unlocked, false);
  assert.deepEqual((await v.unlock('correct horse battery')).state, STATE);
});

test('set, change and remove a passphrase without losing keys or data', async () => {
  const backend = memoryBackend();
  const jwks = await generateUserIdentity();
  const v = new Vault(backend, FAST);
  await v.create({ identity: jwks, state: STATE });

  await v.setPassphrase('first passphrase');
  assert.equal((await v.meta()).mode, 'passphrase');
  assert.equal(backend.map.get('deviceKey'), undefined);
  await assert.rejects(new Vault(backend, FAST).unlock(), (e) => e.code === 'locked');
  let r = await new Vault(backend, FAST).unlock('first passphrase');
  await sameKeys(jwks, r.identity);
  assert.deepEqual(r.state, STATE);

  // changing needs the current passphrase; a failed attempt changes nothing
  await assert.rejects(v.setPassphrase('second passphrase', 'not it at all'), (e) => e.code === 'bad-passphrase');
  await new Vault(backend, FAST).unlock('first passphrase');
  await v.setPassphrase('second passphrase', 'first passphrase');
  await assert.rejects(new Vault(backend, FAST).unlock('first passphrase'), (e) => e.code === 'bad-passphrase');
  r = await new Vault(backend, FAST).unlock('second passphrase');
  await sameKeys(jwks, r.identity);

  await v.setPassphrase(null, 'second passphrase');
  assert.equal((await v.meta()).mode, 'device');
  r = await new Vault(backend, FAST).unlock();
  await sameKeys(jwks, r.identity);
  assert.deepEqual(r.state, STATE);
});

test('short passphrases are refused', async () => {
  await assert.rejects(
    new Vault(memoryBackend(), FAST).create({ identity: await generateUserIdentity(), state: {}, passphrase: 'short' }),
    (e) => e.code === 'weak',
  );
});

test('tampered or swapped blobs do not open', async () => {
  const backend = memoryBackend();
  await new Vault(backend, FAST).create({ identity: await generateUserIdentity(), state: STATE });
  const original = structuredClone(backend.map.get('identity'));

  // swap the DH and signing blobs: AAD labels make each blob valid only in its own slot
  backend.map.set('identity', { dh: { ...original.dh, wrapped: original.sig.wrapped }, sig: { ...original.sig, wrapped: original.dh.wrapped } });
  await assert.rejects(new Vault(backend, FAST).unlock());
  backend.map.set('identity', original);

  const st = structuredClone(backend.map.get('state'));
  const body = Buffer.from(st.env.slice(st.env.indexOf('.') + 1), 'base64url');
  body[body.length >> 1] ^= 1; // one bit inside the sealed state
  backend.map.set('state', { ...st, env: st.env.slice(0, st.env.indexOf('.') + 1) + body.toString('base64url') });
  await assert.rejects(new Vault(backend, FAST).unlock());
});

const LEGACY_STATE = 'FABRIC/vault/v1/state';
/** Rewrite the stored state as the pre-fabric-enc-v2 AES-GCM blob that older vaults hold. */
async function asLegacy(backend, vault, state) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(LEGACY_STATE) },
    vault.sk, new TextEncoder().encode(JSON.stringify(state)),
  );
  backend.map.set('state', { iv: Buffer.from(iv).toString('base64'), ct: Buffer.from(ct).toString('base64') });
  backend.map.delete('stateMaster');
}

test('state is fabric-enc-v2 on disk and the 512-bit master is wrapped under the storage key', async () => {
  const backend = memoryBackend();
  await new Vault(backend, FAST).create({ identity: await generateUserIdentity(), state: STATE });
  const rec = backend.map.get('state');
  assert.equal(rec.f, 'fabric-enc-v2');
  assert.ok(rec.env.startsWith('fabric-enc-v2.'));
  assert.ok(backend.map.get('stateMaster').ct, 'master is stored as a sealed blob');
  assert.ok(!dump(backend).includes('0600'), 'no plaintext in the store');
});

test('a legacy AES-GCM state migrates to fabric-enc-v2 on unlock and keeps its data', async () => {
  const backend = memoryBackend();
  const v = new Vault(backend, FAST);
  await v.create({ identity: await generateUserIdentity(), state: STATE });
  await asLegacy(backend, v, STATE);
  assert.equal(backend.map.get('state').f, undefined);

  const opened = await new Vault(backend, FAST).unlock();
  assert.deepEqual(opened.state, STATE);
  assert.equal(backend.map.get('state').f, 'fabric-enc-v2', 'rewritten in the new format');
  assert.ok(backend.map.get('stateMaster'), 'a master now exists');
  assert.deepEqual((await new Vault(backend, FAST).unlock()).state, STATE, 'and it opens again');
});

test('a state master from another vault does not open this one', async () => {
  const a = memoryBackend();
  const b = memoryBackend();
  await new Vault(a, FAST).create({ identity: await generateUserIdentity(), state: { who: 'a' } });
  await new Vault(b, FAST).create({ identity: await generateUserIdentity(), state: { who: 'b' } });
  a.map.set('stateMaster', b.map.get('stateMaster'));
  await assert.rejects(new Vault(a, FAST).unlock());
});

test('every save seals the state under fresh cascade nonces', async () => {
  const backend = memoryBackend();
  const v = new Vault(backend, FAST);
  await v.create({ identity: await generateUserIdentity(), state: { n: 0 } });
  const seen = new Set();
  for (let i = 0; i < 40; i++) {
    await v.save({ n: 0 }); // identical plaintext each time
    const body = JSON.parse(Buffer.from(backend.map.get('state').env.split('.')[1], 'base64url').toString('utf8'));
    seen.add(body.n1);
    seen.add(body.n2);
  }
  assert.equal(seen.size, 80);
});

test('saves are serialized, coalesced, and only resolve once the newest is written', async () => {
  const backend = memoryBackend();
  const v = new Vault(backend, FAST);
  await v.create({ identity: await generateUserIdentity(), state: { n: 0 } });
  const writes = [];
  const put = backend.putMany;
  backend.putMany = async (o) => { writes.push(o); return put(o); };

  const saves = [1, 2, 3, 4, 5].map((n) => v.save({ n }));
  await saves[0]; // resolves only when the newest snapshot is on disk
  assert.equal((await new Vault(backend, FAST).unlock()).state.n, 5);
  await Promise.all(saves);
  assert.ok(writes.length <= 2, `coalesced into ${writes.length} writes`);

  v.lock();
  await assert.rejects(v.save({ n: 6 }), (e) => e.code === 'locked');
});

test('a vault identity (non-extractable) runs X3DH + ratchet sessions', async () => {
  const backend = memoryBackend();
  const bobJwks = await generateUserIdentity();
  const bob = await new Vault(backend, FAST).create({ identity: bobJwks, state: {} });
  const alice = await generateUserIdentity();
  const mb = new SessionManager({ handle: '@bob.veil', deviceId: 'bbbbbbbbbbbbbbbb', identity: bob, store: emptyStore(), fetchBundle: async () => {} });
  const pub = await mb.maintainPreKeys(0);
  const ma = new SessionManager({
    handle: '@alice.veil', deviceId: 'aaaaaaaaaaaaaaaa', identity: alice, store: emptyStore(),
    fetchBundle: async () => ({ identity: publicIdentity(bobJwks), spk: pub.spk, opk: pub.opks[0] }),
  });
  const env = await ma.encrypt('@bob.veil#bbbbbbbbbbbbbbbb', { text: 'hi' });
  assert.equal((await mb.decrypt(env, publicIdentity(alice))).text, 'hi');
  const back = await mb.encrypt('@alice.veil#aaaaaaaaaaaaaaaa', { text: 'hello' });
  assert.equal((await ma.decrypt(back, publicIdentity(bobJwks))).text, 'hello');
});

test('real vaults use 600,000 PBKDF2 iterations', async () => {
  const backend = memoryBackend();
  await new Vault(backend).create({ identity: await generateUserIdentity(), state: {}, passphrase: 'a real passphrase' });
  assert.equal(PBKDF2_ITERATIONS, 600_000);
  assert.equal((await new Vault(backend).meta()).kdf.iterations, 600_000);
  await new Vault(backend).unlock('a real passphrase');
});
