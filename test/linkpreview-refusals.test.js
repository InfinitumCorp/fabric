import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchPreview } from '../server/linkpreview.js';

const pub = async () => [{ address: '93.184.216.34' }];
const page = (over = {}) => async () => ({ ok: true, status: 200, text: async () => '<title>T</title>', ...over });
const never = async () => { throw new Error('should not fetch'); };
const refuses = (url, opts, status, re) =>
  assert.rejects(fetchPreview(url, opts), (e) => e.status === status && re.test(e.message), url);

test('fetchPreview: malformed, credentialed and local-name links are refused before any lookup', async () => {
  const opts = { lookupImpl: never, fetchImpl: never };
  await refuses('not a url', opts, 400, /not a web address/);
  await refuses('https://user:pw@example.com/', opts, 400, /https only/);
  await refuses('https://user@example.com/', opts, 400, /https only/);
  for (const h of ['localhost', 'LOCALHOST.', 'printer.local', 'db.internal', 'a.localhost', 'bad_host.example'])
    await refuses(`https://${h}/`, opts, 400, /not previewed/);
});

test('fetchPreview: one private answer among public ones, an empty answer, or a failed lookup refuses', async () => {
  await refuses('https://mix.example/', { lookupImpl: async () => [{ address: '93.184.216.34' }, { address: '10.0.0.5' }], fetchImpl: never }, 400, /not previewed/);
  await refuses('https://none.example/', { lookupImpl: async () => [], fetchImpl: never }, 400, /not previewed/);
  await refuses('https://nx.example/', { lookupImpl: async () => { throw new Error('ENOTFOUND'); }, fetchImpl: never }, 400, /not previewed/);
});

test('fetchPreview: redirects, error statuses, transport failures and title-less pages map to distinct errors', async () => {
  const lookupImpl = pub;
  await refuses('https://a.example/', { lookupImpl, fetchImpl: page({ status: 302, ok: false }) }, 400, /Redirects/);
  await refuses('https://a.example/', { lookupImpl, fetchImpl: page({ status: 404, ok: false }) }, 502, /did not answer/);
  await refuses('https://a.example/', { lookupImpl, fetchImpl: never }, 502, /did not answer/);
  await refuses('https://a.example/', { lookupImpl, fetchImpl: page({ text: async () => '<p>no title</p>' }) }, 422, /no title/);
});

test('fetchPreview: redirect mode is manual and the request is pinned and bounded', async () => {
  let seen;
  await fetchPreview('https://a.example/x', { lookupImpl: pub, fetchImpl: async (u, o) => { seen = o; return page()(); } });
  assert.equal(seen.redirect, 'manual');
  assert.equal(seen.address, '93.184.216.34');
  assert.ok(seen.signal instanceof AbortSignal);
});
