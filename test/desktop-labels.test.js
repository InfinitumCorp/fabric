import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import labels from '../desktop/labels.js';
import catalogs from '../public/i18n/catalogs.js';

const { LABEL_KEYS, cleanLabels, label } = labels;

test('the shell takes only known, short, plain labels with the same placeholder', () => {
  const got = cleanLabels({
    'Lock now': ' Заблокировать ', '{0} unread': 'Непрочитанных: {0}', 'Quit FabriC++': 'x'.repeat(81),
    'Open FabriC++': '&Open', 'Saved messages': 'a\nb', 'No suggestions': 5, 'Start at login': '{1}',
    'Add to dictionary': '', evil: 'boo', __proto__: { 'Lock now': 'inherited' },
  });
  assert.deepEqual(got, { 'Lock now': 'Заблокировать', '{0} unread': 'Непрочитанных: {0}' });
  assert.deepEqual(cleanLabels(null), {});
  assert.deepEqual(cleanLabels(['Lock now']), {});
  assert.deepEqual(cleanLabels(Object.create({ 'Lock now': 'inherited' })), {});
});

test('labels fall back to English and fill in the count', () => {
  assert.equal(label({}, '{0} unread', 3), '3 unread');
  assert.equal(label({ '{0} unread': 'Непрочитанных: {0}' }, '{0} unread', 3), 'Непрочитанных: 3');
  assert.equal(label({}, 'Lock now'), 'Lock now');
});

test('the page sends the keys the shell knows, and every language translates them acceptably', () => {
  const src = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const list = /const SHELL_LABELS = \[([\s\S]*?)\];/.exec(src)[1];
  assert.deepEqual([...list.matchAll(/'([^']+)'/g)].map((m) => m[1]), [...LABEL_KEYS]);
  for (const [code, cat] of Object.entries(catalogs)) {
    const sent = Object.fromEntries(LABEL_KEYS.map((k) => [k, cat[k] ?? k]));
    assert.deepEqual(Object.keys(cleanLabels(sent)).sort(), [...LABEL_KEYS].sort(), code);
  }
});
