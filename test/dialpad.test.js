// The dial pad (public/dialpad.js) with a minimal fake DOM: holding 0 types "+", holding Delete
// clears the number, and a touch that turns into a scroll (pointercancel) does neither.
import { test } from 'node:test';
import assert from 'node:assert/strict';

class El {
  constructor() { this.l = {}; this.children = []; this.attrs = {}; this.classList = { add() {} }; }
  addEventListener(t, f) { (this.l[t] ??= []).push(f); }
  fire(t) { for (const f of this.l[t] || []) f({ preventDefault() {} }); }
  setAttribute(k, v) { this.attrs[k] = v; }
  append(...c) { this.children.push(...c); }
  replaceChildren() { this.children = []; }
  set innerHTML(v) { this.html = v; }
}
globalThis.document ??= { createElement: () => new El() };
globalThis.Event ??= class { constructor(t) { this.type = t; } };
Object.defineProperty(globalThis, 'navigator', { value: { maxTouchPoints: 0 }, configurable: true });
globalThis.matchMedia ??= () => ({ matches: false });

const { mountDialpad } = await import('../public/dialpad.js');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function pad(value) {
  const input = { value, selectionStart: value.length, selectionEnd: value.length, setSelectionRange() {}, dispatchEvent() {}, setAttribute() {} };
  const box = new El();
  mountDialpad(box, { input });
  const key = (label) => box.children.find((b) => (label === 'Delete' ? b.attrs['aria-label'] === label : b.attrs['aria-label']?.startsWith(label)));
  return { input, zero: key('0'), del: key('Delete') };
}

test('a touch on 0 or Delete that becomes a scroll types nothing and clears nothing', async () => {
  const { input, zero, del } = pad('123');
  zero.fire('pointerdown'); zero.fire('pointercancel');
  del.fire('pointerdown'); del.fire('pointercancel');
  await wait(900);
  assert.equal(input.value, '123');
});

test('holding Delete clears the number', async () => {
  const { input, del } = pad('123');
  del.fire('pointerdown');
  await wait(900);
  del.fire('pointerup');
  assert.equal(input.value, '');
});
