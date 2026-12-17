// Comments: a channel names a large group where its posts are discussed. Groups are private, so a
// reader who is not in that group cannot open it.

export const toolsTitle = (kind) => (kind === 'group' ? 'Group tools' : 'Channel tools');

// A group's posts are already the conversation; one that was linked earlier can still be cleared.
export const offersComments = (space) => space.kind !== 'group' || Boolean(space.discussion);

export async function openDiscussion({ sid, isMember, refresh, open, toast }) {
  // the list may be behind (just joined on another device): ask again before saying no
  if (!isMember(sid)) await refresh();
  if (!isMember(sid)) {
    toast('Comments are in a private group. Ask a channel admin for an invite.');
    return;
  }
  await open(sid);
}

/**
 * Choose a large group by name (the app never shows ids): the ones this account may link, which the
 * relay limits to groups it owns or admins.
 * @param {object[]} o.spaces     this account's space summaries
 * @param {string} o.none         label of the empty choice
 * @param {string} [o.current]    the group linked now: kept even if this account can't link it, so
 *   saving doesn't drop it
 */
export function groupPicker({ el, spaces, none, current = '' }) {
  const select = el('select', 'text-input');
  const add = (value, label) => { const o = el('option', '', label); o.value = value; select.append(o); };
  add('', none);
  const mine = spaces.filter((s) => s.kind === 'group' && (s.role === 'owner' || s.role === 'admin'));
  for (const g of mine) {
    const twin = mine.some((o) => o !== g && o.name === g.name);
    add(g.id, twin ? `${g.name} (${g.members} members, ${g.id.slice(-4)})` : g.name);
  }
  if (current && !mine.some((g) => g.id === current)) {
    add(current, spaces.find((s) => s.id === current)?.name || 'Current group (you don’t manage it)');
  }
  select.value = current;
  return select;
}
