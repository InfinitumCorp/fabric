// The phone panel (public/phone.js) with a fake DOM and a fake Twilio device: a second tap while
// the first call or text is still on its way must not place a second (billed) call or text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
// imported before the fake DOM exists, so shared code still loads its Node dependencies
import { createPhone } from '../public/phone.js';

const mk = (tag = 'div') => ({
  tag, children: [], textContent: '', value: '', disabled: false, dataset: {}, style: {},
  classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  setAttribute() {}, getAttribute() { return null; }, addEventListener() {},
  append(...c) { this.children.push(...c); }, replaceChildren(...c) { this.children = [...c]; }, prepend() {}, remove() {},
  querySelector: () => mk(), querySelectorAll: () => [], closest: () => null, focus() {},
  get options() { return this.children; }, get parentElement() { return this._p ??= mk(); },
});
const els = {};
globalThis.document = {
  getElementById: (id) => (els[id] ??= mk()), createElement: (t) => mk(t), head: { append(s) { s.onload?.(); } },
  body: mk(), addEventListener() {}, querySelector: () => mk(), querySelectorAll: () => [],
};
globalThis.addEventListener ??= () => {};
globalThis.matchMedia ??= () => ({ matches: false });
globalThis.Option ??= class { constructor(t, v) { this.text = t; this.value = v; } };

let connects = 0;
let gate = null;
const hold = () => { let release; gate = new Promise((r) => { release = r; }); return release; };
globalThis.Twilio = {
  Device: class {
    on() {} async register() {} updateToken() {} destroy() {}
    async connect() { connects++; await gate; return { on() {}, disconnect() {} }; }
  },
};
let sends = 0;
const request = (m) => {
  if (m.type === 'sms_send') { sends++; return gate.then(() => ({ event: null })); }
  if (m.type === 'phone_token') return Promise.resolve({ token: 't' });
  if (m.type === 'phone_log') return Promise.resolve({ events: [] });
  return Promise.reject(new Error('not in this test'));
};
const realTimeout = setTimeout;
const tick = (ms = 20) => new Promise((r) => realTimeout(r, ms));

// the panel's token refresh and note timers must not keep the test process alive
for (const k of ['setInterval', 'setTimeout']) { const real = globalThis[k]; globalThis[k] = (...a) => real(...a).unref(); }
const phone = createPhone({ request });
phone.onStatus({ enabled: true, number: '+15550000000', countries: ['+1'] });
await tick();

test('two taps on Call while the first call connects place one call', async () => {
  const release = hold();
  const p1 = phone.dial('+1 555 123 4567');
  const p2 = phone.dial('+1 555 123 4567');
  await tick();
  release();
  await Promise.all([p1, p2]);
  assert.equal(connects, 1);
});

test('two taps on Send while the first text is on its way send one text', async () => {
  const release = hold();
  document.getElementById('phone-to').value = '+1 555 123 4567';
  document.getElementById('phone-text').value = 'hi';
  els['phone-sms'].onclick();
  els['phone-sms'].onclick();
  await tick();
  release();
  await tick();
  assert.equal(sends, 1);
});
