// FabriC++ group sender-key distribution (fabric-sender-dist-512-v1).
//
// A member hands its current sender chain key (shared/sender-keys.js) to each other member by
// sealing a small JSON payload to that member's public bundle with shared/e2e512.js. The packet is
// signed with the sender's Ed448 key, and bound to the group and epoch through the context string,
// so a packet for one group or epoch cannot be replayed into another.
//
// The server relays these packets and sees only ciphertext. Private keys never leave the device.
// This module is stateless: it returns packets and receiver states, and stores nothing.

import { sealPacket, openPacket } from './e2e512.js';
import { createReceiverState, SENDER_SUITE } from './sender-keys.js';

export const DIST_SUITE = 'fabric-sender-dist-512-v1';
const enc = new TextEncoder();
const dec = new TextDecoder();
const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function contextFor(groupId, epoch) {
  return `${DIST_SUITE}|group:${groupId}|epoch:${epoch}`;
}

function toHex(bytes) {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

function fromHex(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) {
    throw new Error('sender-dist: malformed key encoding');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function checkIds(groupId, senderId, epoch) {
  if (!ID_RE.test(String(groupId)) || !ID_RE.test(String(senderId))) {
    throw new Error('sender-dist: group and sender ids must be short ASCII tokens');
  }
  if (!Number.isInteger(epoch) || epoch < 0) throw new Error('sender-dist: epoch must be a non-negative integer');
}

/**
 * Seal this member's chain key for one recipient. Returns the packet bytes for the relay.
 * `recipients` is a map of recipient id to that member's public bundle (from the key directory).
 */
export function sealSenderKeyFor({ sender, recipient, groupId, senderId, epoch, chainKey, index = 0 }) {
  checkIds(groupId, senderId, epoch);
  if (!(chainKey instanceof Uint8Array) || chainKey.length !== 64) throw new Error('sender-dist: chain key must be 64 bytes');
  if (!Number.isInteger(index) || index < 0) throw new Error('sender-dist: index must be a non-negative integer');
  const payload = enc.encode(JSON.stringify({
    suite: SENDER_SUITE,
    groupId,
    senderId,
    epoch,
    index,
    chainKey: toHex(chainKey),
  }));
  return sealPacket({
    plaintext: payload,
    sender,
    recipient,
    context: contextFor(groupId, epoch),
  });
}

/**
 * Seal the chain key for every recipient. The result maps recipient id to packet bytes.
 * Pass `recipients` as an object: { [recipientId]: publicBundle }.
 */
export function distributeSenderKey({ sender, recipients, groupId, senderId, epoch, chainKey, index = 0 }) {
  const out = {};
  for (const [id, bundle] of Object.entries(recipients)) {
    out[id] = sealSenderKeyFor({ sender, recipient: bundle, groupId, senderId, epoch, chainKey, index });
  }
  return out;
}

/**
 * Open a distribution packet with the recipient's own identity. `expectedSenderEd448` is the
 * sender's Ed448 public key from the key directory; `groupId` and `epoch` are what the recipient
 * expects. Returns a receiver state for shared/sender-keys.js. Throws on any mismatch.
 */
export function openSenderKey({ packet, recipientIdentity, expectedSenderEd448, groupId, senderId, epoch }) {
  checkIds(groupId, senderId, epoch);
  const plain = openPacket({
    packet,
    recipient: recipientIdentity,
    expectedSender: expectedSenderEd448,
    context: contextFor(groupId, epoch),
  });
  let msg;
  try {
    msg = JSON.parse(dec.decode(plain));
  } catch {
    throw new Error('sender-dist: payload is not valid');
  }
  if (msg.suite !== SENDER_SUITE || msg.groupId !== groupId || msg.senderId !== senderId || msg.epoch !== epoch) {
    throw new Error('sender-dist: payload does not match the expected group, sender or epoch');
  }
  return createReceiverState({
    groupId,
    senderId,
    epoch,
    chainKey: fromHex(msg.chainKey),
    index: msg.index,
  });
}
