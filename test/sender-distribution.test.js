// FabriC++ sender-key distribution (fabric-sender-dist-512-v1): chain keys sealed per recipient.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateIdentity, publicBundle } from '../shared/e2e512.js';
import { distributeSenderKey, openSenderKey } from '../shared/sender-distribution.js';
import {
  createSenderState, encryptGroupMessage, decryptGroupMessage, newChainKey,
} from '../shared/sender-keys.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

function setup() {
  const alice = generateIdentity();
  const bob = generateIdentity();
  const carol = generateIdentity();
  const directory = {
    bob: publicBundle(bob),
    carol: publicBundle(carol),
  };
  return { alice, bob, carol, directory };
}

test('a recipient opens the distributed chain key and reads the sender messages', () => {
  const { alice, bob, directory } = setup();
  const sender = createSenderState({ groupId: 'g1', senderId: 'alice', epoch: 0 });
  const packets = distributeSenderKey({
    sender: alice, recipients: { bob: directory.bob }, groupId: 'g1', senderId: 'alice',
    epoch: 0, chainKey: sender.chainKey,
  });
  const recv = openSenderKey({
    packet: packets.bob, recipientIdentity: bob, expectedSenderEd448: alice.ed448.publicKey,
    groupId: 'g1', senderId: 'alice', epoch: 0,
  });
  const { envelope } = encryptGroupMessage(sender, enc.encode('hello group'));
  assert.equal(dec.decode(decryptGroupMessage(recv, envelope, 0).plaintext), 'hello group');
});

test('the relay sees only ciphertext: the chain key bytes never appear in a packet', () => {
  const { alice, directory } = setup();
  const chainKey = newChainKey();
  const packets = distributeSenderKey({
    sender: alice, recipients: directory, groupId: 'g1', senderId: 'alice', epoch: 0, chainKey,
  });
  const hex = Array.from(chainKey.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
  for (const packet of Object.values(packets)) {
    assert.equal(Buffer.from(packet).toString('hex').includes(hex), false);
  }
});

test('a wrong recipient cannot open a packet addressed to someone else', () => {
  const { alice, bob, carol, directory } = setup();
  const packets = distributeSenderKey({
    sender: alice, recipients: { bob: directory.bob }, groupId: 'g1', senderId: 'alice',
    epoch: 0, chainKey: newChainKey(),
  });
  assert.throws(() => openSenderKey({
    packet: packets.bob, recipientIdentity: carol, expectedSenderEd448: alice.ed448.publicKey,
    groupId: 'g1', senderId: 'alice', epoch: 0,
  }));
});

test('tampering with a distribution packet fails', () => {
  const { alice, bob, directory } = setup();
  const packets = distributeSenderKey({
    sender: alice, recipients: { bob: directory.bob }, groupId: 'g1', senderId: 'alice',
    epoch: 0, chainKey: newChainKey(),
  });
  for (const pos of [0, 100, packets.bob.length - 1, packets.bob.length - 60]) {
    const bad = packets.bob.slice();
    bad[pos] ^= 0x01;
    assert.throws(() => openSenderKey({
      packet: bad, recipientIdentity: bob, expectedSenderEd448: alice.ed448.publicKey,
      groupId: 'g1', senderId: 'alice', epoch: 0,
    }));
  }
});

test('a packet cannot be replayed into another group or epoch', () => {
  const { alice, bob, directory } = setup();
  const packets = distributeSenderKey({
    sender: alice, recipients: { bob: directory.bob }, groupId: 'g1', senderId: 'alice',
    epoch: 0, chainKey: newChainKey(),
  });
  const base = { packet: packets.bob, recipientIdentity: bob, expectedSenderEd448: alice.ed448.publicKey, senderId: 'alice' };
  assert.throws(() => openSenderKey({ ...base, groupId: 'g2', epoch: 0 }));
  assert.throws(() => openSenderKey({ ...base, groupId: 'g1', epoch: 1 }));
});

test('a packet from a different sender key is refused', () => {
  const { alice, bob, carol, directory } = setup();
  const packets = distributeSenderKey({
    sender: alice, recipients: { bob: directory.bob }, groupId: 'g1', senderId: 'alice',
    epoch: 0, chainKey: newChainKey(),
  });
  assert.throws(() => openSenderKey({
    packet: packets.bob, recipientIdentity: bob, expectedSenderEd448: carol.ed448.publicKey,
    groupId: 'g1', senderId: 'alice', epoch: 0,
  }), /sender key does not match/);
});

test('key rotation: a new epoch gives a fresh chain key that the old one cannot read', () => {
  const { alice, bob, directory } = setup();
  const old = newChainKey();
  const fresh = newChainKey();
  const oldPackets = distributeSenderKey({
    sender: alice, recipients: { bob: directory.bob }, groupId: 'g1', senderId: 'alice', epoch: 0, chainKey: old,
  });
  const newPackets = distributeSenderKey({
    sender: alice, recipients: { bob: directory.bob }, groupId: 'g1', senderId: 'alice', epoch: 1, chainKey: fresh,
  });
  const oldRecv = openSenderKey({
    packet: oldPackets.bob, recipientIdentity: bob, expectedSenderEd448: alice.ed448.publicKey,
    groupId: 'g1', senderId: 'alice', epoch: 0,
  });
  const newRecv = openSenderKey({
    packet: newPackets.bob, recipientIdentity: bob, expectedSenderEd448: alice.ed448.publicKey,
    groupId: 'g1', senderId: 'alice', epoch: 1,
  });
  const next = createSenderState({ groupId: 'g1', senderId: 'alice', epoch: 1, chainKey: fresh });
  const { envelope } = encryptGroupMessage(next, enc.encode('after rotation'));
  assert.equal(dec.decode(decryptGroupMessage(newRecv, envelope, 0).plaintext), 'after rotation');
  assert.throws(() => decryptGroupMessage(oldRecv, envelope, 0));
});

test('inputs are validated before sealing', () => {
  const { alice, directory } = setup();
  assert.throws(() => distributeSenderKey({
    sender: alice, recipients: directory, groupId: 'bad id!', senderId: 'alice', epoch: 0, chainKey: newChainKey(),
  }), /short ASCII tokens/);
  assert.throws(() => distributeSenderKey({
    sender: alice, recipients: directory, groupId: 'g1', senderId: 'alice', epoch: 0, chainKey: new Uint8Array(32),
  }), /64 bytes/);
  assert.throws(() => distributeSenderKey({
    sender: alice, recipients: directory, groupId: 'g1', senderId: 'alice', epoch: -1, chainKey: newChainKey(),
  }), /epoch/);
});
