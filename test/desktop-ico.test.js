// The desktop build's own .ico (desktop/tools/ico.js): a valid icon directory of PNGs, made from
// the brand mark by scaling only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { decodePng, encodePng, resize, pngToIco } = require('../desktop/tools/ico.js');
const brand = readFileSync(new URL('../public/brand/icon-512.png', import.meta.url));

test('ico: PNG round trip keeps every pixel', () => {
  const img = decodePng(brand);
  assert.equal(img.width, 512);
  const again = decodePng(encodePng(img));
  assert.ok(again.data.equals(img.data));
});

test('ico: resize keeps a flat colour flat and averages coverage', () => {
  const data = Buffer.alloc(4 * 4 * 4);
  for (let i = 0; i < 16; i++) data.set(i % 2 ? [10, 20, 30, 255] : [10, 20, 30, 0], i * 4);
  const out = resize({ width: 4, height: 4, data }, 2);
  for (let i = 0; i < 4; i++) assert.deepEqual([...out.data.subarray(i * 4, i * 4 + 4)], [10, 20, 30, 128]);
});

test('ico: directory entries point at the PNG for each size', () => {
  const ico = pngToIco(brand, [256, 32, 16]);
  assert.equal(ico.readUInt16LE(2), 1, 'type icon');
  assert.equal(ico.readUInt16LE(4), 3);
  [256, 32, 16].forEach((size, i) => {
    const e = 6 + 16 * i;
    assert.equal(ico[e] || 256, size);
    const img = decodePng(ico.subarray(ico.readUInt32LE(e + 12), ico.readUInt32LE(e + 12) + ico.readUInt32LE(e + 8)));
    assert.equal(img.width, size);
    assert.equal(img.height, size);
  });
  assert.throws(() => pngToIco(brand, [512]), /bad icon size/);
  assert.throws(() => decodePng(Buffer.from('nope')), /not a PNG/);
});
