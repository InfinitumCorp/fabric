// Operator page for abuse reports and suspensions (talks to /api/reports and /api/suspensions on this relay).
// Everything a person typed (notes, addresses, reasons) goes in as text, never as markup.
// relative, so it also resolves when the tests load this script
import { normalizeHandle } from '../shared/crypto.js';

const PAGE = 200; // the most the relay lists at once

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
let token = sessionStorage.getItem('fabric-op') || '';
let picked = null; // the report the suspend form was filled from: { id, target }
// operators type addresses as the app shows them (+name) or bare; the relay knows @name.veil
const typed = () => { const v = $('sus-handle').value.trim(); return v && normalizeHandle(v); };

async function api(path, body) {
  const r = await fetch(path, { method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

const when = (ms) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
const emptyRow = (text) => { const tr = el('tr'); const td = el('td', 'muted', text); td.colSpan = 4; tr.append(td); return tr; };
const button = (label, onclick) => { const b = el('button', 'ghost small', label); b.type = 'button'; b.onclick = onclick; return b; };

function pick(report) {
  picked = report && { id: report.id, target: report.target };
  if (report) $('sus-handle').value = report.target;
  $('sus-report').textContent = report ? `Answers the ${report.category} report of ${when(report.at)}; suspending closes it.` : '';
}
// another address typed over the picked one: the report is not about them
$('sus-handle').oninput = () => { if (picked && typed() !== picked.target) pick(null); };

function reportRow(r) {
  const tr = el('tr');
  const who = el('td');
  who.append(el('strong', '', r.target), el('div', 'muted small', r.note ? `${r.category}: ${r.note}` : r.category));
  const act = el('td');
  if (r.resolvedAt) act.append(el('span', 'muted small', r.resolution));
  else {
    const close = (resolution) => async () => {
      $('rep-err').textContent = '';
      try { await api('/api/reports', { id: r.id, resolution }); load(); } catch (e) { $('rep-err').textContent = e.message; }
    };
    act.append(button('Suspend…', () => { pick(r); $('sus-reason').focus(); }), button('Dismiss', close('dismissed')), button('Mark actioned', close('actioned')));
  }
  tr.append(who, el('td', 'small', r.reporter), el('td', 'small', when(r.at)), act);
  return tr;
}

let loads = 0;
let oldest = null;
async function loadReports(older) {
  const mine = older ? loads : ++loads;
  const rows = $('reports');
  $('rep-err').textContent = '';
  if (!older) { rows.replaceChildren(); $('rep-count').textContent = ''; }
  $('older').classList.add('hidden');
  const query = `limit=${PAGE}${$('all').checked ? '&all=1' : ''}${older ? `&before=${oldest}` : ''}`;
  let list;
  try { list = await api(`/api/reports?${query}`); } catch (e) { if (mine === loads) $('rep-err').textContent = e.message; return; }
  // only the newest load fills the table, or rows would show twice
  if (mine !== loads) return;
  if (!older) rows.replaceChildren();
  $('rep-count').textContent = `${list.open} open`;
  if (!older && !list.reports.length) rows.append(emptyRow('No reports.'));
  for (const r of list.reports) rows.append(reportRow(r));
  if (list.reports.length === PAGE) { oldest = list.reports[list.reports.length - 1].at; $('older').classList.remove('hidden'); }
}

async function loadSuspensions(mine) {
  const rows = $('sus-rows');
  $('sus-list-err').textContent = '';
  let list;
  try { list = (await api(`/api/suspensions?limit=${PAGE}`)).suspensions; } catch (e) { if (mine === loads) $('sus-list-err').textContent = e.message; return; }
  if (mine !== loads) return;
  rows.replaceChildren();
  if (!list.length) rows.append(emptyRow('No one is suspended.'));
  for (const s of list) {
    const tr = el('tr');
    const who = el('td');
    who.append(el('strong', '', s.handle), el('div', 'muted small', s.reason));
    const act = el('td');
    act.append(button('Lift', async () => {
      $('sus-list-err').textContent = '';
      try { await api('/api/suspensions', { handle: s.handle, action: 'lift' }); load(); } catch (e) { $('sus-list-err').textContent = e.message; }
    }));
    tr.append(who, el('td', 'small', when(s.at)), el('td', 'small', s.until ? when(s.until) : 'lifted by hand'), act);
    rows.append(tr);
  }
}

function load() {
  const reports = loadReports(false);
  $('sus-rows').replaceChildren();
  return Promise.all([reports, loadSuspensions(loads)]);
}

let saving = false;
$('sus').onsubmit = async (e) => {
  e.preventDefault();
  $('sus-err').textContent = '';
  const handle = typed();
  if (saving || !confirm(`Suspend ${handle}? Its devices are signed out at once.`)) return;
  saving = true;
  try {
    await api('/api/suspensions', { handle, action: 'suspend', days: $('sus-days').value || undefined, reason: $('sus-reason').value.trim(), report: picked?.target === handle ? picked.id : undefined });
    $('sus-handle').value = $('sus-days').value = $('sus-reason').value = '';
    pick(null);
    load();
  } catch (err) { $('sus-err').textContent = err.message; } finally { saving = false; }
};
$('older').onclick = () => loadReports(true);
$('all').onchange = () => load();
$('tok').onsubmit = (e) => { e.preventDefault(); token = $('tok-in').value.trim(); if (token) sessionStorage.setItem('fabric-op', token); else sessionStorage.removeItem('fabric-op'); load(); };
load();
