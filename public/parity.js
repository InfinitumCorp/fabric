// Live location, video notes, GIF tray, custom emoji, last seen, reports and number matching.
// Dialogs use the same house-style controls as the rest of the page.
import { LIVE_MS, numberList, mayRevealPresence, privacyOf, PRIVACY, contactNumbers, chunks } from '/shared/parity.js';
import { locFallback } from '/shared/wa.js';
import { privateLookup } from '/shared/numberlookup.js';

export function installParity(api) {
  const { $, el, toast } = api;
  const db = () => api.db();
  const me = () => db()?.handle;

  function dialog(title) {
    const d = el('dialog', 'fwd-dialog desk-dialog');
    d.setAttribute('aria-label', title);
    d.append(el('h3', '', title));
    d.addEventListener('close', () => setTimeout(() => d.remove(), 0));
    d.addEventListener('click', (e) => { if (e.target === d) d.close(); });
    document.body.append(d);
    return d;
  }
  function button(text, cls, onclick) { const b = el('button', cls, text); b.type = 'button'; if (onclick) b.onclick = onclick; return b; }
  function actions(...btns) { const r = el('div', 'dialog-actions'); r.append(...btns); return r; }

  const lives = new Map();
  function shareLive(to) {
    if (!navigator.geolocation) { toast('Location isn’t available on this device.'); return; }
    const until = Date.now() + LIVE_MS;
    const send = (pos) => {
      const loc = { lat: Math.round(pos.coords.latitude * 1e6) / 1e6, lon: Math.round(pos.coords.longitude * 1e6) / 1e6, live: true, until };
      api.sendText(locFallback(loc), null, { loc }, to);
    };
    const watch = navigator.geolocation.watchPosition(send, () => toast('Couldn’t follow your location.'), { enableHighAccuracy: true, maximumAge: 15000 });
    lives.set(to, watch);
    setTimeout(() => { const id = lives.get(to); if (id != null) navigator.geolocation.clearWatch(id); lives.delete(to); }, LIVE_MS);
    toast('Live location is on for 8 hours.');
  }

  async function recordNote(to) {
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) { toast('Video notes need a newer browser.'); return; }
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' }, audio: true }); } catch { toast('Camera isn’t available.'); return; }
    const mime = ['video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'].find((m) => MediaRecorder.isTypeSupported?.(m)) || '';
    const mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const chunks = [];
    mr.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    const stop = () => { if (mr.state !== 'inactive') mr.stop(); };
    mr.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      const blob = new Blob(chunks, { type: mr.mimeType || mime || 'video/webm' });
      if (blob.size > api.MAX_MEDIA_BYTES) { toast('That note is too long to send.'); return; }
      const data = await api.blobB64(blob);
      await api.sendText('Video note', null, { note: true, media: { type: 'video', mime: blob.type, name: 'note.webm', data, dur: 15 } }, to);
    };
    mr.start();
    setTimeout(stop, 15000);
    toast('Recording a 15-second video note.');
  }

  function openGifs(to) {
    const d = dialog('GIFs');
    const list = el('div', 'attach-grid');
    const gifs = () => (db().gifs ||= []);
    const draw = () => {
      list.replaceChildren();
      if (!gifs().length) list.append(el('p', 'muted small', 'No GIFs yet. Add one from this device. Nothing is fetched from a GIF search.'));
      for (const g of gifs()) {
        const b = button('', 'attach-item', () => { d.close(); api.sendText('', null, { media: { type: 'image', mime: g.mime, name: g.name || 'gif', data: g.data } }, to); });
        const img = el('img'); img.alt = ''; img.src = `data:${g.mime};base64,${g.data}`; img.style.maxHeight = '72px';
        b.append(img);
        list.append(b);
      }
    };
    const file = el('input'); file.type = 'file'; file.accept = 'image/gif,image/webp'; file.hidden = true;
    file.onchange = async () => {
      const f = file.files?.[0]; file.value = '';
      if (!f) return;
      if (f.size > 80_000) { toast('GIFs up to 80 KB.'); return; }
      const data = await api.blobB64(f);
      gifs().unshift({ mime: f.type || 'image/gif', name: f.name, data });
      gifs().splice(24);
      await api.persist();
      draw();
    };
    draw();
    d.append(list, actions(button('Add a GIF', 'ghost', () => file.click()), button('Close', 'ghost', () => d.close())), file);
    d.showModal();
  }

  function openEmoji(to) {
    const d = dialog('Custom emoji');
    const row = el('div', 'attach-grid');
    const items = () => (db().emoji ||= []);
    const draw = () => {
      row.replaceChildren();
      if (!items().length) row.append(el('p', 'muted small', 'Make one from a photo. It is sent as an image with your short name.'));
      for (const e of items()) {
        row.append(button(e.name, 'ghost small', () => { d.close(); api.sendText(e.name, null, { emoji: e.name, sticker: true, media: { type: 'image', mime: e.mime, name: e.name, data: e.data } }, to); }));
      }
    };
    const name = el('input', 'text-input'); name.maxLength = 24; name.placeholder = 'short name';
    const file = el('input'); file.type = 'file'; file.accept = 'image/png,image/webp,image/gif,image/jpeg'; file.hidden = true;
    file.onchange = async () => {
      const f = file.files?.[0]; file.value = '';
      const n = name.value.trim().toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 24);
      if (!f || !n) { toast('Pick a short name and a picture.'); return; }
      if (f.size > 80_000) { toast('Pictures up to 80 KB.'); return; }
      items().unshift({ name: `:${n}:`, mime: f.type || 'image/png', data: await api.blobB64(f) });
      items().splice(40);
      await api.persist();
      draw();
    };
    draw();
    d.append(row, name, actions(button('Add', 'ghost', () => file.click()), button('Close', 'ghost', () => d.close())), file);
    d.showModal();
  }

  function openPrivacy() {
    const d = dialog('Last seen and online');
    const cur = privacyOf(db().privacy?.lastSeen);
    const sel = el('select', 'text-input');
    for (const v of PRIVACY) {
      const o = el('option', '', v === 'everyone' ? 'Everyone' : v === 'contacts' ? 'People you chat with' : 'Nobody');
      o.value = v; if (v === cur) o.selected = true;
      sel.append(o);
    }
    d.append(el('p', 'muted small', 'Nobody: you don’t send it. People you chat with: it travels inside the encryption to those chats. Everyone: the relay may say you were here, and still can’t read a message.'), sel,
      actions(button('Cancel', 'ghost', () => d.close()), button('Save', 'primary', async () => {
        db().privacy = { ...(db().privacy || {}), lastSeen: sel.value };
        await api.persist();
        d.close();
        api.publishPresence('online');
      })));
    d.showModal();
  }

  // The device's contact book: Chrome's Contact Picker (the person ticks whom to share), or the
  // Android shell, which asks for the contacts permission at this moment. Names stay on the device.
  const shell = () => window.FabricShell;
  const canPickContacts = () => Boolean(navigator.contacts?.select || typeof shell()?.pickContacts === 'function');
  function pickContacts() {
    if (navigator.contacts?.select) return navigator.contacts.select(['name', 'tel'], { multiple: true });
    return new Promise((resolve, reject) => {
      window.fabricContactsPicked = (json) => {
        window.fabricContactsPicked = null;
        if (json == null) { reject(new Error('FabriC++ wasn’t allowed to read your contacts.')); return; }
        try { resolve(JSON.parse(json)); } catch { resolve([]); }
      };
      if (!shell().pickContacts()) { window.fabricContactsPicked = null; reject(new Error('Contacts aren’t available on this device.')); }
    });
  }

  /** Private lookups in batches the relay accepts; stops at the first refusal (the daily limit). */
  async function lookupAll(numbers) {
    const found = {};
    let error = null;
    for (const batch of chunks(numbers, 50)) {
      try { Object.assign(found, (await privateLookup(api.request, batch)).results); } catch (e) { error = e; break; }
    }
    return { found, error };
  }

  function openFind() {
    const d = dialog('Find people by number');
    const box = el('textarea', 'text-input'); box.rows = 4; box.placeholder = '+1 555 123 4567';
    const out = el('ul', 'fwd-list');
    const row = (label, h) => {
      const li = el('li');
      li.append(el('span', 'contact-name', label));
      if (h) li.append(button('Message', 'ghost small', () => { d.close(); api.openThread(h); }));
      out.append(li);
    };
    const fromContacts = canPickContacts() && button('From my contacts', 'ghost', async () => {
      let picked;
      try { picked = contactNumbers(await pickContacts(), api.defaultCountry?.() || '+1'); } catch (e) { toast(e.message || 'Couldn’t read your contacts.'); return; }
      if (!picked.length) { toast('No phone numbers among the contacts you picked.'); return; }
      out.replaceChildren();
      const { found, error } = await lookupAll(picked.map((c) => c.number));
      const hits = picked.filter((c) => found[c.number]);
      for (const c of hits) row(`${c.name || c.number} · ${found[c.number]}`, found[c.number]);
      if (!hits.length && !error) row('None of these contacts can be found on FabriC++ yet.');
      if (error) toast(error.message || 'Lookup isn’t available on this relay.');
      else toast(`${hits.length} of ${picked.length} numbers found.`);
    });
    d.append(el('p', 'muted small', 'Only numbers you type or pick here are looked up, and only if that person turned on “find me by my number”. Unknown and hidden numbers look the same. Numbers are blinded before they leave this device, and contact names never do.'), box, out,
      actions(button('Cancel', 'ghost', () => d.close()), ...(fromContacts ? [fromContacts] : []), button('Look up', 'primary', async () => {
        const numbers = numberList(box.value);
        if (!numbers.length) { toast('Type phone numbers, with the country code.'); return; }
        out.replaceChildren();
        try {
          const r = await privateLookup(api.request, numbers);
          for (const n of numbers) {
            const h = r.results?.[n];
            row(h ? `${n} · ${h}` : `${n} · no one`, h);
          }
        } catch (e) { toast(e.message || 'Lookup isn’t available on this relay.'); }
      })));
    d.showModal();
  }

  function openReport() {
    const d = dialog('Report');
    const who = el('input', 'text-input'); who.placeholder = '@name.veil';
    const cat = el('select', 'text-input');
    for (const [v, label] of [['spam', 'Spam'], ['abuse', 'Abuse'], ['other', 'Other']]) {
      const o = el('option', '', label); o.value = v; cat.append(o);
    }
    const note = el('textarea', 'text-input'); note.rows = 3; note.maxLength = 500; note.placeholder = 'What happened (no message text needed)';
    d.append(el('p', 'muted small', 'The operator sees the address, the category and this note. Message contents stay on your devices.'), who, cat, note,
      actions(button('Cancel', 'ghost', () => d.close()), button('Send report', 'primary', async () => {
        try {
          await api.request({ type: 'report', handle: who.value.trim(), category: cat.value, note: note.value });
          d.close();
          toast('Report sent.');
        } catch (e) { toast(e.message || 'Could not send the report.'); }
      })));
    d.showModal();
  }

  $('privacy-open')?.addEventListener('click', openPrivacy);
  $('find-numbers')?.addEventListener('click', openFind);
  $('report-open')?.addEventListener('click', openReport);

  function showPresence() {
    const slot = $('last-seen');
    if (!slot) return;
    const h = api.active();
    const p = h && db().presence?.[h];
    const mode = privacyOf(db().privacy?.lastSeen);
    if (!p || !mayRevealPresence(mode, 'contact')) { slot.textContent = ''; return; }
    const ago = Math.max(0, Math.round((Date.now() - p.at) / 60000));
    slot.textContent = p.state === 'online' && ago < 2 ? ' · online' : ` · last seen ${ago < 1 ? 'just now' : ago + ' min ago'}`;
  }

  return { shareLive, recordNote, openGifs, openEmoji, showPresence, maySendPresence: (who) => mayRevealPresence(privacyOf(db().privacy?.lastSeen), who) };
}
