import test from 'node:test';
import assert from 'node:assert/strict';
import { isUserTextClass, markByClass, userText } from '../public/user-text.js';

const node = () => { const a = {}; return { setAttribute: (k, v) => { a[k] = v; }, attrs: a }; };

test('user text: posts, statuses, bot buttons, polls, cards and names are left to the writer', () => {
  for (const cls of ['msg-text', 'sp-text', 'st-caption', 'st-big', 'bot-btn link', 'bot-key', 'poll-q', 'wa-title',
    'tr-original', 'reply-chip', 'contact-name', 'tile-name', 'phone-item-text', 'sp-ad-body small']) {
    assert.equal(isUserTextClass(cls), true, cls);
  }
});

test('user text: the app\'s own wording is still translated', () => {
  for (const cls of ['muted small', 'eyebrow', 'primary', 'dialog-actions', 'contact-time', 'sp-textarea', 'msg-texts', '', undefined]) {
    assert.equal(isUserTextClass(cls), false, String(cls));
  }
});

test('user text: marking sets translate="no"', () => {
  const a = node(); markByClass(a, 'sp-text muted'); assert.equal(a.attrs.translate, 'no');
  const b = node(); markByClass(b, 'muted small'); assert.equal(b.attrs.translate, undefined);
  const c = node(); assert.equal(userText(c), c); assert.equal(c.attrs.translate, 'no');
});
