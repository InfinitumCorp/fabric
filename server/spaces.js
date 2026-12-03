// Large groups and channels on the relay (see shared/spaces.js for the model and its privacy
// trade-off). The relay holds members, roles, invites, posts, reaction and view counts. Bodies of
// private spaces are ciphertext it can't open; bodies of public channels are plaintext.

import { createHash, randomBytes } from 'node:crypto';
import { isValidHandle } from '../shared/crypto.js';
import { TIERS } from '../shared/tiers.js';
import {
  SPACE_ID_RE, INVITE_RE, KINDS, TOPICS, REACTIONS, MAX_ADMINS, RESTRICT_MAX, RESTRICT_FOREVER, can, postBody, cleanName, cleanAbout, channelHandle,
} from '../shared/spaces.js';
import { slowAllows, cleanSlow, communityName, COMMUNITY_ID_RE } from '../shared/parity.js';

const MAX_CHANNEL_SUBSCRIBERS = 5_000_000;
const PAGE = 50;
const EDIT_WINDOW_MS = 2 * 86_400_000;
const MAX_PINS = 50;
const UNREAD_CAP = 999;
const MAX_TOPICS = 200;
const MAX_TOPIC_TITLE_BYTES = 512;
const rid = (n = 16) => randomBytes(n).toString('base64url');
const err = (message, status = 400) => Object.assign(new Error(message), { status });

export function createSpaces({ store, entitlements, log = () => {}, now = () => Date.now(), push = () => {}, secret }) {
  const db = store.db;
  db.exec(`
CREATE TABLE IF NOT EXISTS spaces (id TEXT PRIMARY KEY, kind TEXT NOT NULL, visibility TEXT NOT NULL, handle TEXT UNIQUE,
  name TEXT NOT NULL, about TEXT NOT NULL DEFAULT '', topic TEXT, owner TEXT NOT NULL, created_at INTEGER NOT NULL,
  epoch INTEGER NOT NULL DEFAULT 0, ads INTEGER NOT NULL DEFAULT 1);
CREATE INDEX IF NOT EXISTS spaces_owner ON spaces (owner);
CREATE TABLE IF NOT EXISTS space_members (sid TEXT NOT NULL, handle TEXT NOT NULL, role TEXT NOT NULL, joined_at INTEGER NOT NULL, PRIMARY KEY (sid, handle));
CREATE INDEX IF NOT EXISTS space_members_handle ON space_members (handle);
CREATE TABLE IF NOT EXISTS space_bans (sid TEXT NOT NULL, handle TEXT NOT NULL, PRIMARY KEY (sid, handle));
CREATE TABLE IF NOT EXISTS space_invites (code TEXT PRIMARY KEY, sid TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
  expires_at INTEGER, max_uses INTEGER, uses INTEGER NOT NULL DEFAULT 0, revoked INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS space_invites_sid ON space_invites (sid);
CREATE TABLE IF NOT EXISTS space_posts (seq INTEGER PRIMARY KEY AUTOINCREMENT, sid TEXT NOT NULL, id TEXT NOT NULL UNIQUE, author TEXT NOT NULL,
  body TEXT NOT NULL, at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, views INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS space_posts_sid ON space_posts (sid, seq);
CREATE INDEX IF NOT EXISTS space_posts_author ON space_posts (author);
CREATE TABLE IF NOT EXISTS space_reactions (seq INTEGER NOT NULL, handle TEXT NOT NULL, emoji TEXT NOT NULL, PRIMARY KEY (seq, handle));
CREATE TABLE IF NOT EXISTS space_views (seq INTEGER NOT NULL, viewer TEXT NOT NULL, PRIMARY KEY (seq, viewer));
`);
  // databases made before the per-account storage cap: add the size column and fill it in once
  if (!db.prepare('PRAGMA table_info(space_posts)').all().some((c) => c.name === 'bytes')) {
    db.exec('ALTER TABLE space_posts ADD COLUMN bytes INTEGER NOT NULL DEFAULT 0; UPDATE space_posts SET bytes = length(CAST(body AS BLOB)) WHERE deleted = 0;');
  }
  const postCols = new Set(db.prepare('PRAGMA table_info(space_posts)').all().map((c) => c.name));
  if (!postCols.has('edited')) db.exec('ALTER TABLE space_posts ADD COLUMN edited INTEGER');
  if (!postCols.has('pinned')) db.exec('ALTER TABLE space_posts ADD COLUMN pinned INTEGER; CREATE INDEX IF NOT EXISTS space_posts_pinned ON space_posts (sid, pinned) WHERE pinned IS NOT NULL;');
  // where each member has read up to (posts after it, by others, are unread)
  if (!db.prepare('PRAGMA table_info(space_members)').all().some((c) => c.name === 'read_seq')) {
    db.exec('ALTER TABLE space_members ADD COLUMN read_seq INTEGER NOT NULL DEFAULT 0; UPDATE space_members SET read_seq = COALESCE((SELECT MAX(seq) FROM space_posts p WHERE p.sid = space_members.sid), 0);');
  }
  if (!db.prepare('PRAGMA table_info(space_members)').all().some((c) => c.name === 'muted')) {
    db.exec('ALTER TABLE space_members ADD COLUMN muted INTEGER NOT NULL DEFAULT 0');
  }
  // an admin can stop one member posting in a large group until a time (RESTRICT_FOREVER: until lifted)
  if (!db.prepare('PRAGMA table_info(space_members)').all().some((c) => c.name === 'restricted_until')) {
    db.exec('ALTER TABLE space_members ADD COLUMN restricted_until INTEGER');
  }
  const spaceCols = new Set(db.prepare('PRAGMA table_info(spaces)').all().map((c) => c.name));
  for (const [name, ddl] of [
    ['slow_seconds', 'slow_seconds INTEGER NOT NULL DEFAULT 0'],
    ['protected', 'protected INTEGER NOT NULL DEFAULT 0'],
    ['requests', 'requests INTEGER NOT NULL DEFAULT 0'],
    ['discussion', 'discussion TEXT'],
    ['community', 'community TEXT'],
    ['forum', 'forum INTEGER NOT NULL DEFAULT 0'],
    // large groups: may ordinary members post? (off: only the owner and admins, like Telegram's "Send messages" permission)
    ['members_post', 'members_post INTEGER NOT NULL DEFAULT 1'],
  ]) if (!spaceCols.has(name)) db.exec(`ALTER TABLE spaces ADD COLUMN ${ddl}`);
  // topics (forum threads) in large groups; a title is sealed under the space key like a post
  if (!postCols.has('topic')) db.exec('ALTER TABLE space_posts ADD COLUMN topic INTEGER; CREATE INDEX IF NOT EXISTS space_posts_topic ON space_posts (sid, topic, seq);');
  db.exec(`CREATE TABLE IF NOT EXISTS space_topics (id INTEGER PRIMARY KEY AUTOINCREMENT, sid TEXT NOT NULL, title TEXT NOT NULL,
  by_handle TEXT NOT NULL, created_at INTEGER NOT NULL, closed INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS space_topics_sid ON space_topics (sid);`);
  db.exec(`
CREATE TABLE IF NOT EXISTS space_requests (sid TEXT NOT NULL, handle TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (sid, handle));
CREATE TABLE IF NOT EXISTS communities (id TEXT PRIMARY KEY, name TEXT NOT NULL, announce TEXT NOT NULL, owner TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS community_groups (community TEXT NOT NULL, sid TEXT NOT NULL, PRIMARY KEY (community, sid));
`);
  const q = (sql) => db.prepare(sql);
  /** Bytes of this account's live posts in large groups and channels (what the plan's storage covers). */
  const postBytes = (handle) => q('SELECT COALESCE(SUM(bytes), 0) AS n FROM space_posts WHERE author = ? AND deleted = 0').get(String(handle)).n;
  const space = (sid) => (SPACE_ID_RE.test(String(sid)) ? q('SELECT * FROM spaces WHERE id = ?').get(sid) : null);
  const roleOf = (sid, h) => q('SELECT role FROM space_members WHERE sid = ? AND handle = ?').get(sid, h)?.role || null;
  const count = (sid) => q('SELECT COUNT(*) AS n FROM space_members WHERE sid = ?').get(sid).n;
  // a view is counted once per reader, under a hash that differs per space (not linkable across spaces)
  const viewerId = (sid, h) => createHash('sha256').update(`${secret}|${sid}|${h}`).digest('base64url').slice(0, 22);

  function need(sid, me, action) {
    const s = space(sid);
    if (!s) throw err('unknown space', 404);
    const role = roleOf(s.id, me);
    if (!role) throw err('not a member', 403);
    if (!can(role, action, s.kind)) throw err('not allowed', 403);
    return { s, role };
  }

  /** Until when this member may not post (ms), or 0. */
  const restrictedUntil = (sid, me) => {
    const u = Number(q('SELECT restricted_until FROM space_members WHERE sid = ? AND handle = ?').get(sid, me)?.restricted_until) || 0;
    return u > now() ? u : 0;
  };
  /** Throws unless `me` (holding `role`) may write in large group `s` right now. Admins always may. */
  function mayWrite(s, me, role) {
    if (role !== 'member' || s.kind !== 'group') return;
    if (!s.members_post) throw err('only admins can post in this group', 403);
    if (restrictedUntil(s.id, me)) throw err('an admin has stopped you posting in this group for now', 403);
  }

  const topSeq = (sid) => q('SELECT MAX(seq) AS n FROM space_posts WHERE sid = ?').get(sid).n || 0;

  const mutedFor = (sid, me) => Boolean(q('SELECT muted FROM space_members WHERE sid = ? AND handle = ?').get(sid, me)?.muted);

  // capped, so a busy channel costs one bounded index walk
  function unreadOf(sid, me) {
    const m = q('SELECT read_seq FROM space_members WHERE sid = ? AND handle = ?').get(sid, me);
    if (!m) return 0;
    return q(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM space_posts WHERE sid = ? AND seq > ? AND deleted = 0 AND author != ? LIMIT ${UNREAD_CAP})`).get(sid, m.read_seq, me).n;
  }

  function summary(s, me) {
    const last = q('SELECT seq, at FROM space_posts WHERE sid = ? AND deleted = 0 ORDER BY seq DESC LIMIT 1').get(s.id);
    return {
      id: s.id, kind: s.kind, visibility: s.visibility, handle: s.handle, name: s.name, about: s.about, topic: s.topic,
      owner: s.kind === 'group' || roleOf(s.id, me) !== 'member' ? s.owner : undefined,
      epoch: s.epoch, ads: Boolean(s.ads), members: count(s.id), role: me ? roleOf(s.id, me) : null,
      lastSeq: last?.seq || 0, lastAt: last?.at || s.created_at, createdAt: s.created_at,
      ...(me && roleOf(s.id, me) ? {
        unread: unreadOf(s.id, me), ...(mutedFor(s.id, me) ? { muted: true } : {}),
        ...(restrictedUntil(s.id, me) ? { restrictedUntil: restrictedUntil(s.id, me) } : {}),
      } : {}),
      e2ee: s.visibility === 'private',
      slow: Number(s.slow_seconds) || 0,
      protected: Boolean(s.protected),
      requests: Boolean(s.requests),
      discussion: s.discussion || null,
      community: s.community || null,
      forum: Boolean(s.forum),
      ...(s.kind === 'group' ? { membersPost: s.members_post !== 0 } : {}),
    };
  }

  const topicRow = (sid, id) => (Number.isInteger(id) && id > 0 ? q('SELECT * FROM space_topics WHERE id = ? AND sid = ?').get(id, sid) : null);
  function topicOut(t) {
    const last = q('SELECT seq, at FROM space_posts WHERE sid = ? AND topic = ? AND deleted = 0 ORDER BY seq DESC LIMIT 1').get(t.sid, t.id);
    const n = q('SELECT COUNT(*) AS n FROM space_posts WHERE sid = ? AND topic = ? AND deleted = 0').get(t.sid, t.id).n;
    return {
      id: t.id, sid: t.sid, title: JSON.parse(t.title), by: t.by_handle, at: t.created_at, closed: Boolean(t.closed),
      count: n, lastSeq: last?.seq || 0, lastAt: last?.at || t.created_at,
    };
  }
  /** A sealed topic title: the same { e, iv, ct } shape as a private post, small. */
  function topicTitle(s, title) {
    const b = postBody(title, 'private', MAX_TOPIC_TITLE_BYTES);
    if (!b) throw err('topic title: a sealed { e, iv, ct } under the space key');
    if (b.e !== s.epoch) throw err('stale key epoch', 409);
    return JSON.stringify(b);
  }
  /** Delete posts (and their pins and reactions) matching a WHERE clause on space_posts. */
  function dropPosts(where, ...args) {
    q(`DELETE FROM space_reactions WHERE seq IN (SELECT seq FROM space_posts WHERE ${where})`).run(...args);
    q(`UPDATE space_posts SET deleted = 1, body = '{}', bytes = 0, pinned = NULL WHERE deleted = 0 AND ${where}`).run(...args);
  }

  function postOut(p, me) {
    const r = q('SELECT emoji, COUNT(*) AS n FROM space_reactions WHERE seq = ? GROUP BY emoji').all(p.seq);
    const mine = me ? q('SELECT emoji FROM space_reactions WHERE seq = ? AND handle = ?').get(p.seq, me)?.emoji || null : null;
    const s = space(p.sid);
    return {
      seq: p.seq, id: p.id, sid: p.sid, at: p.at, views: p.views, ...(p.edited ? { edited: p.edited } : {}), ...(p.pinned ? { pinned: true } : {}), ...(p.topic ? { topic: p.topic } : {}),
      // channels speak as the channel; who of the admins posted is shown to admins only
      author: s.kind === 'group' || (me && roleOf(s.id, me) && roleOf(s.id, me) !== 'member') ? p.author : null,
      body: JSON.parse(p.body), reactions: Object.fromEntries(r.map((x) => [x.emoji, x.n])), mine,
    };
  }

  function membersOf(sid) { return q('SELECT handle FROM space_members WHERE sid = ?').all(sid).map((r) => r.handle); }

  function communityOut(id, me) {
    const c = q('SELECT * FROM communities WHERE id = ?').get(id);
    if (!c) return null;
    const groups = q('SELECT sid FROM community_groups WHERE community = ?').all(id).map((r) => r.sid);
    return { id: c.id, name: c.name, announce: c.announce, owner: c.owner === me ? c.owner : undefined, groups, createdAt: c.created_at };
  }

  // ---------- operations (me = the caller's handle) ----------
  const ops = {
    create(me, { kind, visibility, name, about, topic, handle }) {
      if (!KINDS.includes(kind)) throw err('kind: group or channel');
      if (!['public', 'private'].includes(visibility)) throw err('visibility: public or private');
      if (kind === 'group' && visibility === 'public') throw err('groups are private (end-to-end encrypted); make a public channel instead');
      const n = cleanName(name);
      if (!n) throw err('name required');
      const ent = entitlements(me);
      if (kind === 'channel') {
        const owned = q("SELECT COUNT(*) AS n FROM spaces WHERE owner = ? AND kind = 'channel'").get(me).n;
        if (owned >= ent.ownedChannels) throw err(`your plan allows ${ent.ownedChannels} channels`, 402);
      }
      let h = null;
      if (visibility === 'public') {
        h = channelHandle(handle);
        if (!h) throw err('a public channel needs an address like +name.veil (2-24 letters, digits or _)');
        if (store.getList(h) || q('SELECT 1 FROM spaces WHERE handle = ?').get(h)) throw err('that address is taken', 409);
      }
      if (topic != null && !TOPICS.includes(topic)) throw err('unknown topic');
      const id = rid(16);
      store.tx(() => {
        q('INSERT INTO spaces (id, kind, visibility, handle, name, about, topic, owner, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, kind, visibility, h, n, cleanAbout(about), topic ?? null, me, now());
        q("INSERT INTO space_members (sid, handle, role, joined_at) VALUES (?, ?, 'owner', ?)").run(id, me, now());
      });
      log(`[spaces] ${me} made a ${visibility} ${kind}`);
      return { space: summary(space(id), me) };
    },

    list(me) {
      const rows = q('SELECT s.* FROM spaces s JOIN space_members m ON m.sid = s.id WHERE m.handle = ?').all(me);
      return { spaces: rows.map((s) => summary(s, me)) };
    },

    get(me, { sid }) { return { space: summary(need(sid, me, 'read').s, me) }; },

    /** Look up a public channel by its address, or a private space by an invite code. */
    resolve(me, { handle, invite }) {
      if (invite != null) {
        const inv = INVITE_RE.test(String(invite)) && q('SELECT * FROM space_invites WHERE code = ?').get(invite);
        if (!inv || inv.revoked || (inv.expires_at && inv.expires_at < now()) || (inv.max_uses && inv.uses >= inv.max_uses)) throw err('invite link expired or revoked', 404);
        const s = space(inv.sid);
        return { space: { ...summary(s, me), owner: undefined } };
      }
      const h = channelHandle(handle);
      const s = h && q("SELECT * FROM spaces WHERE handle = ? AND visibility = 'public'").get(h);
      if (!s) throw err('no public channel at that address', 404);
      return { space: summary(s, me) };
    },

    join(me, { handle, invite }) {
      let s; let inv = null;
      if (invite != null) {
        inv = INVITE_RE.test(String(invite)) && q('SELECT * FROM space_invites WHERE code = ?').get(invite);
        if (!inv || inv.revoked || (inv.expires_at && inv.expires_at < now()) || (inv.max_uses && inv.uses >= inv.max_uses)) throw err('invite link expired or revoked', 404);
        s = space(inv.sid);
      } else {
        const h = channelHandle(handle);
        s = h && q("SELECT * FROM spaces WHERE handle = ? AND visibility = 'public'").get(h);
        if (!s) throw err('no public channel at that address', 404);
      }
      if (q('SELECT 1 FROM space_bans WHERE sid = ? AND handle = ?').get(s.id, me)) throw err('you were removed from this space', 403);
      if (!roleOf(s.id, me)) {
        if (Number(s.requests) === 1) {
          q('INSERT OR IGNORE INTO space_requests (sid, handle, at) VALUES (?, ?, ?)').run(s.id, me, now());
          push([s.owner], { type: 'space_request', sid: s.id, handle: me });
          return { requested: true, space: summary(s, me) };
        }
        const cap = s.kind === 'group' ? entitlements(s.owner).groupMembers : MAX_CHANNEL_SUBSCRIBERS;
        if (count(s.id) >= cap) throw err(`this group is full (${cap.toLocaleString('en-US')} members on its owner's plan)`, 409);
        store.tx(() => {
          q("INSERT INTO space_members (sid, handle, role, joined_at, read_seq) VALUES (?, ?, 'member', ?, ?)").run(s.id, me, now(), topSeq(s.id));
          if (inv) q('UPDATE space_invites SET uses = uses + 1 WHERE code = ?').run(inv.code);
        });
        if (s.kind === 'group') push(membersOf(s.id), { type: 'space_member', sid: s.id, handle: me, op: 'join' });
      }
      return { space: summary(s, me) };
    },

    leave(me, { sid }) {
      const { s, role } = need(sid, me, 'leave');
      if (role === 'owner') throw err('the owner can delete the space but not leave it');
      q('DELETE FROM space_members WHERE sid = ? AND handle = ?').run(s.id, me);
      if (s.kind === 'group') push(membersOf(s.id), { type: 'space_member', sid: s.id, handle: me, op: 'leave' });
      return { left: true, rotate: s.visibility === 'private' };
    },

    edit(me, { sid, name, about, topic, ads, slow, protected: locked, requests: ask, discussion, forum, membersPost }) {
      const { s } = need(sid, me, 'edit');
      if (membersPost !== undefined && s.kind !== 'group') throw err('who may post is set for large groups');
      if (forum !== undefined && forum && s.kind !== 'group') throw err('topics are for large groups');
      if (topic !== undefined && topic !== null && !TOPICS.includes(topic)) throw err('unknown topic');
      let discussionId = s.discussion || null;
      if (discussion !== undefined) {
        if (discussion === null || discussion === '') discussionId = null;
        else {
          const d = space(discussion);
          const role = d && roleOf(d.id, me);
          if (!d || d.kind !== 'group' || (role !== 'owner' && role !== 'admin')) throw err('discussion is a large group you admin');
          discussionId = d.id;
        }
      }
      const slowSeconds = slow === undefined ? (Number(s.slow_seconds) || 0) : cleanSlow(slow);
      if (slowSeconds === null) throw err('slow mode is 0 to 3600 seconds');
      q('UPDATE spaces SET name = ?, about = ?, topic = ?, ads = ?, slow_seconds = ?, protected = ?, requests = ?, discussion = ? WHERE id = ?').run(
        name !== undefined ? cleanName(name) || s.name : s.name, about !== undefined ? cleanAbout(about) : s.about,
        topic !== undefined ? topic : s.topic, ads !== undefined ? (ads ? 1 : 0) : s.ads,
        slowSeconds, locked === undefined ? (s.protected ? 1 : 0) : (locked ? 1 : 0),
        ask === undefined ? (s.requests ? 1 : 0) : (ask ? 1 : 0), discussionId, s.id);
      if (forum !== undefined && Boolean(forum) !== Boolean(s.forum)) {
        q('UPDATE spaces SET forum = ? WHERE id = ?').run(forum ? 1 : 0, s.id);
        push(membersOf(s.id), { type: 'space_forum', sid: s.id, forum: Boolean(forum) });
      }
      if (membersPost !== undefined && Boolean(membersPost) !== (s.members_post !== 0)) {
        q('UPDATE spaces SET members_post = ? WHERE id = ?').run(membersPost ? 1 : 0, s.id);
        push(membersOf(s.id), { type: 'space_members_post', sid: s.id, membersPost: Boolean(membersPost) });
      }
      return { space: summary(space(s.id), me) };
    },

    requests(me, { sid }) {
      const { s } = need(sid, me, 'invite');
      return { requests: q('SELECT handle, at FROM space_requests WHERE sid = ? ORDER BY at').all(s.id) };
    },

    request_decide(me, { sid, handle, accept }) {
      const { s } = need(sid, me, 'invite');
      if (!isValidHandle(handle)) throw err('bad handle');
      const row = q('SELECT 1 FROM space_requests WHERE sid = ? AND handle = ?').get(s.id, handle);
      if (!row) throw err('no such request', 404);
      if (accept === true && q('SELECT 1 FROM space_bans WHERE sid = ? AND handle = ?').get(s.id, handle)) {
        q('DELETE FROM space_requests WHERE sid = ? AND handle = ?').run(s.id, handle);
        throw err('they were removed from this space; unban them first', 403);
      }
      if (accept === true && !roleOf(s.id, handle)) {
        // the same cap as joining; the request stays until there is room
        const cap = s.kind === 'group' ? entitlements(s.owner).groupMembers : MAX_CHANNEL_SUBSCRIBERS;
        if (count(s.id) >= cap) throw err(`this group is full (${cap.toLocaleString('en-US')} members on its owner's plan)`, 409);
      }
      q('DELETE FROM space_requests WHERE sid = ? AND handle = ?').run(s.id, handle);
      if (accept === true && !roleOf(s.id, handle)) {
        q("INSERT INTO space_members (sid, handle, role, joined_at, read_seq) VALUES (?, ?, 'member', ?, ?)").run(s.id, handle, now(), topSeq(s.id));
        // group members see each other; channel subscribers don't, so only the new one is told
        push(s.kind === 'group' ? membersOf(s.id) : [handle], { type: 'space_member', sid: s.id, handle, op: 'join' });
      }
      return { handle, accepted: accept === true };
    },

    community_create(me, { name, announce }) {
      const { s } = need(announce, me, 'edit');
      if (s.kind !== 'channel') throw err('a community is announced by a channel');
      const n = communityName(name);
      if (!n) throw err('name required');
      const id = `c${rid(12)}`;
      store.tx(() => {
        q('INSERT INTO communities (id, name, announce, owner, created_at) VALUES (?, ?, ?, ?, ?)').run(id, n, s.id, me, now());
        q('UPDATE spaces SET community = ? WHERE id = ?').run(id, s.id);
      });
      return { community: communityOut(id, me) };
    },

    community_link(me, { id, sid }) {
      if (!COMMUNITY_ID_RE.test(String(id))) throw err('bad community');
      const c = q('SELECT * FROM communities WHERE id = ?').get(id);
      if (!c) throw err('unknown community', 404);
      const announceRole = roleOf(c.announce, me);
      if (announceRole !== 'owner' && announceRole !== 'admin') throw err('not allowed', 403);
      const { s } = need(sid, me, 'edit');
      if (s.kind !== 'group') throw err('link a large group');
      q('INSERT OR IGNORE INTO community_groups (community, sid) VALUES (?, ?)').run(id, s.id);
      return { community: communityOut(id, me) };
    },

    community_get(me, { id }) {
      if (!COMMUNITY_ID_RE.test(String(id))) throw err('bad community');
      const c = q('SELECT * FROM communities WHERE id = ?').get(id);
      if (!c) throw err('unknown community', 404);
      const inAnnounce = roleOf(c.announce, me);
      const groups = q('SELECT sid FROM community_groups WHERE community = ?').all(id).map((r) => r.sid);
      const inGroup = groups.some((sid) => roleOf(sid, me));
      if (!inAnnounce && !inGroup) throw err('not a member', 403);
      return { community: communityOut(id, me) };
    },

    remove_space(me, { sid }) {
      const { s } = need(sid, me, 'delete_space');
      const members = membersOf(s.id);
      store.tx(() => {
        for (const t of ['space_members', 'space_bans', 'space_invites', 'space_requests', 'community_groups', 'space_topics']) q(`DELETE FROM ${t} WHERE sid = ?`).run(s.id);
        q('UPDATE spaces SET discussion = NULL WHERE discussion = ?').run(s.id);
        // a community is announced by its channel; without the channel there is no community
        for (const { id } of q('SELECT id FROM communities WHERE announce = ?').all(s.id)) {
          q('DELETE FROM community_groups WHERE community = ?').run(id);
          q('UPDATE spaces SET community = NULL WHERE community = ?').run(id);
          q('DELETE FROM communities WHERE id = ?').run(id);
        }
        q('DELETE FROM space_reactions WHERE seq IN (SELECT seq FROM space_posts WHERE sid = ?)').run(s.id);
        q('DELETE FROM space_views WHERE seq IN (SELECT seq FROM space_posts WHERE sid = ?)').run(s.id);
        q('DELETE FROM space_posts WHERE sid = ?').run(s.id);
        q('DELETE FROM spaces WHERE id = ?').run(s.id);
      });
      push(members, { type: 'space_gone', sid: s.id });
      return { deleted: true };
    },

    invite_create(me, { sid, expiresIn, maxUses }) {
      const { s } = need(sid, me, 'invite');
      const exp = expiresIn == null ? null : Number(expiresIn);
      const max = maxUses == null ? null : Number(maxUses);
      if (exp !== null && !(exp >= 60_000 && exp <= 365 * 86400_000)) throw err('expiresIn: 1 minute to 1 year, in ms');
      if (max !== null && !(Number.isInteger(max) && max >= 1 && max <= 1e6)) throw err('maxUses: 1 to 1,000,000');
      const code = rid(16);
      q('INSERT INTO space_invites (code, sid, created_by, created_at, expires_at, max_uses) VALUES (?, ?, ?, ?, ?, ?)').run(code, s.id, me, now(), exp ? now() + exp : null, max);
      return { invite: { code, expiresAt: exp ? now() + exp : null, maxUses: max, uses: 0 } };
    },

    invites(me, { sid }) {
      const { s } = need(sid, me, 'invite');
      return { invites: q('SELECT code, created_at AS createdAt, expires_at AS expiresAt, max_uses AS maxUses, uses, revoked FROM space_invites WHERE sid = ? ORDER BY created_at DESC LIMIT 100').all(s.id).map((i) => ({ ...i, revoked: Boolean(i.revoked) })) };
    },

    invite_revoke(me, { sid, code }) {
      const { s } = need(sid, me, 'invite');
      q('UPDATE space_invites SET revoked = 1 WHERE sid = ? AND code = ?').run(s.id, String(code));
      return { revoked: true };
    },

    members(me, { sid, offset = 0 }) {
      const { s, role } = need(sid, me, 'read');
      // channel subscriber lists are for admins only; group members see each other
      if (s.kind === 'channel' && role === 'member') throw err('only admins see the subscriber list', 403);
      const rows = q("SELECT handle, role, joined_at AS joinedAt, restricted_until AS ru FROM space_members WHERE sid = ? ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, joined_at LIMIT 200 OFFSET ?").all(s.id, Math.max(0, Number(offset) | 0));
      // only admins learn who is restricted
      const t = now();
      const members = rows.map(({ ru, ...m }) => (role !== 'member' && ru > t ? { ...m, restrictedUntil: ru } : m));
      return { members, total: count(s.id) };
    },

    role(me, { sid, handle, role }) {
      const { s } = need(sid, me, 'promote');
      if (!['admin', 'member'].includes(role)) throw err('role: admin or member');
      const cur = roleOf(s.id, handle);
      if (!cur) throw err('not a member');
      if (cur === 'owner') throw err('the owner stays the owner');
      if (role === 'admin' && q("SELECT COUNT(*) AS n FROM space_members WHERE sid = ? AND role = 'admin'").get(s.id).n >= MAX_ADMINS) throw err(`up to ${MAX_ADMINS} admins`);
      q('UPDATE space_members SET role = ? WHERE sid = ? AND handle = ?').run(role, s.id, handle);
      push([handle], { type: 'space_role', sid: s.id, role });
      return { handle, role };
    },

    remove(me, { sid, handle }) {
      const { s, role } = need(sid, me, 'remove');
      const theirs = roleOf(s.id, handle);
      if (!theirs) throw err('not a member');
      if (theirs === 'owner' || (theirs === 'admin' && role !== 'owner')) throw err('not allowed', 403);
      store.tx(() => {
        q('DELETE FROM space_members WHERE sid = ? AND handle = ?').run(s.id, handle);
        q('INSERT OR IGNORE INTO space_bans (sid, handle) VALUES (?, ?)').run(s.id, handle);
      });
      push([handle], { type: 'space_gone', sid: s.id });
      // the relay stops serving them at once; for private spaces the admin's device rotates the key
      return { removed: handle, rotate: s.visibility === 'private' };
    },

    unban(me, { sid, handle }) {
      const { s } = need(sid, me, 'remove');
      q('DELETE FROM space_bans WHERE sid = ? AND handle = ?').run(s.id, String(handle));
      return { unbanned: handle };
    },

    /**
     * Stop one member posting in a large group for `seconds` (RESTRICT_MAX at most), until lifted
     * (`seconds: 'forever'`), or lift it (`seconds: 0`). They stay a member and keep reading.
     */
    restrict(me, { sid, handle, seconds }) {
      const { s, role } = need(sid, me, 'remove');
      if (s.kind !== 'group') throw err('only large groups restrict members; channel subscribers never post');
      const theirs = roleOf(s.id, handle);
      if (!theirs) throw err('not a member');
      if (theirs === 'owner' || (theirs === 'admin' && role !== 'owner')) throw err('not allowed', 403);
      if (theirs === 'admin') throw err('make them a member first');
      let until = null;
      if (seconds === 'forever') until = RESTRICT_FOREVER;
      else if (seconds !== 0) {
        if (!Number.isInteger(seconds) || seconds < 60 || seconds > RESTRICT_MAX) throw err('seconds: 0 (lift), 60 to 366 days, or "forever"');
        until = now() + seconds * 1000;
      }
      q('UPDATE space_members SET restricted_until = ? WHERE sid = ? AND handle = ?').run(until, s.id, handle);
      push([handle], { type: 'space_restricted', sid: s.id, until: until || 0 });
      return { handle, restrictedUntil: until || 0 };
    },

    /** A new key epoch (private spaces). The admin's device sends the new key to members itself. */
    rotate(me, { sid }) {
      const { s } = need(sid, me, 'rotate');
      if (s.visibility !== 'private') throw err('public channels have no key');
      q('UPDATE spaces SET epoch = epoch + 1 WHERE id = ?').run(s.id);
      const epoch = space(s.id).epoch;
      push(membersOf(s.id), { type: 'space_epoch', sid: s.id, epoch });
      return { epoch, members: membersOf(s.id) };
    },

    post(me, { sid, id, body, topic }) {
      const { s, role } = need(sid, me, 'post');
      mayWrite(s, me, role);
      let topicId = null;
      if (topic != null && topic !== 0) {
        if (!Number.isInteger(topic) || topic < 0) throw err('bad topic');
        if (!s.forum) throw err('topics are off in this group');
        const t = topicRow(s.id, topic);
        if (!t) throw err('unknown topic', 404);
        if (t.closed && role === 'member') throw err('this topic is closed', 403);
        topicId = t.id;
      }
      const last = q('SELECT at FROM space_posts WHERE sid = ? AND author = ? AND deleted = 0 ORDER BY at DESC LIMIT 1').get(s.id, me);
      if (!slowAllows(last?.at, now(), s.slow_seconds, role !== 'member')) throw err('slow mode: wait before posting again', 429);
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) throw err('bad post id');
      const b = postBody(body, s.visibility, entitlements(me).uploadBytes);
      if (!b) throw err(s.visibility === 'public' ? 'empty post' : `post too large for your plan or malformed (up to ${Math.round(entitlements(me).uploadBytes / 1048576)} MB)`, 413);
      if (s.visibility === 'private' && b.e !== s.epoch) throw err('stale key epoch', 409);
      if (q('SELECT 1 FROM space_posts WHERE id = ?').get(id)) throw err('duplicate post id', 409);
      const json = JSON.stringify(b);
      const bytes = Buffer.byteLength(json);
      // everything this account keeps in large groups and channels, against its plan
      const cap = entitlements(me).storageBytes ?? TIERS.free.storageBytes;
      const used = postBytes(me);
      if (used + bytes > cap) throw err(`storage full for your plan (${Math.round(cap / 1073741824)} GB of posts in large groups and channels); delete old posts to make room`, 413);
      const r = q('INSERT INTO space_posts (sid, id, author, body, at, bytes, topic) VALUES (?, ?, ?, ?, ?, ?, ?)').run(s.id, id, me, json, now(), bytes, topicId);
      const p = q('SELECT * FROM space_posts WHERE seq = ?').get(Number(r.lastInsertRowid));
      push(membersOf(s.id), (h) => ({ type: 'space_post', post: postOut(p, h) }));
      return { post: postOut(p, me) };
    },

    // Only the author may change a post (admins can delete it, never reword it), within two days,
    // under the current key epoch and inside the author's storage, counted at the new size.
    edit_post(me, { sid, seq, body }) {
      const { s } = need(sid, me, 'read');
      const p = q('SELECT * FROM space_posts WHERE seq = ? AND sid = ? AND deleted = 0').get(Number(seq), s.id);
      if (!p) throw err('unknown post', 404);
      if (p.author !== me || !can(roleOf(s.id, me), 'post', s.kind)) throw err('not allowed', 403);
      if (now() - p.at > EDIT_WINDOW_MS) throw err('too old to edit', 403);
      const b = postBody(body, s.visibility, entitlements(me).uploadBytes);
      if (!b) throw err(s.visibility === 'public' ? 'empty post' : `post too large for your plan or malformed (up to ${Math.round(entitlements(me).uploadBytes / 1048576)} MB)`, 413);
      if (s.visibility === 'private' && b.e !== s.epoch) throw err('stale key epoch', 409);
      const json = JSON.stringify(b);
      const bytes = Buffer.byteLength(json);
      const cap = entitlements(me).storageBytes ?? TIERS.free.storageBytes;
      if (postBytes(me) - p.bytes + bytes > cap) throw err(`storage full for your plan (${Math.round(cap / 1073741824)} GB of posts in large groups and channels); delete old posts to make room`, 413);
      q('UPDATE space_posts SET body = ?, bytes = ?, edited = ? WHERE seq = ?').run(json, bytes, Math.max(now(), p.at + 1), p.seq);
      const e = q('SELECT * FROM space_posts WHERE seq = ?').get(p.seq);
      push(membersOf(s.id), (h) => ({ type: 'space_edited', post: postOut(e, h) }));
      return { post: postOut(e, me) };
    },

    // Owner and admins pin a post for everyone in the space (newest pin first); members read them.
    pin(me, { sid, seq, on }) {
      const { s } = need(sid, me, 'edit');
      const p = q('SELECT * FROM space_posts WHERE seq = ? AND sid = ? AND deleted = 0').get(Number(seq), s.id);
      if (!p) throw err('unknown post', 404);
      if (on && !p.pinned && q('SELECT COUNT(*) AS n FROM space_posts WHERE sid = ? AND deleted = 0 AND pinned IS NOT NULL').get(s.id).n >= MAX_PINS) {
        throw err(`at most ${MAX_PINS} pinned posts; unpin one first`, 409);
      }
      q('UPDATE space_posts SET pinned = ? WHERE seq = ?').run(on ? now() : null, p.seq);
      push(membersOf(s.id), { type: 'space_pinned', sid: s.id, seq: p.seq, pinned: Boolean(on) });
      return { seq: p.seq, pinned: Boolean(on) };
    },

    // ---------- topics (large groups with topics on) ----------
    topics(me, { sid }) {
      const { s } = need(sid, me, 'read');
      const rows = q('SELECT * FROM space_topics WHERE sid = ?').all(s.id).map(topicOut);
      return { sid: s.id, topics: rows.sort((a, b) => b.lastAt - a.lastAt || b.id - a.id) };
    },

    // any member who may post starts a topic
    topic_create(me, { sid, title }) {
      const { s, role } = need(sid, me, 'post');
      mayWrite(s, me, role);
      if (!s.forum) throw err('topics are off in this group');
      const json = topicTitle(s, title);
      if (q('SELECT COUNT(*) AS n FROM space_topics WHERE sid = ?').get(s.id).n >= MAX_TOPICS) throw err(`at most ${MAX_TOPICS} topics; delete one first`, 409);
      const r = q('INSERT INTO space_topics (sid, title, by_handle, created_at) VALUES (?, ?, ?, ?)').run(s.id, json, me, now());
      const t = topicOut(q('SELECT * FROM space_topics WHERE id = ?').get(Number(r.lastInsertRowid)));
      push(membersOf(s.id), { type: 'space_topic', sid: s.id, topic: t });
      return { topic: t };
    },

    // its maker or an admin renames, closes or reopens a topic
    topic_edit(me, { sid, id, title, closed }) {
      const { s, role } = need(sid, me, 'read');
      const t = topicRow(s.id, id);
      if (!t) throw err('unknown topic', 404);
      if (t.by_handle !== me && role === 'member') throw err('not allowed', 403);
      const json = title !== undefined ? topicTitle(s, title) : t.title;
      q('UPDATE space_topics SET title = ?, closed = ? WHERE id = ?').run(json, closed === undefined ? t.closed : (closed ? 1 : 0), t.id);
      const out = topicOut(topicRow(s.id, t.id));
      push(membersOf(s.id), { type: 'space_topic', sid: s.id, topic: out });
      return { topic: out };
    },

    // admins delete a topic and everything posted in it
    topic_delete(me, { sid, id }) {
      const { s } = need(sid, me, 'delete_post');
      const t = topicRow(s.id, id);
      if (!t) throw err('unknown topic', 404);
      store.tx(() => {
        dropPosts('sid = ? AND topic = ?', s.id, t.id);
        q('DELETE FROM space_topics WHERE id = ?').run(t.id);
      });
      push(membersOf(s.id), { type: 'space_topic_gone', sid: s.id, id: t.id });
      return { deleted: t.id };
    },

    // Read up to a post; never moves back. The member's other devices clear their badge too.
    read(me, { sid, seq }) {
      const { s } = need(sid, me, 'read');
      const to = Math.min(topSeq(s.id), Math.max(0, Number(seq) || 0));
      q('UPDATE space_members SET read_seq = ? WHERE sid = ? AND handle = ? AND read_seq < ?').run(to, s.id, me, to);
      const unread = unreadOf(s.id, me);
      push([me], { type: 'space_read', sid: s.id, unread });
      return { sid: s.id, unread };
    },

    // Mute is the member's own choice, kept on the relay so all their devices follow it.
    mute(me, { sid, on }) {
      const { s } = need(sid, me, 'read');
      q('UPDATE space_members SET muted = ? WHERE sid = ? AND handle = ?').run(on ? 1 : 0, s.id, me);
      push([me], { type: 'space_muted', sid: s.id, muted: Boolean(on) });
      return { sid: s.id, muted: Boolean(on) };
    },

    pins(me, { sid }) {
      const { s } = need(sid, me, 'read');
      const rows = q('SELECT * FROM space_posts WHERE sid = ? AND deleted = 0 AND pinned IS NOT NULL ORDER BY pinned DESC, seq DESC LIMIT ?').all(s.id, MAX_PINS);
      return { sid: s.id, posts: rows.map((p) => postOut(p, me)) };
    },

    // topic: left out for every post, 0 for the general thread, or a topic id
    posts(me, { sid, before, limit = PAGE, topic }) {
      const { s } = need(sid, me, 'read');
      const n = Math.min(PAGE, Math.max(1, Number(limit) | 0));
      let where = 'sid = ? AND deleted = 0';
      const args = [s.id];
      if (topic === 0) where += ' AND topic IS NULL';
      else if (topic != null) {
        if (!Number.isInteger(topic) || topic < 0) throw err('bad topic');
        where += ' AND topic = ?'; args.push(topic);
      }
      if (before) { where += ' AND seq < ?'; args.push(Number(before)); }
      const rows = q(`SELECT * FROM space_posts WHERE ${where} ORDER BY seq DESC LIMIT ?`).all(...args, n);
      return { sid: s.id, posts: rows.reverse().map((p) => postOut(p, me)) };
    },

    delete_post(me, { sid, seq }) {
      const { s } = need(sid, me, 'read');
      const p = q('SELECT * FROM space_posts WHERE seq = ? AND sid = ?').get(Number(seq), s.id);
      if (!p) throw err('unknown post', 404);
      if (p.author !== me && !can(roleOf(s.id, me), 'delete_post', s.kind)) throw err('not allowed', 403);
      q("UPDATE space_posts SET deleted = 1, body = '{}', bytes = 0, pinned = NULL WHERE seq = ?").run(p.seq);
      q('DELETE FROM space_reactions WHERE seq = ?').run(p.seq);
      push(membersOf(s.id), { type: 'space_unpost', sid: s.id, seq: p.seq });
      return { deleted: p.seq };
    },

    react(me, { sid, seq, emoji }) {
      const { s } = need(sid, me, 'react');
      const p = q('SELECT * FROM space_posts WHERE seq = ? AND sid = ? AND deleted = 0').get(Number(seq), s.id);
      if (!p) throw err('unknown post', 404);
      if (emoji === null) q('DELETE FROM space_reactions WHERE seq = ? AND handle = ?').run(p.seq, me);
      else if (!REACTIONS.includes(emoji)) throw err('unsupported reaction');
      else q('INSERT INTO space_reactions (seq, handle, emoji) VALUES (?, ?, ?) ON CONFLICT (seq, handle) DO UPDATE SET emoji = excluded.emoji').run(p.seq, me, emoji);
      const out = postOut(p, me);
      push(membersOf(s.id), (h) => ({ type: 'space_reacted', sid: s.id, seq: p.seq, reactions: out.reactions, mine: h === me ? out.mine : undefined }));
      return { seq: p.seq, reactions: out.reactions, mine: out.mine };
    },

    view(me, { sid, seqs }) {
      const { s } = need(sid, me, 'read');
      if (!Array.isArray(seqs)) throw err('seqs: a list');
      const v = viewerId(s.id, me);
      const out = {};
      store.tx(() => {
        for (const seq of seqs.slice(0, 100).map(Number).filter(Number.isInteger)) {
          const p = q('SELECT seq FROM space_posts WHERE seq = ? AND sid = ?').get(seq, s.id);
          if (!p) continue;
          if (q('INSERT OR IGNORE INTO space_views (seq, viewer) VALUES (?, ?)').run(seq, v).changes) q('UPDATE space_posts SET views = views + 1 WHERE seq = ?').run(seq);
          out[seq] = q('SELECT views FROM space_posts WHERE seq = ?').get(seq).views;
        }
      });
      return { sid: s.id, views: out };
    },
  };

  /** WebSocket entry: space_<op>. Returns a reply object (type space_<op>) or throws. */
  function ws(me, msg) {
    const op = String(msg.type).slice('space_'.length);
    const fn = Object.hasOwn(ops, op) ? ops[op] : null;
    if (!fn) throw err('unknown type');
    return { type: msg.type, ...fn(me, msg) };
  }

  /** Read-only preview of a public channel for people without an account (or not subscribed). */
  function publicPreview(handle) {
    const h = channelHandle(handle);
    const s = h && q("SELECT * FROM spaces WHERE handle = ? AND visibility = 'public'").get(h);
    if (!s) return null;
    const posts = q('SELECT * FROM space_posts WHERE sid = ? AND deleted = 0 ORDER BY seq DESC LIMIT 20').all(s.id).reverse().map((p) => ({ ...postOut(p, null), author: null }));
    const { owner, role, ...sum } = summary(s, null);
    return { space: sum, posts };
  }

  /**
   * Account deletion: spaces this handle owns are deleted, every other membership is left, and what
   * the handle posted, reacted to, viewed or asked for is removed. Returns how many spaces went.
   */
  function forget(handle) {
    const h = String(handle);
    let gone = 0;
    for (const { id } of q('SELECT id FROM spaces WHERE owner = ?').all(h)) { ops.remove_space(h, { sid: id }); gone++; }
    for (const { sid } of q('SELECT sid FROM space_members WHERE handle = ?').all(h)) {
      const s = space(sid);
      q('DELETE FROM space_members WHERE sid = ? AND handle = ?').run(sid, h);
      if (s?.kind === 'group') push(membersOf(sid), { type: 'space_member', sid, handle: h, op: 'leave' });
    }
    dropPosts('author = ?', h);
    q('DELETE FROM space_reactions WHERE handle = ?').run(h);
    q('DELETE FROM space_views WHERE viewer = ?').run(h);
    for (const t of ['space_bans', 'space_requests']) q(`DELETE FROM ${t} WHERE handle = ?`).run(h);
    q('DELETE FROM space_invites WHERE created_by = ?').run(h);
    return gone;
  }

  return { ws, ops, forget, postBytes, publicPreview, space, roleOf, isMember: (sid, h) => Boolean(roleOf(sid, h)), handleTaken: (h) => Boolean(q('SELECT 1 FROM spaces WHERE handle = ?').get(h)) };
}
