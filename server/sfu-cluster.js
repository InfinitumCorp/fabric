// The relay's side of several SFU nodes (server/sfu-node.js). Same interface as one SFU
// (ws, gone, stats, close), so the relay doesn't care which it has.
//
// Placement: a member joins the node that already hosts most of its room and has room left
// (FABRIC_SFU_NODE_CAP members per room per node); when none has, the least loaded node takes it
// and is linked to every other node hosting the room, so media flows between them.
//
//   FABRIC_SFU_NODES=wss://sfu1.example.com:8800,wss://sfu2.example.com:8800
//   FABRIC_SFU_NODE_SECRET=<the same on the relay and every node>
//   FABRIC_SFU_NODE_CAP=25
//
// Regions: a node may carry a label (`eu=wss://sfu1…`). A device joining a large call sends its time
// zone (`Europe/Moscow`, nothing else, never stored), which FABRIC_SFU_REGION_ZONES maps to a region
// (default: eu = Europe/ and Africa/, us = America/, asia = Asia/, Australia/ and Pacific/). The
// newcomer goes to a node in its region: one already hosting the room if it has room, else a fresh
// one there linked to the others, so people far apart each talk to a node near them and only the
// node-to-node link crosses the distance.
//
// Measured latency (FABRIC_SFU_PROBE=1, regions required): the relay also lists one probe URL per
// region (`https://<node>/probe`, an empty 204). Before joining, a device times a couple of fetches
// to each and sends `rtt: { eu: 38, us: 121 }` with sfu_join. The fastest region it measured wins;
// the time zone is the fallback when it sends none (or none the cluster knows). Like the time zone,
// the timings only pick the node: they are never stored or passed on.

import WebSocket from 'ws';
import { nodeToken } from './sfu-link.js';
import { ROOM_RE, MAX_ROOM } from './sfu.js';

const REQUEST_MS = 20_000;

export const REGION_RE = /^[a-z0-9-]{1,16}$/;
export const DEFAULT_ZONES = { eu: ['Europe/', 'Africa/'], us: ['America/'], asia: ['Asia/', 'Australia/', 'Pacific/'] };

/** 'eu:Europe/,Africa/;us:America/' -> { eu: ['Europe/', 'Africa/'], us: ['America/'] } */
export function parseZones(text) {
  const out = {};
  for (const part of String(text).split(';').map((s) => s.trim()).filter(Boolean)) {
    const [region, list = ''] = part.split(':');
    if (!REGION_RE.test(region.trim())) throw new Error(`FABRIC_SFU_REGION_ZONES: bad region "${region}"`);
    out[region.trim()] = list.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return out;
}

/** The region a time zone falls in: the longest matching prefix wins; null when none does. */
export function regionOfZone(tz, zones) {
  if (typeof tz !== 'string' || tz.length > 64) return null;
  let best = null, len = -1;
  for (const [region, prefixes] of Object.entries(zones)) {
    for (const p of prefixes) if (tz.startsWith(p) && p.length > len) { best = region; len = p.length; }
  }
  return best;
}

/** Most regions a device may report timings for; more than that is not a real measurement. */
export const MAX_RTT_REGIONS = 16;
export const MAX_RTT_MS = 10_000;

/**
 * The region with the lowest measured round trip, among `known` regions. `rtt` comes from the
 * device: anything that is not a small object of region → milliseconds (0..10 s) is ignored.
 */
export function regionOfRtt(rtt, known) {
  if (!rtt || typeof rtt !== 'object' || Array.isArray(rtt)) return null;
  const entries = Object.entries(rtt);
  if (entries.length > MAX_RTT_REGIONS) return null;
  let best = null, ms = Infinity;
  for (const [region, v] of entries) {
    if (!known.has(region) || typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > MAX_RTT_MS) continue;
    if (v < ms) { best = region; ms = v; }
  }
  return best;
}

/** The plain-HTTP probe on a node: ws:// → http://, wss:// → https://, path /probe. */
export function probeUrl(wsOrigin) {
  return String(wsOrigin).replace(/^ws(s?):\/\//, 'http$1://').replace(/\/$/, '') + '/probe';
}

export function clusterFromEnv(env = process.env) {
  const entries = (env.FABRIC_SFU_NODES || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!entries.length) return null;
  const urls = [], regions = [];
  for (const e of entries) {
    const m = /^(?:([a-z0-9-]{1,16})=)?(wss?:\/\/[^\s/]+\/?)$/.exec(e);
    if (!m) throw new Error(`FABRIC_SFU_NODES: not a ws:// or wss:// origin (optionally region=…): ${e}`);
    regions.push(m[1] || null);
    urls.push(m[2]);
  }
  const secret = env.FABRIC_SFU_NODE_SECRET || '';
  if (secret.length < 16) throw new Error('FABRIC_SFU_NODES needs FABRIC_SFU_NODE_SECRET (16+ characters)');
  const cap = Number(env.FABRIC_SFU_NODE_CAP || 25);
  if (!Number.isInteger(cap) || cap < 1) throw new Error('FABRIC_SFU_NODE_CAP must be a positive whole number');
  const zones = env.FABRIC_SFU_REGION_ZONES ? parseZones(env.FABRIC_SFU_REGION_ZONES) : DEFAULT_ZONES;
  const probe = env.FABRIC_SFU_PROBE === '1';
  if (probe && !regions.some(Boolean)) throw new Error('FABRIC_SFU_PROBE=1 needs regions on FABRIC_SFU_NODES (eu=wss://…)');
  return { urls: urls.map((u) => u.replace(/\/$/, '')), regions, zones, secret, cap, probe };
}

export function createSfuCluster({ urls, regions = [], zones = DEFAULT_ZONES, secret, cap = 25, probe = false, maxRoom = MAX_ROOM, send, log = () => {} }) {
  const nodes = urls.map((url, i) => ({ url, region: regions[i] || null, ws: null, up: false, seq: 0, waiting: new Map(), retry: 1000, timer: null }));
  const regional = nodes.some((n) => n.region);
  const known = new Set(nodes.map((n) => n.region).filter(Boolean));
  // one probe per region: the first node listed there
  const probes = regional && probe
    ? [...known].map((region) => ({ region, url: probeUrl(nodes.find((n) => n.region === region).url) }))
    : [];
  const memberNode = new Map(); // addr → node
  const memberRoom = new Map(); // addr → room
  const joining = new Map(); // addr → the join still linking nodes for it
  const rooms = new Map();      // room → Map(node → members there)
  let closed = false;

  function connect(n) {
    if (closed) return;
    const u = new URL(`${n.url}/ctl`);
    u.searchParams.set('token', nodeToken(secret, 'ctl'));
    const ws = n.ws = new WebSocket(u, { perMessageDeflate: false, handshakeTimeout: 5000 });
    ws.on('open', () => { n.up = true; n.retry = 1000; log(`[sfu-cluster] node ${n.url} up`); });
    ws.on('message', (data) => {
      let m;
      try { m = JSON.parse(data); } catch { return; }
      if (!m || typeof m !== 'object') return; // a bare null, number or string is not a message
      if (m.id != null) { const w = n.waiting.get(m.id); if (w) { n.waiting.delete(m.id); clearTimeout(w.t); w.resolve(m.r); } return; }
      if (m.t === 'send' && typeof m.addr === 'string' && memberNode.get(m.addr) === n) return send(m.addr, m.msg);
      if (m.t === 'room' && ROOM_RE.test(m.room) && Number.isInteger(m.members)) setCount(m.room, n, m.members);
    });
    ws.on('close', () => {
      if (n.ws !== ws) return;
      const was = n.up;
      n.up = false;
      for (const w of n.waiting.values()) { clearTimeout(w.t); w.resolve('media node unavailable'); }
      n.waiting.clear();
      if (was) log(`[sfu-cluster] node ${n.url} lost`);
      // its members' media is gone; tell them so their clients rejoin (onto another node)
      for (const [addr, node] of [...memberNode]) {
        if (node !== n) continue;
        const room = memberRoom.get(addr);
        forget(addr);
        send(addr, { type: 'sfu_closed', room, reason: 'media node lost' });
      }
      for (const room of [...rooms.keys()]) setCount(room, n, 0);
      if (!closed) { n.timer = setTimeout(() => connect(n), n.retry); n.retry = Math.min(n.retry * 2, 10_000); }
    });
    ws.on('error', () => {});
  }

  function request(n, o) {
    if (!n.up || n.ws.readyState !== 1) return Promise.resolve('media node unavailable');
    const id = ++n.seq;
    return new Promise((resolve) => {
      const t = setTimeout(() => { n.waiting.delete(id); resolve('media node timed out'); }, REQUEST_MS);
      n.waiting.set(id, { resolve, t });
      n.ws.send(JSON.stringify({ ...o, id }));
    });
  }
  const tell = (n, o) => { if (n.up && n.ws.readyState === 1) n.ws.send(JSON.stringify(o)); };

  function setCount(room, n, count) {
    let m = rooms.get(room);
    if (!m) { if (!count) return; m = new Map(); rooms.set(room, m); }
    if (count > 0) m.set(n, count); else m.delete(n);
    if (!m.size) rooms.delete(room);
  }
  const count = (room, n) => rooms.get(room)?.get(n) || 0;
  const total = (room) => [...(rooms.get(room)?.values() || [])].reduce((a, b) => a + b, 0);
  const load = (n) => [...rooms.values()].reduce((a, m) => a + (m.get(n) || 0), 0);

  function forget(addr) {
    const n = memberNode.get(addr);
    const room = memberRoom.get(addr);
    memberNode.delete(addr);
    memberRoom.delete(addr);
    if (n && room) setCount(room, n, Math.max(0, count(room, n) - 1));
  }

  /**
   * The node for a newcomer to `room`, and the nodes it has to be linked to. With a `region`, nodes
   * there come first: a hosting node in the region if one has room, else a fresh node in the region
   * (linked to the rest) before a hosting node elsewhere.
   */
  function place(room, region = null) {
    const up = nodes.filter((n) => n.up);
    if (!up.length) return null;
    const far = (n) => (region && n.region !== region ? 1 : 0);
    const hosting = up.filter((n) => count(room, n) > 0);
    const fit = hosting.filter((n) => count(room, n) < cap).sort((a, b) => far(a) - far(b) || count(room, b) - count(room, a));
    const fresh = up.filter((n) => count(room, n) === 0).sort((a, b) => far(a) - far(b) || load(a) - load(b));
    if (fit.length && (!fresh.length || far(fit[0]) <= far(fresh[0]))) return { node: fit[0], linkTo: [] };
    if (!fresh.length) return { node: hosting.sort((a, b) => count(room, a) - count(room, b))[0], linkTo: [] }; // every node is full: overfill the emptiest
    return { node: fresh[0], linkTo: hosting };
  }

  async function join(addr, msg) {
    const room = msg.room;
    if (typeof room !== 'string' || !ROOM_RE.test(room)) return 'bad room';
    const prev = memberNode.get(addr);
    if (prev) { tell(prev, { t: 'gone', addr }); forget(addr); } // a rejoin starts clean, maybe elsewhere
    if (total(room) >= maxRoom) return 'room full';
    const region = regional ? (regionOfRtt(msg.rtt, known) ?? regionOfZone(msg.tz, zones)) : null;
    const where = place(room, region);
    if (!where) return 'large calls are not available right now';
    const { node, linkTo } = where;
    // linking awaits: if the socket closes or the same device joins again meanwhile, this join is over
    const ticket = {};
    joining.set(addr, ticket);
    for (const other of linkTo) {
      const r = await request(node, { t: 'link', room, url: `${other.url}/link`, token: nodeToken(secret, 'link', room) });
      if (r !== 'ok') log(`[sfu-cluster] linking ${node.url} to ${other.url} failed: ${r}`);
    }
    if (joining.get(addr) !== ticket) return 'left';
    joining.delete(addr);
    memberNode.set(addr, node);
    memberRoom.set(addr, room);
    setCount(room, node, count(room, node) + 1);
    const { tz, rtt, ...forNode } = msg; // the time zone and timings only pick the node; the node never sees them
    const r = await request(node, { t: 'ws', addr, msg: forNode });
    if (typeof r === 'string' && memberNode.get(addr) === node) {
      if (r === 'media node timed out') tell(node, { t: 'gone', addr }); // it may have joined after all
      forget(addr);
    } else if (!memberNode.has(addr)) {
      tell(node, { t: 'gone', addr }); // the device went away while the node was adding it
    }
    return r;
  }

  for (const n of nodes) connect(n);

  return {
    async ws(addr, msg) {
      if (msg.type === 'sfu_join') return join(addr, msg);
      const n = memberNode.get(addr);
      if (!n) {
        if (msg.type === 'sfu_leave') { joining.delete(addr); return null; }
        return 'join first';
      }
      if (msg.type === 'sfu_leave') {
        if (memberRoom.get(addr) !== msg.room) return null;
        tell(n, { t: 'gone', addr });
        forget(addr);
        return null;
      }
      return request(n, { t: 'ws', addr, msg });
    },
    gone(addr) {
      joining.delete(addr);
      const n = memberNode.get(addr);
      if (!n) return;
      tell(n, { t: 'gone', addr });
      forget(addr);
    },
    /** Which node each member is on (for tests and diagnostics). */
    nodeOf: (addr) => memberNode.get(addr)?.url ?? null,
    /** Whether nodes carry regions, so devices should send their time zone with sfu_join. */
    regional,
    /** With FABRIC_SFU_PROBE=1: [{ region, url }] for devices to time before sfu_join. */
    probes,
    stats: () => ({ rooms: rooms.size, members: memberNode.size, nodes: nodes.map((n) => ({ url: n.url, up: n.up, members: load(n) })) }),
    close() {
      closed = true;
      for (const n of nodes) { clearTimeout(n.timer); try { n.ws?.close(); } catch { /* gone */ } }
    },
  };
}
