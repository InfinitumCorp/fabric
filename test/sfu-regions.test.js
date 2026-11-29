// Large calls across regions: nodes carry a region, a device's time zone picks one near it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSfuNode } from '../server/sfu-node.js';
import { createSfuCluster, clusterFromEnv, parseZones, regionOfZone, DEFAULT_ZONES } from '../server/sfu-cluster.js';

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
