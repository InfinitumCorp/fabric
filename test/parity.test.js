import test from 'node:test';
import assert from 'node:assert/strict';
import { isTtl, ttlLabel } from '../shared/actions.js';
import { locOf } from '../shared/wa.js';
import { previewOf } from '../shared/wa.js';
import {
  liveOpen, slowAllows, cleanSlow, mayRevealPresence, presenceOf, reportOf, numberList, activityLabel, privacyOf,
} from '../shared/parity.js';
import { isPublicAddress, fetchPreview } from '../server/linkpreview.js';

test('disappearing messages include 90 days', () => {
  assert.equal(isTtl(90 * 86400), true);
  assert.equal(ttlLabel(90 * 86400), '90 days');
  assert.equal(isTtl(89 * 86400), false);
});

test('live location stays open only until its time', () => {
  const loc = locOf({ loc: { lat: 1, lon: 2, live: true, until: 5_000 } });
  assert.equal(liveOpen(loc, 4_000), true);
  assert.equal(liveOpen(loc, 5_000), false);
  assert.equal(locOf({ loc: { lat: 1, lon: 2, live: true } }).live, undefined);
});

test('slow mode lets staff through and holds members', () => {
  assert.equal(slowAllows(0, 10_000, 30, false), false);
  assert.equal(slowAllows(0, 30_000, 30, false), true);
  assert.equal(slowAllows(0, 1, 30, true), true);
  assert.equal(cleanSlow(30), 30);
  assert.equal(cleanSlow(99999), null);
});

test('presence follows the privacy setting', () => {
  assert.equal(mayRevealPresence('nobody', 'contact'), false);
  assert.equal(mayRevealPresence('contacts', 'stranger'), false);
  assert.equal(mayRevealPresence('contacts', 'contact'), true);
  assert.equal(mayRevealPresence('everyone', 'stranger'), true);
  assert.equal(privacyOf('nope'), 'contacts');
  assert.deepEqual(presenceOf({ state: 'online', at: 10.2 }), { state: 'online', at: 10 });
  assert.equal(presenceOf({ state: 'away', at: 1 }), null);
});

test('reports and number lists are bounded', () => {
  assert.deepEqual(reportOf({ handle: '@ann.veil', category: 'spam', note: '  ads  ' }), { handle: '@ann.veil', category: 'spam', note: 'ads' });
  assert.equal(reportOf({ handle: '@ann.veil', category: 'nope' }), null);
  assert.deepEqual(numberList('+1 (555) 123-4567, +1 555 123 4567\n+447700900123'), ['+15551234567', '+447700900123']);
  assert.equal(activityLabel('recording'), 'recording a voice message…');
});

test('link cards keep a title and a hostname, not a url', () => {
  assert.deepEqual(previewOf({ title: ' Hello ', site: 'Example.com', description: 'Hi' }), { title: 'Hello', site: 'example.com', description: 'Hi' });
  assert.equal(previewOf({ title: 'x', site: 'bad host' }), null);
});

test('link previews refuse private addresses and non-https', async () => {
  assert.equal(isPublicAddress('8.8.8.8'), true);
  assert.equal(isPublicAddress('127.0.0.1'), false);
  assert.equal(isPublicAddress('10.1.2.3'), false);
  assert.equal(isPublicAddress('192.168.1.1'), false);
  assert.equal(isPublicAddress('169.254.169.254'), false);
  await assert.rejects(fetchPreview('http://example.com/'), /https/);
  await assert.rejects(fetchPreview('https://127.0.0.1/'), /not previewed/);
  await assert.rejects(fetchPreview('https://example.com/', {
    lookupImpl: async () => [{ address: '10.0.0.1' }],
    fetchImpl: async () => { throw new Error('should not fetch'); },
  }), /not previewed/);
  const card = await fetchPreview('https://example.com/a', {
    lookupImpl: async () => [{ address: '93.184.216.34' }],
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '<title>Hello</title><meta name="description" content="World">' }),
  });
  assert.deepEqual(card, { title: 'Hello', description: 'World', site: 'example.com' });
});
