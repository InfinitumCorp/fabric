// Community links with a way to remove one. Shown in Channel tools.
// Both sides use the same rows: the announcement channel lists its groups, and a linked group lists
// the communities it is in (public/spaces.js).

function linkList({ el, btn, toast, empty }) {
  const ul = el('ul', 'fwd-list link-list');
  const none = () => el('li', 'muted small', empty);
  const add = (name, unlink) => {
    const li = el('li');
    const remove = btn('ghost small', 'Remove', async () => {
      remove.disabled = true;
      try {
        await unlink();
      } catch (e) {
        remove.disabled = false;
        toast(e.message || 'Could not remove the link.');
        return;
      }
      li.remove();
      if (!ul.childElementCount) ul.append(none());
    });
    li.append(el('span', 'contact-name', name), remove);
    ul.append(li);
  };
  return { ul, add, done: () => { if (!ul.childElementCount) ul.append(none()); } };
}

/**
 * The groups of a community, for its admins. Returns a list that fills itself in.
 * @param {(msg: object) => Promise<object>} o.request  relay request; rejects with the relay's error
 * @param {(sid: string) => string|undefined} o.nameOf  a group's name, if this account is in it
 */
export function communityGroups({ id, el, btn, request, toast, nameOf }) {
  const { ul, add, done } = linkList({ el, btn, toast, empty: 'No linked groups.' });
  request({ type: 'space_community_get', id }).then(({ community }) => {
    // an admin of the channel need not be in the group
    for (const sid of community.groups) add(nameOf(sid) || sid, () => request({ type: 'space_community_unlink', id, sid }));
    done();
  }).catch((e) => ul.append(el('li', 'muted small', e.message || 'Could not load the groups.')));
  return ul;
}

/**
 * The communities a group is linked to, for the group's admins.
 * @param {{ id: string, name: string }[]} o.communities  from the group's summary
 * @param {() => void} [o.onRemoved]  called after each removal
 */
export function groupCommunities({ sid, communities, el, btn, request, toast, onRemoved }) {
  const { ul, add, done } = linkList({ el, btn, toast, empty: 'Not in a community.' });
  for (const c of communities || []) {
    add(c.name, async () => {
      await request({ type: 'space_community_unlink', id: c.id, sid });
      onRemoved?.();
    });
  }
  done();
  return ul;
}

/**
 * What Save does with the community fields of a channel's tools. Rejects with the reason.
 * @param {{ id: string, community?: string|null }} o.space  the channel; learns the id of a
 *   community made here, so saving again after a refused link doesn't try to make a second one
 * @param {string} o.name  name for a new community (ignored once the channel has one)
 * @param {string} o.sid   id of a large group to link
 * @param {(msg: object) => Promise<object>} o.request
 */
export async function saveCommunity({ space, name, sid, request }) {
  const group = sid.trim();
  if (!space.community) {
    if (!name.trim()) {
      if (group) throw new Error('Name the community to link a group to it.');
      return;
    }
    const { community } = await request({ type: 'space_community_create', name: name.trim(), announce: space.id });
    space.community = community.id;
  }
  if (group) await request({ type: 'space_community_link', id: space.community, sid: group });
}
