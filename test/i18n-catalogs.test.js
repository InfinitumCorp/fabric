import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { check } from '../tools/i18n-catalogs.mjs';
import catalogs from '../public/i18n/catalogs.js';
import { LOCALES } from '../public/i18n/i18n.js';

const read = (f) => JSON.parse(readFileSync(new URL(`../public/i18n/locales/${f}`, import.meta.url), 'utf8'));
const en = read('en.json');
const { keep, extra } = read('i18n.config.json');

test('catalogs.js is built from the locale files (run node tools/i18n-catalogs.mjs)', () => {
  assert.deepEqual(catalogs.en, en);
  for (const code of Object.keys(catalogs).filter((c) => c !== 'en')) assert.deepEqual(catalogs[code], read(`${code}.json`), code);
});

test('short words the extractor skips (message status) are in en.json', () => {
  for (const k of extra) assert.equal(en[k], k, k);
});

test('every shipped language: all strings, placeholders and brand names kept', () => {
  const shipped = new Set(LOCALES.map((l) => l.code));
  for (const [code, cat] of Object.entries(catalogs)) {
    assert.ok(shipped.has(code), `${code} is not in LOCALES`);
    if (code !== 'en') assert.deepEqual(check(en, cat, keep), [], code);
  }
});

test('the checker catches a dropped key, a lost placeholder, a translated brand name and an extra key', () => {
  const src = { 'Send': 'Send', '{0} found': '{0} found', 'Open FabriC++': 'Open FabriC++' };
  assert.deepEqual(check(src, { 'Send': 'Senden', '{0} found': '{0} gefunden', 'Open FabriC++': 'FabriC++ öffnen' }, ['FabriC++']), []);
  const bad = check(src, { '{0} found': 'gefunden', 'Open FabriC++': 'Fabric öffnen', 'Hi': 'Hallo' }, ['FabriC++']);
  assert.equal(bad.length, 4);
  assert.match(bad.join('\n'), /missing: "Send"/);
  assert.match(bad.join('\n'), /placeholders differ/);
  assert.match(bad.join('\n'), /"FabriC\+\+" changed/);
  assert.match(bad.join('\n'), /extra: "Hi"/);
});
