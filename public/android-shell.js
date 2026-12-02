// What the Android app (android/, a WebView) lacks next to a browser, filled in from the shell.
// Runs only inside FabriC++ for Android 0.21+, which exposes window.FabricShell with these calls;
// in a browser, the desktop app and older Android builds it does nothing.
//
// - Notification: a WebView has no Notification API, so the page's new-message notifications go
//   to the shell, which posts Android notifications. Tapping one runs the page's onclick.
// - Downloads: a WebView ignores <a download> links, so blob: and data: downloads (the backup
//   file, files and photos from chats, exports) are read here and handed to the shell to save.
(() => {
  const shell = globalThis.FabricShell;
  if (!shell) return;

  if (typeof shell.notify === 'function' && !('Notification' in globalThis)) {
    const shown = new Map(); // tag -> latest Notification, for taps
    let waiting = [];
    class ShellNotification {
      constructor(title, options = {}) {
        this.title = String(title ?? '');
        this.body = String(options.body ?? '');
        this.tag = String(options.tag ?? '');
        this.silent = Boolean(options.silent);
        this.onclick = null;
        this.onclose = null;
        if (ShellNotification.permission !== 'granted') return;
        shown.set(this.tag, this);
        try { shell.notify(this.tag, this.title, this.body, this.silent); } catch { /* shell went away */ }
      }

      close() {
        if (shown.get(this.tag) === this) shown.delete(this.tag);
        try { shell.closeNotification(this.tag); } catch { /* shell went away */ }
        try { this.onclose?.({ target: this }); } catch (e) { console.warn(e); }
      }

      static get permission() {
        try { return String(shell.notifyPermission()); } catch { return 'denied'; }
      }

      static requestPermission(cb) {
        return new Promise((resolve) => {
          waiting.push((state) => { resolve(state); try { cb?.(state); } catch (e) { console.warn(e); } });
          try { shell.requestNotifyPermission(); } catch { globalThis.fabricNotifyPermission('denied'); }
        });
      }
    }
    globalThis.fabricNotifyPermission = (state) => {
      const all = waiting;
      waiting = [];
      for (const done of all) done(String(state));
    };
    globalThis.fabricNotificationClick = (tag) => {
      const n = shown.get(String(tag));
      if (!n) return false;
      shown.delete(n.tag);
      try { n.onclick?.({ target: n, preventDefault() {} }); } catch (e) { console.warn(e); }
      return true;
    };
    globalThis.Notification = ShellNotification;
  }

  if (typeof shell.saveFile === 'function') {
    const MAX = 64 * 1024 * 1024; // the shell refuses more
    const saveable = (a) => a instanceof HTMLAnchorElement && a.hasAttribute('download') && /^(blob|data):/i.test(a.href);
    const toBase64 = async (blob) => {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return btoa(bin);
    };
    // The page's CSP keeps fetch() off blob: URLs, so remember each blob by its URL instead.
    const blobs = new Map();
    const create = URL.createObjectURL;
    const revoke = URL.revokeObjectURL;
    URL.createObjectURL = function shellCreate(obj) {
      const url = create.call(URL, obj);
      if (obj instanceof Blob) blobs.set(url, obj);
      return url;
    };
    URL.revokeObjectURL = function shellRevoke(url) {
      blobs.delete(url);
      return revoke.call(URL, url);
    };
    const fromDataUrl = (href) => {
      const m = /^data:([^,]*?)(;base64)?,(.*)$/is.exec(href);
      if (!m) throw new Error('bad data url');
      const bytes = m[2] ? Uint8Array.from(atob(m[3]), (c) => c.charCodeAt(0)) : new TextEncoder().encode(decodeURIComponent(m[3]));
      return new Blob([bytes], { type: m[1].split(';')[0] || 'application/octet-stream' });
    };
    const save = async (a) => {
      const name = a.getAttribute('download') || 'file';
      try {
        const blob = /^data:/i.test(a.href) ? fromDataUrl(a.href) : blobs.get(a.href);
        if (!blob) throw new Error('blob already released');
        if (blob.size > MAX) throw new Error('too large');
        if (!shell.saveFile(name, blob.type || 'application/octet-stream', await toBase64(blob))) throw new Error('refused');
      } catch (e) {
        console.warn(`could not save ${name}`, e);
      }
    };
    // links the person taps
    document.addEventListener('click', (e) => {
      const a = e.target instanceof Element ? e.target.closest('a') : null;
      if (!saveable(a) || e.defaultPrevented) return;
      e.preventDefault();
      save(a);
    }, true);
    // links the page clicks itself (often never added to the document)
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function shellClick() {
      if (saveable(this) && !this.isConnected) { save(this); return; }
      return click.call(this);
    };
  }
})();
