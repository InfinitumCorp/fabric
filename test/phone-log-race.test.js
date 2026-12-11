// public/phone.js with a fake DOM: a text pushed (onEvent) while refreshLog() is still decrypting
// the relay's log must still be in the call/text list once the refresh rebuilds it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
// imported before the fake DOM exists, so shared code still loads its Node dependencies
import { createPhone } from '../public/phone.js';

const mk = (tag = 'div') => ({
  tag, children: [], textContent: '', value: '', disabled: false, dataset: {}, style: {},
  classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  setAttribute() {}, getAttribute() { return null; }, addEventListener() {}, removeEventListener() {},
  append(...c) { this.children.push(...c); }, replaceChildren(...c) { this.children = [...c]; }, prepend() {}, remove() {},
  querySelector: () => mk(), querySelectorAll: () => [], closest: () => null, focus() {},
  get options() { return this.children; }, get parentElement() { return this._p ??= mk(); },
});

test('phone history: an event pushed during a log refresh survives the rebuild', async () => {
  const els = {};
  globalThis.document = {
    getElementById: (id) => (els[id] ??= mk()), createElement: (t) => mk(t), head: mk(), body: mk(),
    addEventListener() {}, querySelector: () => mk(), querySelectorAll: () => [],
  };
  globalThis.Option ??= class { constructor(t, v) { this.text = t; this.value = v; } };
  globalThis.addEventListener ??= () => {};
  globalThis.matchMedia ??= () => ({ matches: false });
  const realTimeout = setTimeout;
  const tick = (ms) => new Promise((r) => realTimeout(r, ms));
  // the panel's timers must not keep the test process alive
  for (const k of ['setInterval', 'setTimeout']) { const real = globalThis[k]; globalThis[k] = (...a) => real(...a).unref(); }

  let release;
  const gate = new Promise((r) => { release = r; });
  let logAnswer;
  const request = (msg) => {
    if (msg.type === 'phone_log') return new Promise((r) => { logAnswer = r; });
    if (msg.type === 'phone_token') return new Promise(() => {});
    return Promise.reject(new Error('not in this test'));
  };
  const openEvent = async () => { await gate; return { kind: 'sms', dir: 'in', peer: '+15551112222', text: 'old', at: 1 }; };
  const phone = createPhone({ request, openEvent });
  phone.onStatus({ enabled: true, number: '+15550000000', countries: ['+1'] });
  await tick(10);
  logAnswer({ events: [{ seq: 1, box: 'x', at: 1 }] }); // the refresh now decrypts this row...
  await tick(10);
  await phone.onEvent({ seq: 2, kind: 'sms', dir: 'in', peer: '+15553334444', text: 'new', at: 2 }); // ...when this arrives
  release();
  await tick(20);
  assert.equal(els['phone-log'].children.length, 2);
});
