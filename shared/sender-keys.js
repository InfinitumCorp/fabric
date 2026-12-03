// FabriC++ group sender keys (fabric-sender-512-v1).
//
// Each group member has a sender chain per epoch. The chain starts from a random 64-byte chain key
// that the member distributes to the other members (sealed per recipient with shared/e2e512.js).
// Every message advances the chain: the message key is HKDF-SHA-512 over the chain key and the
// message index, and the next chain key is HKDF-SHA-512 over the chain key alone. Each message is
// then sealed with the fabric-enc-v2 cascade (shared/enc512.js) under that 512-bit message key.
//
// Membership changes start a new epoch: every remaining member generates a fresh chain key, so a
// removed member, who never receives the new keys, cannot read later messages.
//
// This module is stateless apart from the state objects it returns. It never stores keys.

import { hkdfSha512, randomBytes } from './noble.js';
import { seal, open, generateMasterKey, MASTER_KEY_BYTES } from './enc512.js';

export const SENDER_SUITE = 'fabric-sender-512-v1';
const enc = new TextEncoder();
const MAX_SKIP = 1000; // out-of-order messages a receiver will derive keys for
const MSG_INFO = enc.encode(`${SENDER_SUITE}|message`);
const CHAIN_INFO = enc.encode(`${SENDER_SUITE}|chain`);
const SALT = enc.encode(`${SENDER_SUITE}|salt`);

function indexBytes(index) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(index));
  return b;
}

function checkChainKey(chainKey) {
  if (!(chainKey instanceof Uint8Array) || chainKey.length !== MASTER_KEY_BYTES) {
    throw new Error('sender-keys: chain key must be 64 bytes');
  }
  return chainKey;
}

/** A fresh random chain key for one member in one epoch. */
export function newChainKey() {
  return generateMasterKey();
}

/** Message key and next chain key for one step of a chain. */
export function stepChain(chainKey, index) {
  checkChainKey(chainKey);
  const messageKey = hkdfSha512(chainKey, SALT, concatInfo(MSG_INFO, indexBytes(index)), MASTER_KEY_BYTES);
  const nextChainKey = hkdfSha512(chainKey, SALT, CHAIN_INFO, MASTER_KEY_BYTES);
  return { messageKey, nextChainKey };
}

function concatInfo(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function labelFor({ groupId, senderId, epoch, index }) {
  return `group:${groupId}|sender:${senderId}|epoch:${epoch}|n:${index}`;
}

function checkIds({ groupId, senderId, epoch }) {
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(String(groupId)) || !/^[A-Za-z0-9._:-]{1,128}$/.test(String(senderId))) {
    throw new Error('sender-keys: group and sender ids must be short ASCII tokens');
  }
  if (!Number.isInteger(epoch) || epoch < 0) throw new Error('sender-keys: epoch must be a non-negative integer');
}

/** Sender state for this device's own chain in one group and epoch. */
export function createSenderState({ groupId, senderId, epoch, chainKey = newChainKey() }) {
  checkIds({ groupId, senderId, epoch });
  checkChainKey(chainKey);
  return { groupId, senderId, epoch, index: 0, chainKey };
}

/** Encrypt one group message. Returns the envelope bytes and the new sender state. */
export function encryptGroupMessage(state, plaintext) {
  if (!(plaintext instanceof Uint8Array)) throw new TypeError('sender-keys: plaintext must be bytes');
  const { messageKey, nextChainKey } = stepChain(state.chainKey, state.index);
  const label = labelFor({ ...state, index: state.index });
  const envelope = seal(messageKey, label, plaintext);
  return {
    envelope,
    state: { ...state, index: state.index + 1, chainKey: nextChainKey },
  };
}

/**
 * Receiver view of one sender's chain. `chainKey` and `index` come from the sender's distribution
 * message (the chain key at the index it is sent at, normally 0).
 */
export function createReceiverState({ groupId, senderId, epoch, chainKey, index = 0 }) {
  checkIds({ groupId, senderId, epoch });
  checkChainKey(chainKey);
  return { groupId, senderId, epoch, index, chainKey };
}

/**
 * Decrypt one group message at `index`. Advances the receiver state; skipped indexes stay
 * derivable, up to MAX_SKIP ahead. Throws on tampering, a wrong epoch, or a wrong group or sender.
 */
export function decryptGroupMessage(state, envelope, index) {
  if (!Number.isInteger(index) || index < 0) throw new Error('sender-keys: index must be a non-negative integer');
  if (index < state.index) throw new Error('sender-keys: message index already consumed');
  if (index - state.index > MAX_SKIP) throw new Error('sender-keys: too many skipped messages');
  let chainKey = state.chainKey;
  let messageKey = null;
  for (let i = state.index; i <= index; i++) {
    const step = stepChain(chainKey, i);
    if (i === index) messageKey = step.messageKey;
    chainKey = step.nextChainKey;
  }
  const label = labelFor({ ...state, index });
  const plaintext = open(messageKey, label, envelope);
  return { plaintext, state: { ...state, index: index + 1, chainKey } };
}
