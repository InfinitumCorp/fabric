// Account deletion (App Store 5.1.1(v), Google Play account-deletion policy).
// One call removes everything the relay keeps for an address: its signed device list and prekeys,
// waiting envelopes, consent and counters, balance, phone number and burner lines, cloud backup,
// Cumulus://ID link, presence, plan rows, and its spaces (owned ones are deleted, the rest left).
// The settlement ledger is a hash chain of consent receipts and payouts; it is kept as written and
// cannot be edited without breaking the chain (see docs/play-data-safety.md).
// A paid plan that is still running blocks deletion: the person cancels it first, so nobody is
// billed for an account that no longer exists.

const BURNER_REST_MS = 90 * 24 * 3600 * 1000;

/** Tables with a plain `handle` column that are emptied for the account. */
const BY_HANDLE = [
  'accounts', 'consent', 'counters', 'daily', 'daily_platform', 'balances', 'payouts', 'delivery_keys',
  'phone_numbers', 'phone_log', 'phone_audio', 'burn_codes', 'cid_links', 'cloud_backups', 'phone_links',
  'burner_bundles', 'tickets', 'presence', 'plus_checkouts', 'bundle_checkouts', 'plus_subs',
];

export function createEraser({ store, spaces, now = () => Date.now(), burnerRestMs = BURNER_REST_MS }) {
  const { db } = store;
  const has = (table) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));

  /** Why this account cannot be deleted yet, or null. */
  function blocker(handle) {
    const h = String(handle);
    const live = has('plus_subs') && db.prepare('SELECT 1 FROM plus_subs WHERE handle = ? AND sub_id IS NOT NULL AND expires_at > ?').get(h, now());
    const bundles = has('bundle_subs') && db.prepare('SELECT 1 FROM bundle_subs WHERE handle = ?').get(h);
    return live || bundles ? 'Cancel your plan first (Account, then Plans, then Manage). Then delete the account.' : null;
  }

  /** Deletes everything for `handle`. Returns { spaces } (how many it owned and deleted). */
  function erase(handle) {
    const h = String(handle);
    let owned = 0;
    store.tx(() => {
      owned = spaces ? spaces.forget(h) : 0;
      for (const { number } of store.burnerLines(h)) store.burnLine(h, number, now() + burnerRestMs);
      db.prepare("DELETE FROM queue WHERE addr >= ? || '#' AND addr < ? || '$'").run(h, h);
      db.prepare("DELETE FROM spks WHERE addr >= ? || '#' AND addr < ? || '$'").run(h, h);
      db.prepare("DELETE FROM opks WHERE addr >= ? || '#' AND addr < ? || '$'").run(h, h);
      for (const t of BY_HANDLE) if (has(t)) db.prepare(`DELETE FROM ${t} WHERE handle = ?`).run(h);
      for (const [t, col] of [['reports', 'reporter'], ['ad_caps', 'viewer']]) if (has(t)) db.prepare(`DELETE FROM ${t} WHERE ${col} = ?`).run(h);
      if (has('burner_lines')) db.prepare('DELETE FROM burner_lines WHERE handle = ?').run(h);
    });
    return { spaces: owned };
  }

  return { blocker, erase };
}
