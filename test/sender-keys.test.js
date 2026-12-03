// FabriC++ group sender keys (fabric-sender-512-v1). HKDF-SHA-512 chains, fabric-enc-v2 sealing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SENDER_SUITE, createSenderState, createReceiverState, encryptGroupMessage, decryptGroupMessage,
  newChainKey, stepChain,
} from '../shared/sender-keys.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

test('suite id and chain steps are deterministic and advance the key', () => {
  assert.equal(SENDER_SUITE, 'fabric-sender-512-v1');
  const ck = newChainKey();
  const a = stepChain(ck, 0);
  const b = stepChain(ck, 0);
  assert.deepEqual(a.messageKey, b.messageKey);
  assert.equal(a.messageKey.length, 64);
  assert.notDeepEqual(stepChain(ck, 1).messageKey, a.messageKey);
  assert.notDeepEqual(a.nextChainKey, ck);
});

test('round trip in order for one sender', () => {
  const sender = createSenderState({ groupId: 'g1', senderId: 'alice', epoch: 0 });
  const recv = createReceiverState({ groupId: 'g1', senderId: 'alice', epoch: 0, chainKey: sender.chainKey });
  let s = sender;
  let r = recv;
  for (const text of ['one', 'two', 'three']) {
    const out = encryptGroupMessage(s, enc.encode(text));
    s = out.state;
    const got = decryptGroupMessage(r, out.envelope, out.state.index - 1);
    r = got.state;
    assert.equal(dec.decode(got.plaintext), text);
  }
  assert.equal(s.index, 3);
});

test('out-of-order delivery works within the skip window', () => {
  const sender = createSenderState({ groupId: 'g1', senderId: 'alice', epoch: 0 });
  const e0 = encryptGroupMessage(sender, enc.encode('zero'));
  const e1 = encryptGroupMessage(e0.state, enc.encode('one'));
  const recv = createReceiverState({ groupId: 'g1', senderId: 'alice', epoch: 0, chainKey: sender.chainKey });
  const second = decryptGroupMessage(recv, e1.envelope, 1);
  assert.equal(dec.decode(second.plaintext), 'one');
  assert.throws(() => decryptGroupMessage(second.state, e0.envelope, 0), /already consumed/);
});

test('a tampered envelope fails authentication', () => {
  const sender = createSenderState({ groupId: 'g1', senderId: 'alice', epoch: 0 });
  const { envelope } = encryptGroupMessage(sender, enc.encode('hello'));
  const recv = createReceiverState({ groupId: 'g1', senderId: 'alice', epoch: 0, chainKey: sender.chainKey });
  for (const pos of [0, 10, envelope.length - 1]) {
    const bad = envelope.slice();
    bad[pos] ^= 0x01;
    assert.throws(() => decryptGroupMessage(recv, bad, 0));
  }
});

test('the wrong epoch or sender cannot decrypt', () => {
  const sender = createSenderState({ groupId: 'g1', senderId: 'alice', epoch: 0 });
  const { envelope } = encryptGroupMessage(sender, enc.encode('secret'));
  const wrongEpoch = createReceiverState({ groupId: 'g1', senderId: 'alice', epoch: 1, chainKey: sender.chainKey });
  assert.throws(() => decryptGroupMessage(wrongEpoch, envelope, 0));
  const wrongSender = createReceiverState({ groupId: 'g1', senderId: 'mallory', epoch: 0, chainKey: sender.chainKey });
  assert.throws(() => decryptGroupMessage(wrongSender, envelope, 0));
});

test('a removed member cannot read messages from the next epoch', () => {
  // Epoch 0: alice distributes her chain to bob and carol.
  const alice0 = createSenderState({ groupId: 'g1', senderId: 'alice', epoch: 0 });
  // Epoch 1 after carol is removed: alice makes a fresh chain for bob only.
  const alice1 = createSenderState({ groupId: 'g1', senderId: 'alice', epoch: 1 });
  const { envelope } = encryptGroupMessage(alice1, enc.encode('after removal'));
  // Carol still holds the epoch 0 chain key only; she cannot derive epoch 1 keys.
  const carol = createReceiverState({ groupId: 'g1', senderId: 'alice', epoch: 0, chainKey: alice0.chainKey });
  assert.throws(() => decryptGroupMessage(carol, envelope, 0));
  // Bob received the epoch 1 chain key and reads it.
  const bob = createReceiverState({ groupId: 'g1', senderId: 'alice', epoch: 1, chainKey: alice1.chainKey });
  assert.equal(dec.decode(decryptGroupMessage(bob, envelope, 0).plaintext), 'after removal');
});

test('input validation refuses malformed ids, chain keys and indexes', () => {
  assert.throws(() => createSenderState({ groupId: 'bad id!', senderId: 'a', epoch: 0 }));
  assert.throws(() => createSenderState({ groupId: 'g', senderId: 'a', epoch: -1 }));
  assert.throws(() => createReceiverState({ groupId: 'g', senderId: 'a', epoch: 0, chainKey: new Uint8Array(32) }));
  const recv = createReceiverState({ groupId: 'g', senderId: 'a', epoch: 0, chainKey: newChainKey() });
  assert.throws(() => decryptGroupMessage(recv, new Uint8Array(10), -1));
  assert.throws(() => decryptGroupMessage(recv, new Uint8Array(10), 5000));
});
