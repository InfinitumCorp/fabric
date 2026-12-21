// Direct coverage for server/simulcast.js edge cases (descriptor forms, wraparound, immediate switch).
import test from 'node:test';
import assert from 'node:assert/strict';
import { RIDS, rank, isQuality, parseVp8, pickLayer, qualityFor, createLayerForwarder } from '../server/simulcast.js';

test('rank / isQuality / RIDS', () => {
  assert.deepEqual(RIDS, ['l', 'm', 'h']);
  assert.deepEqual(['l', 'm', 'h', ''].map(rank), [0, 1, 2, 2]);
  assert.equal(isQuality('m'), true);
  assert.equal(isQuality(''), false);
  assert.equal(isQuality('x'), false);
});

test('parseVp8: null on empty/short input, 7-bit pid, TL0, T/K byte', () => {
  assert.equal(parseVp8(null), null);
  assert.equal(parseVp8(Buffer.alloc(0)), null);
  assert.equal(parseVp8(Buffer.from([0x80])), null, 'X set but no extension byte');
  assert.equal(parseVp8(Buffer.from([0x80, 0x80])), null, 'I set but no picture id');
  assert.equal(parseVp8(Buffer.from([0x80, 0x80, 0x80])), null, '15-bit pid truncated');
  assert.equal(parseVp8(Buffer.from([0x80, 0x40])), null, 'L set but no TL0');

  // X, I (7-bit pid 0x45), L (tl0 9), T (one byte), then a keyframe header byte (P bit 0)
  const d = parseVp8(Buffer.from([0x90, 0xf0, 0x45, 0x09, 0x00, 0x00]));
  assert.equal(d.pidBits, 7);
  assert.equal(d.pid, 0x45);
  assert.equal(d.pidAt, 2);
  assert.equal(d.tl0, 9);
  assert.equal(d.tl0At, 3);
  assert.equal(d.headerLen, 5);
  assert.equal(d.keyframe, true);

  // payload ends at the descriptor: no keyframe verdict possible
  assert.equal(parseVp8(Buffer.from([0x90, 0x80, 0x01])).keyframe, false);
  // inter frame (P bit 1)
  assert.equal(parseVp8(Buffer.from([0x10, 0x01])).keyframe, false);
});

test('pickLayer / qualityFor edges', () => {
  assert.equal(pickLayer(['h'], 'l'), 'h');
  assert.equal(pickLayer(['h', 'l'], undefined), 'h', 'default want is h');
  const input = ['h', 'l'];
  pickLayer(input, 'm');
  assert.deepEqual(input, ['h', 'l'], 'input is not mutated');
  assert.equal(qualityFor(3, 1), 'h');
  assert.equal(qualityFor(1, 3), 'm');
  assert.equal(qualityFor(0, 10), 'h');
});

const pkt = (pid, key, { tl0 } = {}) => {
  const hasTl0 = tl0 !== undefined;
  return Buffer.from([0x90, 0x80 | (hasTl0 ? 0x40 : 0), 0x80 | (pid >> 8), pid & 0xff, ...(hasTl0 ? [tl0] : []), key ? 0x00 : 0x01]);
};

test('forwarder: first target is immediate; same target is a no-op; drops other layers', () => {
  const f = createLayerForwarder();
  assert.equal(f.target('h'), true);
  assert.equal(f.current, 'h');
  assert.equal(f.target('h'), false);
  assert.equal(f.packet('l', pkt(1, true)), null);
  const r = f.packet('h', pkt(100, false));
  assert.equal(r.switched, true, 'first packet reports the switch');
  assert.equal(f.packet('h', pkt(101, false)).switched, false);
});

test('forwarder: switch waits for a keyframe; pid and tl0 stay continuous across wrap', () => {
  const f = createLayerForwarder();
  f.target('h');
  f.packet('h', pkt(0x7ffe, false, { tl0: 254 }));
  const last = f.packet('h', pkt(0x7fff, false, { tl0: 255 }));
  assert.equal(parseVp8(last.payload).pid, 0x7fff);

  assert.equal(f.target('l'), true);
  assert.equal(f.pending, 'l');
  assert.equal(f.packet('l', pkt(500, false, { tl0: 7 })), null, 'delta frame of new layer is dropped');
  assert.equal(parseVp8(f.packet('h', pkt(0, false, { tl0: 0 })).payload).pid, 0, 'old layer continues');

  const sw = f.packet('l', pkt(900, true, { tl0: 40 }));
  assert.equal(sw.switched, true);
  assert.equal(f.current, 'l');
  const d = parseVp8(sw.payload);
  assert.equal(d.pid, 1, 'wraps past 0x7fff to 0, then continues at 1');
  assert.equal(d.tl0, 1);
  assert.equal(f.packet('h', pkt(5, true)), null, 'old layer now dropped');
});

test('forwarder: immediate switch skips the keyframe wait; retargeting current clears pending', () => {
  const f = createLayerForwarder();
  f.target('h');
  f.packet('h', pkt(10, false));
  assert.equal(f.target('m', { immediate: true }), true);
  assert.equal(f.current, 'm');
  assert.equal(f.pending, null);
  f.target('l');
  assert.equal(f.pending, 'l');
  assert.equal(f.target('m'), false);
  assert.equal(f.pending, null);
});

test('forwarder: payloads without picture id pass through unchanged', () => {
  const f = createLayerForwarder();
  f.target('');
  const p = Buffer.from([0x10, 0x00, 0xaa]);
  const r = f.packet('', p);
  assert.equal(r.payload, p);
  assert.equal(f.packet('', Buffer.alloc(0)).payload.length, 0);
});
