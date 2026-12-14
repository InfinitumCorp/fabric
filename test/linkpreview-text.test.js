import { test } from 'node:test';
import assert from 'node:assert/strict';
import { textOf, decodeEntities, fetchPreview } from '../server/linkpreview.js';

test('link preview text: character references are decoded, controls dropped', () => {
  assert.equal(decodeEntities('Tom &amp; Jerry &#39;s &#x2014; &quot;hi&quot; &lt;b&gt;'), 'Tom & Jerry \'s — "hi" <b>');
  assert.equal(decodeEntities('a&#0;b&#x1b;c&#x9f;d&#xD800;e&#x110000;f'), 'abcdef');
  assert.equal(decodeEntities('&unknown; &amp'), '&unknown; &amp', 'unknown or unterminated references stay');
  assert.equal(textOf('<title>Fish &amp;amp; Chips</title>').title, 'Fish &amp; Chips', 'decoded once only');
});

test('link preview text: apostrophes in double-quoted content are kept whole', () => {
  const r = textOf(`<meta name="description" content="Bob's page, it's great"><title>Bob's</title>`);
  assert.deepEqual(r, { title: "Bob's", description: "Bob's page, it's great" });
  assert.equal(textOf(`<meta property='og:title' content='Say "hi"'>`).title, 'Say "hi"');
});

test('link preview text: attributes in any order, og tags win, later description not lost', () => {
  const html = `<head><title>Plain title</title>
    <meta content="Social title &ndash; X" property="og:title">
    <meta content="Plain description" name="description">
    <meta property="og:description" content="Social description"></head>`;
  assert.deepEqual(textOf(html), { title: 'Social title – X', description: 'Social description' });
  assert.deepEqual(textOf('<title>T</title><meta name=description content=unquoted>'), { title: 'T', description: 'unquoted' });
  assert.deepEqual(textOf('<meta name="og:title" content="">'), { title: '', description: '' }, 'empty content ignored');
});

test('link preview text: a ">" inside a quoted value does not end the tag', () => {
  assert.deepEqual(
    textOf(`<title>T</title><meta name="description" content="Home > Products > Tea">`),
    { title: 'T', description: 'Home > Products > Tea' },
  );
  assert.equal(textOf(`<meta content = 'a -> b' property='og:title' />`).title, 'a -> b');
  assert.equal(textOf(`<meta data-rule="a>b" name="description" content="after">`).description, 'after');
  assert.equal(textOf(`<meta name=description content=5'>tail">`).description, '5', 'a stray quote in an unquoted value opens nothing');
  assert.equal(textOf(`<meta name="description" content="kept" data-x="never closed>`).description, 'kept');
  assert.equal(
    textOf(`<meta data-x="never closed><meta name="description" content="next tag">`).description,
    'next tag',
  );
});

test('link preview text: lengths are capped and whitespace collapsed', () => {
  const r = textOf(`<title>  ${'a'.repeat(300)}  </title><meta name="description" content="${'line\n'.repeat(200)}">`);
  assert.equal(r.title.length, 140);
  assert.equal(r.description.length, 280);
  assert.ok(!/\n/.test(r.description));
});

test('fetchPreview returns decoded text end to end', async () => {
  const card = await fetchPreview('https://example.com/', {
    lookupImpl: async () => [{ address: '93.184.216.34' }],
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '<meta content="Ben &amp; Jerry&#8217;s" property="og:title"><meta name="description" content="Ice cream">' }),
  });
  assert.deepEqual(card, { title: 'Ben & Jerry’s', description: 'Ice cream', site: 'example.com' });
});

test('link preview text: a hostile page is parsed quickly', () => {
  const fill = (s) => s.repeat(Math.ceil(65536 / s.length)).slice(0, 65536);
  const pages = {
    'unclosed titles': fill('<title'),
    'unclosed titles with a space': fill('<title '),
    'unclosed meta tags': fill('<meta '),
    'very long attribute names': fill(`<meta ${'a'.repeat(1990)}>`),
    'unclosed quotes': fill('<meta a="'),
    'unclosed quotes around ">"': fill('<meta a=">'),
    'one long unclosed quote': `<meta a="${fill('>')}`,
  };
  for (const [name, html] of Object.entries(pages)) {
    const start = performance.now();
    assert.deepEqual(textOf(html), { title: '', description: '' }, name);
    const ms = performance.now() - start;
    assert.ok(ms < 300, `${name} took ${ms.toFixed(0)} ms`);
  }
  assert.deepEqual(
    textOf('<title data-x="1">T</title><meta data-a="x<y" name="description"content="a <b c">'),
    { title: 'T', description: 'a <b c' },
    'ordinary markup still reads',
  );
});
