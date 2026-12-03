// Store launch rules: in-app account deletion, a privacy link, and the public deletion page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('the web client has Delete account and a privacy policy link in Settings', () => {
  const html = read('public/index.html');
  assert.match(html, /id="acct-delete"/);
  assert.match(html, /href="https:\/\/infinitumcorporation\.ai\/privacy-policy"/);
  const js = read('public/app.js');
  assert.match(js, /https:\/\/infinitumfabric\.app\/account\/delete/);
  assert.match(js, /vault\.destroy\(\)/);
});

test('the public deletion page exists for Google Play and says how to delete', () => {
  const page = read('landing/public/account/delete.html');
  assert.match(page, /Delete account/);
  assert.match(page, /Cumulus ID/);
  assert.doesNotMatch(page, /<script/i);
});
