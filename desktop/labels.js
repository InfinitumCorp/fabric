// The words the shell itself shows (tray menu, spelling menu, unread count), in the page's language.
// The page has the translations (public/i18n) and sends them over the bridge; the shell keeps
// English for anything missing or malformed. Only known keys, plain short text, and the same
// {0} placeholder are accepted, so the page can't put anything else into a native menu.
'use strict';

const LABEL_KEYS = Object.freeze([
  'Open FabriC++', 'Saved messages', 'Turn notifications back on', 'Mute notifications for 1 hour',
  'Lock now', 'Start at login', 'Quit FabriC++', 'No suggestions', 'Add to dictionary', '{0} unread',
]);
const MAX = 80;
const placeholders = (s) => (s.match(/\{\d+\}/g) || []).sort().join(' ');

/** The usable translations from what the page sent: { English: translated }. */
function cleanLabels(input) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const key of LABEL_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
    const v = input[key];
    if (typeof v !== 'string') continue;
    const s = v.trim();
    if (!s || s.length > MAX || /[\u0000-\u001f\u007f&]/.test(s)) continue; // & would be read as a menu mnemonic
    if (placeholders(s) !== placeholders(key)) continue;
    out[key] = s;
  }
  return out;
}

/** A label in the current language, with {0} filled in. */
function label(labels, key, ...vars) {
  return (labels[key] || key).replace(/\{(\d+)\}/g, (m, i) => (vars[i] === undefined ? m : String(vars[i])));
}

module.exports = { LABEL_KEYS, cleanLabels, label };
