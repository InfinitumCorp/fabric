// public/android-shell.js: the Notification stand-in and the download bridge for the Android app.
// Runs the script in a small fake page, with a fake window.FabricShell like the one in
// android/src/com/infinitum/fabric/MainActivity.java.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SOURCE = readFileSync(new URL('../public/android-shell.js', import.meta.url), 'utf8');

function page({ shell, notification } = {}) {
  const listeners = [];
  class Element {
    constructor() { this.attrs = new Map(); this.isConnected = false; }
    closest(sel) { return sel === 'a' && this instanceof HTMLAnchorElement ? this : null; }
    hasAttribute(k) { return this.attrs.has(k); }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
  }
  class HTMLAnchorElement extends Element {
    clicked = 0;
    get download() { return this.getAttribute('download') ?? ''; }
    set download(v) { this.setAttribute('download', v); }
    click() {
      this.clicked++;
      const e = { target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      if (this.isConnected) for (const fn of listeners) fn(e);
      return e;
    }
  }
  let n = 0;
  const URLish = {
    createObjectURL: () => `blob:https://relay.test/${++n}`,
    revokeObjectURL: () => {},
  };
  const ctx = {
    console, Blob, TextEncoder, Uint8Array, String, Map, Promise, Error, atob, btoa, decodeURIComponent,
    URL: URLish, Element, HTMLAnchorElement,
    document: { addEventListener: (type, fn) => { if (type === 'click') listeners.push(fn); } },
  };
  if (shell) ctx.FabricShell = shell;
  if (notification) ctx.Notification = notification;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(SOURCE, ctx);
  const anchor = (href, name, connected = false) => {
    const a = new HTMLAnchorElement();
    a.href = href;
    if (name !== undefined) a.download = name;
    a.isConnected = connected;
    return a;
  };
  return { ctx, anchor };
}

const settle = () => new Promise((r) => setTimeout(r, 10));

function fakeShell(permission = 'granted') {
  const calls = [];
  return {
    calls,
    permission,
    notifyPermission() { return this.permission; },
    requestNotifyPermission() { calls.push(['ask']); },
    notify(...a) { calls.push(['notify', ...a]); },
    closeNotification(tag) { calls.push(['close', tag]); },
    saveFile(name, mime, b64) { calls.push(['save', name, mime, b64]); return true; },
  };
}

test('outside the Android app the page is left alone', () => {
  const { ctx } = page();
  assert.equal(ctx.Notification, undefined);
  assert.equal(ctx.fabricNotificationClick, undefined);
});

test('a browser that has Notification keeps its own', () => {
  class Native {}
  const { ctx } = page({ shell: fakeShell(), notification: Native });
  assert.equal(ctx.Notification, Native);
});

test('notifications go to the shell, and a tap runs the onclick of the latest one for that chat', () => {
  const shell = fakeShell();
  const { ctx } = page({ shell });
  assert.equal(ctx.Notification.permission, 'granted');
  const first = new ctx.Notification('Ann', { body: 'hi', tag: '@ann.veil' });
  const second = new ctx.Notification('Ann', { body: 'again', tag: '@ann.veil', silent: true });
  let opened = null;
  first.onclick = () => { opened = 'first'; };
  second.onclick = () => { opened = 'second'; };
  assert.deepEqual(shell.calls, [
    ['notify', '@ann.veil', 'Ann', 'hi', false],
    ['notify', '@ann.veil', 'Ann', 'again', true],
  ]);
  assert.equal(ctx.fabricNotificationClick('@ann.veil'), true);
  assert.equal(opened, 'second');
  assert.equal(ctx.fabricNotificationClick('@ann.veil'), false, 'a tap is used once');
  assert.equal(ctx.fabricNotificationClick('@bob.veil'), false);
});

test('nothing is posted without permission, and asking resolves with the shell answer', async () => {
  const shell = fakeShell('default');
  const { ctx } = page({ shell });
  new ctx.Notification('Ann', { body: 'hi', tag: 'x' });
  assert.deepEqual(shell.calls, []);
  const asked = ctx.Notification.requestPermission();
  assert.deepEqual(shell.calls, [['ask']]);
  ctx.fabricNotifyPermission('granted');
  assert.equal(await asked, 'granted');
});

test('close() clears the Android notification', () => {
  const shell = fakeShell();
  const { ctx } = page({ shell });
  const n = new ctx.Notification('Ann', { body: 'hi', tag: 't' });
  n.close();
  assert.deepEqual(shell.calls.at(-1), ['close', 't']);
  assert.equal(ctx.fabricNotificationClick('t'), false);
});

test('a detached download link the page clicks is saved through the shell', async () => {
  const shell = fakeShell();
  const { ctx, anchor } = page({ shell });
  const url = ctx.URL.createObjectURL(new Blob(['{"v":1}'], { type: 'application/json' }));
  const a = anchor(url, 'fabric-backup.json');
  a.click();
  await settle();
  assert.equal(a.clicked, 0, 'the WebView never sees the click');
  assert.deepEqual(shell.calls, [['save', 'fabric-backup.json', 'application/json', Buffer.from('{"v":1}').toString('base64')]]);
});

test('a download link in the page is saved when tapped; data: links too', async () => {
  const shell = fakeShell();
  const { anchor } = page({ shell });
  const a = anchor('data:text/plain;base64,aGVsbG8=', 'hello.txt', true);
  const e = a.click();
  await settle();
  assert.equal(e.defaultPrevented, true);
  assert.deepEqual(shell.calls, [['save', 'hello.txt', 'text/plain', 'aGVsbG8=']]);
  const b = anchor('data:,a%20b', 'ab.txt', true);
  b.click();
  await settle();
  assert.deepEqual(shell.calls[1], ['save', 'ab.txt', 'application/octet-stream', Buffer.from('a b').toString('base64')]);
});

test('ordinary links, and revoked blobs, are not handed to the shell', async () => {
  const shell = fakeShell();
  const { ctx, anchor } = page({ shell });
  const plain = anchor('https://relay.test/doc', 'doc.html', true);
  const e = plain.click();
  assert.equal(e.defaultPrevented, false);
  const noName = anchor('blob:https://relay.test/9', undefined, true);
  assert.equal(noName.click().defaultPrevented, false);
  const url = ctx.URL.createObjectURL(new Blob(['x']));
  ctx.URL.revokeObjectURL(url);
  anchor(url, 'x.bin').click();
  await settle();
  assert.deepEqual(shell.calls, []);
});
