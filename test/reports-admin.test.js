// The operator page for reports and suspensions (public/reports-admin.js), run against a real relay
// with a minimal stand-in for the DOM.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRelay } from '../server/relay.js';
import { createSocial } from '../server/social.js';

class El {
  constructor(tag) { this.tag = tag; this.children = []; this.value = ''; this.checked = false; this.own = ''; this.hidden = false; }
  append(...c) { this.children.push(...c); }
  replaceChildren(...c) { this.children = c; this.own = ''; }
  set textContent(v) { this.own = String(v); this.children = []; }
  get textContent() { return this.own + this.children.map((c) => c.textContent).join(' '); }
  get classList() { return { add: () => { this.hidden = true; }, remove: () => { this.hidden = false; } }; }
  focus() {}
  find(label) { return this.tag === 'button' && this.own === label ? this : this.children.map((c) => c.find(label)).find(Boolean); }
}

const until = async (what) => {
  for (let i = 0; i < 300; i++) { if (what()) return; await new Promise((r) => setTimeout(r, 10)); }
  assert.fail(`timed out: ${what}`);
};

test('operator page: review a report, suspend from it, lift', async (t) => {
  const operatorToken = 'op-'.padEnd(40, 'p');
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {}, sfu: null, operatorToken });
  t.after(() => relay.close());
  const base = `http://127.0.0.1:${relay.port}`;

  const html = fs.readFileSync(new URL('../public/reports-admin.html', import.meta.url), 'utf8');
  const served = await fetch(`${base}/reports-admin.html`);
  assert.equal(served.status, 200);
  assert.equal(await served.text(), html);
  assert.equal((await fetch(`${base}/reports-admin.js`)).status, 200);

  const social = createSocial({ store: relay.store });
  social.report('@ana.veil', { handle: '@spammer.veil', category: 'spam', note: '<img src=x>' });
  social.report('@bo.veil', { handle: '@other.veil', category: 'abuse' });

  // only ids the page really has
  const nodes = new Map([...html.matchAll(/<(\w+)[^>]*\sid="([^"]+)"/g)].map((m) => [m[2], new El(m[1])]));
  const $ = (id) => nodes.get(id);
  const stored = new Map();
  const realFetch = globalThis.fetch;
  Object.assign(globalThis, {
    document: { getElementById: $, createElement: (tag) => new El(tag) },
    sessionStorage: { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v), removeItem: (k) => stored.delete(k) },
    confirm: () => true,
    fetch: (path, opts) => realFetch(new URL(path, base), opts),
  });
  t.after(() => { globalThis.fetch = realFetch; delete globalThis.document; delete globalThis.sessionStorage; delete globalThis.confirm; });
  const submit = (id) => $(id).onsubmit({ preventDefault() {} });
  const rows = () => $('reports').children;
  const row = (handle) => rows().find((r) => r.textContent.includes(handle));

  await import('../public/reports-admin.js');
  await until(() => $('rep-err').textContent === 'operator only');
  assert.equal(rows().length, 0);

  $('tok-in').value = operatorToken;
  submit('tok');
  await until(() => rows().length === 2 && $('sus-rows').textContent.includes('No one is suspended.'));
  assert.equal($('rep-count').textContent, '2 open');
  assert.match(row('@spammer.veil').textContent, /spam: <img src=x>/, 'the note is shown as text');

  row('@other.veil').find('Dismiss').onclick();
  await until(() => $('rep-count').textContent === '1 open' && rows().length === 1);

  // a report picked for one address is not attached to another typed over it
  row('@spammer.veil').find('Suspend…').onclick();
  assert.equal($('sus-handle').value, '@spammer.veil');
  $('sus-handle').value = '@someone.veil';
  $('sus-handle').oninput();
  assert.equal($('sus-report').textContent, '');

  row('@spammer.veil').find('Suspend…').onclick();
  $('sus-days').value = '2';
  $('sus-reason').value = 'bulk spam';
  await submit('sus');
  await until(() => $('rep-count').textContent === '0 open' && $('sus-rows').textContent.includes('@spammer.veil'));
  assert.equal($('sus-err').textContent, '');
  assert.match($('sus-rows').textContent, /bulk spam/);
  assert.equal($('sus-handle').value, '');
  const [report] = social.listReports({ all: true, target: '@spammer.veil' }).reports;
  assert.equal(report.resolution, 'actioned');
  assert.equal(social.suspension('@spammer.veil').report, report.id);

  $('sus-rows').children[0].find('Lift').onclick();
  await until(() => $('sus-rows').textContent.includes('No one is suspended.'));
  assert.equal(social.suspension('@spammer.veil'), null);

  // an address typed the way the app shows it (+name) or bare is the same account
  for (const written of ['+Someone', 'other']) {
    $('sus-handle').value = written;
    await submit('sus');
    assert.equal($('sus-err').textContent, '', written);
  }
  assert.ok(social.suspension('@someone.veil'));
  assert.ok(social.suspension('@other.veil'));

  $('all').checked = true;
  // both lists, not only the reports: a load still running when the test ends finds no document
  await $('all').onchange();
  await until(() => rows().length === 2);
  assert.match(row('@other.veil').textContent, /dismissed/);
});
