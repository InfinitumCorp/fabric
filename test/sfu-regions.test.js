// Large calls across regions: nodes carry a region, a device's time zone picks one near it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSfuNode } from '../server/sfu-node.js';
import { createSfuCluster, clusterFromEnv, parseZones, regionOfZone, regionOfRtt, probeUrl, DEFAULT_ZONES } from '../server/sfu-cluster.js';
import { createRelay } from '../server/relay.js';

const SECRET = 'node-secret-for-tests-only';
const ROOM = 'room_' + 'r'.repeat(20);
const quiet = () => {};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await wait(25); } }

test('zones: env parsing and time zone to region', () => {
  const env = { FABRIC_SFU_NODES: 'eu=wss://sfu1.example.com, us=wss://sfu2.example.com:8800/, wss://sfu3.example.com', FABRIC_SFU_NODE_SECRET: SECRET };
  const c = clusterFromEnv(env);
  assert.deepEqual(c.urls, ['wss://sfu1.example.com', 'wss://sfu2.example.com:8800', 'wss://sfu3.example.com']);
  assert.deepEqual(c.regions, ['eu', 'us', null]);
  assert.deepEqual(c.zones, DEFAULT_ZONES);
  assert.throws(() => clusterFromEnv({ ...env, FABRIC_SFU_NODES: 'EU=wss://x.example.com' }), /origin/);
  assert.throws(() => clusterFromEnv({ ...env, FABRIC_SFU_REGION_ZONES: 'Bad Region:Europe/' }), /bad region/);

  const z = parseZones('eu:Europe/,Africa/; ru:Europe/Moscow,Asia/Yekaterinburg; us:America/');
  assert.deepEqual(z.ru, ['Europe/Moscow', 'Asia/Yekaterinburg']);
  assert.equal(regionOfZone('Europe/Moscow', z), 'ru', 'the longest prefix wins');
  assert.equal(regionOfZone('Europe/Berlin', z), 'eu');
  assert.equal(regionOfZone('America/Chicago', z), 'us');
  assert.equal(regionOfZone('Asia/Tokyo', z), null);
  assert.equal(regionOfZone(undefined, z), null);
  assert.equal(regionOfZone('x'.repeat(65), z), null);
  assert.equal(regionOfZone('Asia/Tokyo', DEFAULT_ZONES), 'asia');
});

test('cluster: each newcomer goes to a node in its region, linked to the others', { timeout: 30_000 }, async () => {
  const eu1 = await createSfuNode({ port: 0, host: '127.0.0.1', secret: SECRET, log: quiet });
  const eu2 = await createSfuNode({ port: 0, host: '127.0.0.1', secret: SECRET, log: quiet });
  const us = await createSfuNode({ port: 0, host: '127.0.0.1', secret: SECRET, log: quiet });
  const url = (n) => `ws://127.0.0.1:${n.port}`;
  const cluster = createSfuCluster({
    urls: [url(eu1), url(eu2), url(us)], regions: ['eu', 'eu', 'us'], secret: SECRET, cap: 2, send: () => {}, log: quiet,
  });
  try {
    assert.equal(cluster.regional, true);
    await until(() => cluster.stats().nodes.every((n) => n.up));
    const join = (who, tz) => cluster.ws(`@${who}.veil#dev1abcd`, { type: 'sfu_join', room: ROOM, ...(tz ? { tz } : {}) });
    const nodeOf = (who) => cluster.nodeOf(`@${who}.veil#dev1abcd`);
    const ok = (r) => assert.ok(!(typeof r === 'string'), r);

    // a call started from the US lands on the US node, even though it is listed last
    ok(await join('ana', 'America/New_York'));
    assert.equal(nodeOf('ana'), url(us));
    // someone in Europe joins: a European node, linked to the US one (not the US node, which has room)
    ok(await join('ben', 'Europe/Berlin'));
    assert.ok([url(eu1), url(eu2)].includes(nodeOf('ben')));
    // more Europeans join the European node already in the room while it has room
    ok(await join('cara', 'Europe/Paris'));
    assert.equal(nodeOf('cara'), nodeOf('ben'));
    // that node is full (cap 2): the next European goes to the other European node
    ok(await join('dan', 'Africa/Cairo'));
    assert.ok([url(eu1), url(eu2)].includes(nodeOf('dan')));
    assert.notEqual(nodeOf('dan'), nodeOf('ben'));
    // no time zone, or one no region covers: the fullest hosting node with room, as before
    ok(await join('eve', null));
    assert.ok(nodeOf('eve'));
    assert.equal(cluster.stats().members, 5);
  } finally {
    cluster.close();
    await Promise.all([eu1.close(), eu2.close(), us.close()]);
  }
});

test('cluster: without regions, the time zone is ignored', { timeout: 30_000 }, async () => {
  const n1 = await createSfuNode({ port: 0, host: '127.0.0.1', secret: SECRET, log: quiet });
  const n2 = await createSfuNode({ port: 0, host: '127.0.0.1', secret: SECRET, log: quiet });
  const cluster = createSfuCluster({ urls: [`ws://127.0.0.1:${n1.port}`, `ws://127.0.0.1:${n2.port}`], secret: SECRET, cap: 5, send: () => {}, log: quiet });
  try {
    assert.equal(cluster.regional, false);
    await until(() => cluster.stats().nodes.every((n) => n.up));
    await cluster.ws('@a.veil#dev1abcd', { type: 'sfu_join', room: ROOM, tz: 'America/New_York' });
    await cluster.ws('@b.veil#dev1abcd', { type: 'sfu_join', room: ROOM, tz: 'Europe/Berlin' });
    assert.equal(cluster.nodeOf('@a.veil#dev1abcd'), cluster.nodeOf('@b.veil#dev1abcd'), 'one node while it has room');
  } finally {
    cluster.close();
    await Promise.all([n1.close(), n2.close()]);
  }
});

test('measured latency: timings to region, validated', () => {
  const known = new Set(['eu', 'us', 'asia']);
  assert.equal(regionOfRtt({ eu: 120, us: 35, asia: 240 }, known), 'us');
  assert.equal(regionOfRtt({ eu: 40, mars: 1 }, known), 'eu', 'unknown regions are skipped');
  assert.equal(regionOfRtt({ eu: -1, us: 'fast', asia: 1e9 }, known), null, 'negative, non-numbers and silly values are ignored');
  assert.equal(regionOfRtt({ eu: NaN }, known), null);
  assert.equal(regionOfRtt([1, 2], known), null);
  assert.equal(regionOfRtt('eu', known), null);
  assert.equal(regionOfRtt(null, known), null);
  const many = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`r${i}`, i]));
  assert.equal(regionOfRtt({ ...many, eu: 0 }, known), null, 'too many entries is not a measurement');
  assert.equal(probeUrl('wss://sfu1.example.com:8800'), 'https://sfu1.example.com:8800/probe');
  assert.equal(probeUrl('ws://127.0.0.1:9/'), 'http://127.0.0.1:9/probe');

  const env = { FABRIC_SFU_NODES: 'eu=wss://sfu1.example.com,us=wss://sfu2.example.com', FABRIC_SFU_NODE_SECRET: SECRET };
  assert.equal(clusterFromEnv(env).probe, false, 'off unless asked for');
  assert.equal(clusterFromEnv({ ...env, FABRIC_SFU_PROBE: '1' }).probe, true);
  assert.throws(() => clusterFromEnv({ ...env, FABRIC_SFU_NODES: 'wss://sfu1.example.com', FABRIC_SFU_PROBE: '1' }), /needs regions/);
});

test('node: /probe is an empty, uncached, cross-origin 204', async () => {
  const n = await createSfuNode({ port: 0, host: '127.0.0.1', secret: SECRET, log: quiet });
  try {
    const r = await fetch(`http://127.0.0.1:${n.port}/probe`);
    assert.equal(r.status, 204);
    assert.equal(r.headers.get('access-control-allow-origin'), '*');
    assert.equal(r.headers.get('timing-allow-origin'), '*');
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(await r.text(), '');
    assert.equal((await fetch(`http://127.0.0.1:${n.port}/probe`, { method: 'POST' })).status, 404);
  } finally { await n.close(); }
});

test('cluster: measured timings beat the time zone; probes listed once per region', { timeout: 30_000 }, async () => {
  const eu = await createSfuNode({ port: 0, host: '127.0.0.1', secret: SECRET, log: quiet });
  const us1 = await createSfuNode({ port: 0, host: '127.0.0.1', secret: SECRET, log: quiet });
  const us2 = await createSfuNode({ port: 0, host: '127.0.0.1', secret: SECRET, log: quiet });
  const url = (n) => `ws://127.0.0.1:${n.port}`;
  const cluster = createSfuCluster({
    urls: [url(eu), url(us1), url(us2)], regions: ['eu', 'us', 'us'], probe: true, secret: SECRET, cap: 5, send: () => {}, log: quiet,
  });
  try {
    assert.deepEqual(cluster.probes, [
      { region: 'eu', url: `http://127.0.0.1:${eu.port}/probe` },
      { region: 'us', url: `http://127.0.0.1:${us1.port}/probe` },
    ]);
    await until(() => cluster.stats().nodes.every((n) => n.up));
    const join = (who, extra) => cluster.ws(`@${who}.veil#dev1abcd`, { type: 'sfu_join', room: ROOM, ...extra });
    const nodeOf = (who) => cluster.nodeOf(`@${who}.veil#dev1abcd`);
    // the time zone says Europe, but this device measured the US nodes as closer (say, on a VPN)
    assert.ok(typeof (await join('ana', { tz: 'Europe/Berlin', rtt: { eu: 180, us: 22 } })) !== 'string');
    assert.equal(nodeOf('ana'), url(us1));
    // junk timings fall back to the time zone
    assert.ok(typeof (await join('ben', { tz: 'Europe/Paris', rtt: { eu: 'x', moon: 1 } })) !== 'string');
    assert.equal(nodeOf('ben'), url(eu));
  } finally {
    cluster.close();
    await Promise.all([eu.close(), us1.close(), us2.close()]);
  }
  // without probe on, nothing is listed for devices
  const plain = createSfuCluster({ urls: ['ws://127.0.0.1:9'], regions: ['eu'], secret: SECRET, send: () => {}, log: quiet });
  assert.deepEqual(plain.probes, []);
  plain.close();
});

test('relay: probes reach devices through /api/ice and the CSP allows exactly those origins', { timeout: 20_000 }, async (t) => {
  const relay = await createRelay({
    port: 0, dataFile: null, log: quiet,
    sfuNodes: { urls: ['ws://127.0.0.1:9', 'wss://sfu-us.example.com:8800'], regions: ['eu', 'us'], zones: DEFAULT_ZONES, secret: SECRET, cap: 5, probe: true },
  });
  t.after(() => relay.close());
  const r = await fetch(`http://127.0.0.1:${relay.port}/api/ice`);
  const info = await r.json();
  assert.equal(info.sfuRegions, true);
  assert.deepEqual(info.sfuProbes, [
    { region: 'eu', url: 'http://127.0.0.1:9/probe' },
    { region: 'us', url: 'https://sfu-us.example.com:8800/probe' },
  ]);
  const csp = r.headers.get('content-security-policy');
  const connect = /connect-src ([^;]*)/.exec(csp)[1].split(' ');
  assert.ok(connect.includes('http://127.0.0.1:9'));
  assert.ok(connect.includes('https://sfu-us.example.com:8800'));
});
