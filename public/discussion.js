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
