// What people wrote (messages, names, posts, statuses, bot buttons, files, polls, link cards) is
// never run through the interface translator (@infinitum/i18n): it rewrites rendered text that
// matches an English UI string, so a message reading "Cancel" would otherwise show as "Отмена".
// Elements with one of these classes are marked translate="no"; other user text is marked at the
// place it is drawn with userText(). (`.preview` lines mix both, e.g. "You: " and the message, so
// they are marked part by part.)

export const USER_TEXT_CLASSES = [
  'msg-text', 'msg-from', 'msg-link', 'quote-text', 'quote-from', 'contact-name', 'pin-text',
  'file-name', 'shared-link', 'poll-label', 'poll-q', 'spoiler', 'reply-chip', 'tr-original',
  'wa-title', 'wa-sub', 'wa-about',
  'sp-author', 'sp-text', 'sp-ad-title', 'sp-ad-body', 'sp-ad-label',
  'st-big', 'st-caption',
  'bot-about', 'bot-btn', 'bot-key',
  'ev-title', 'ev-place', 'ev-note',
  'tile-name', 'phone-item-text',
];
const RE = new RegExp(`(^|\\s)(${USER_TEXT_CLASSES.join('|')})(\\s|$)`);

/** Whether a class list marks user text. */
export const isUserTextClass = (cls) => Boolean(cls) && RE.test(cls);

/** Mark a node as user text (left alone by the interface translator) and return it. */
export function userText(node) {
  node.setAttribute('translate', 'no');
  return node;
}

/** Mark it when its classes say it holds user text. */
export function markByClass(node, cls) {
  if (isUserTextClass(cls)) node.setAttribute('translate', 'no');
  return node;
}
