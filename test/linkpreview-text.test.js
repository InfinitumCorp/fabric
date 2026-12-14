import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { textOf, decodeEntities, decodePage, fetchPreview, pinnedRequest } from '../server/linkpreview.js';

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

// windows-1251 puts А…я at 0xC0…0xFF
const cp1251 = (s) => Buffer.from([...s].map((c) => {
  const n = c.codePointAt(0);
  return n >= 0x410 && n <= 0x44f ? n - 0x350 : n;
}));

test('link preview text: the page charset comes from the header or the page itself', () => {
  const page = '<title>Привет</title>';
  const has = (bytes, type) => assert.equal(textOf(decodePage(bytes, type)).title, 'Привет', String(type));
  has(cp1251(page), 'text/html; charset=windows-1251');
  has(cp1251(page), 'text/html; Charset="CP1251"');
  has(cp1251(`<meta charset="windows-1251">${page}`), 'text/html');
  has(cp1251(`<meta content='text/html; charset=windows-1251' http-equiv="Content-Type">${page}`));
  has(Buffer.from(`<meta charset="windows-1251">${page}`), 'text/html; charset=utf-8'); // header wins over meta
  has(Buffer.from(`﻿${page}`), 'text/html; charset=windows-1251'); // byte order mark wins over both
  has(Buffer.from(page), 'text/html; charset=no-such-charset');
  has(Buffer.from(`<meta charset="nonsense">${page}`));
  has(Buffer.from(`<meta charset="utf-16">${page}`));
  has(Buffer.from(`<meta name="description" content="charset=windows-1251">${page}`));
});

test('link preview text: a windows-1251 page fetched over the wire reads correctly', async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=windows-1251' });
    res.end(cp1251('<title>Новости</title><meta name="description" content="Свежие">'));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => server.close());
  const local = new URL(`http://127.0.0.1:${server.address().port}/`);
  const preview = await fetchPreview('https://news.example/', {
    lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: () => pinnedRequest(local, { address: '127.0.0.1', allowHttp: true }),
  });
  assert.deepEqual(preview, { title: 'Новости', description: 'Свежие', site: 'news.example' });
});
