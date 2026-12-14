// The large groups linked to a community, with a way to take one out. Shown in the announcement
// channel's tools to the community's admins (public/spaces.js).

/**
 * Returns a list that fills itself in.
 * @param {(msg: object) => Promise<object>} o.request  relay request; rejects with the relay's error
 * @param {(sid: string) => string|undefined} o.nameOf  a group's name, if this account is in it
 */
export function communityGroups({ id, el, btn, request, toast, nameOf }) {
  const ul = el('ul', 'fwd-list');
  const none = () => el('li', 'muted small', 'No linked groups.');
  request({ type: 'space_community_get', id }).then(({ community }) => {
    for (const sid of community.groups) {
      const li = el('li');
      const name = nameOf(sid) || sid; // an admin of the channel need not be in the group
      const remove = btn('ghost small', 'Remove', async () => {
        remove.disabled = true;
        try {
          await request({ type: 'space_community_unlink', id, sid });
        } catch (e) {
          remove.disabled = false;
          toast(e.message || 'Could not remove the group.');
          return;
        }
        li.remove();
        if (!ul.childElementCount) ul.append(none());
      });
      li.append(el('span', 'contact-name', name), remove);
      ul.append(li);
    }
    if (!ul.childElementCount) ul.append(none());
  }).catch((e) => ul.append(el('li', 'muted small', e.message || 'Could not load the groups.')));
  return ul;
}
