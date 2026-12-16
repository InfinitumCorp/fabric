// A media node's control socket: a message that parses but is not an object is dropped, not thrown on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import WebSocket from 'ws';
import { createSfuNode } from '../server/sfu-node.js';
import { nodeToken } from '../server/sfu-link.js';

const SECRET = 'node-secret-for-tests-only';

test('sfu node: null/number control messages are ignored; the node keeps answering', async (t) => {
  const rejections = [];
  const onRej = (e) => rejections.push(e);
  process.on('unhandledRejection', onRej);
  t.after(() => process.off('unhandledRejection', onRej));
  const node = await createSfuNode({ port: 0, host: '127.0.0.1', secret: SECRET, log: () => {} });
  t.after(() => node.close());
  const ws = new WebSocket(`ws://127.0.0.1:${node.port}/ctl?token=${encodeURIComponent(nodeToken(SECRET, 'ctl'))}`);
  t.after(() => ws.terminate());
  await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
  ws.send('null');
  ws.send('42');
  const answer = new Promise((r) => ws.on('message', (d) => { const m = JSON.parse(d); if (m.id === 7) r(m.r); }));
  ws.send(JSON.stringify({ id: 7, t: 'stats' }));
  assert.equal(typeof (await answer), 'object');
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(rejections, []);
});

test('sfu node: a refused upgrade whose client resets the connection does not crash it', async (t) => {
  const node = await createSfuNode({ port: 0, host: '127.0.0.1', secret: SECRET, log: () => {} });
  t.after(() => node.close());
  for (let i = 0; i < 5; i++) {
    const s = net.connect(node.port, '127.0.0.1');
    await new Promise((r) => s.once('connect', r));
    s.write('GET /ctl?token=bad HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
    s.resetAndDestroy();
  }
  await new Promise((r) => setTimeout(r, 100));
  const res = await fetch(`http://127.0.0.1:${node.port}/health`);
  assert.equal(res.status, 200);
});

test('relay: a device removed from its account leaves the large call it was in', { timeout: 30_000 }, async (t) => {
  const { createRelay } = await import('../server/relay.js');
  const { client } = await import('./phone-helpers.js');
  const { generateUserIdentity, generateSigningKey, ownershipProof } = await import('../shared/crypto.js');
  const { signDeviceList, newDeviceId, nextDeviceList } = await import('../shared/devices.js');
  const node = await createSfuNode({ port: 0, host: '127.0.0.1', secret: SECRET, log: () => {} });
  t.after(() => node.close());
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {}, sfuNodes: { urls: [`ws://127.0.0.1:${node.port}`], secret: SECRET, cap: 25 } });
  t.after(() => relay.close());
  const acct = await generateSigningKey();
  const devs = await Promise.all([0, 1].map(async () => ({ id: newDeviceId(), keys: await generateUserIdentity() })));
  const entry = (d) => ({ id: d.id, name: 'test', dh: d.keys.dh.publicJwk, sig: d.keys.sig.publicJwk, addedAt: 1 });
  const handle = '@sfugone.veil';
  const v1 = await signDeviceList(acct.privateJwk, { handle, version: 1, account: acct.publicJwk, devices: devs.map(entry) });
  const socks = [];
  for (const d of devs) {
    const c = client(relay.port);
    t.after(() => c.ws.terminate());
    const hello = await c.next((m) => m.type === 'hello');
    c.send({ type: 'register', handle, deviceId: d.id, list: v1, proof: await ownershipProof(d.keys.dh.privateJwk, hello.relayKey, hello.nonce) });
    assert.equal((await c.next((m) => m.type === 'registered' || m.type === 'error')).type, 'registered');
    socks.push(c);
  }
  // the relay's control link to the node comes up on its own; retry until the join goes through
  for (let i = 0; ; i++) {
    try { await socks[0].ask({ type: 'sfu_join', room: 'room_' + 'g'.repeat(20) }, 'sfu_joined'); break; } catch (e) {
      if (i > 40) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  assert.equal(node.sfu.stats().members, 1);
  const v2 = await signDeviceList(acct.privateJwk, nextDeviceList(v1.payload, { remove: [devs[0].id] }));
  await socks[1].ask({ type: 'update_devices', list: v2 }, 'devices_updated');
  const t1 = Date.now();
  while (node.sfu.stats().members && Date.now() - t1 < 3000) await new Promise((r) => setTimeout(r, 25));
  assert.equal(node.sfu.stats().members, 0, 'the removed device is out of the call');
});

test('sfu node: a control token opens one control connection only', async (t) => {
  const node = await createSfuNode({ port: 0, host: '127.0.0.1', secret: SECRET, log: () => {} });
  t.after(() => node.close());
  const url = `ws://127.0.0.1:${node.port}/ctl?token=${encodeURIComponent(nodeToken(SECRET, 'ctl'))}`;
  const first = new WebSocket(url);
  t.after(() => first.terminate());
  await new Promise((r, j) => { first.once('open', r); first.once('error', j); });
  const replay = new WebSocket(url);
  t.after(() => replay.terminate());
  const err = await new Promise((r) => { replay.once('open', () => r(null)); replay.once('error', r); replay.once('unexpected-response', (_q, res) => r(res.statusCode)); });
  assert.equal(err, 403, 'the replayed token is refused');
  assert.equal(first.readyState, WebSocket.OPEN, 'and the real control connection stays');
});

test('cluster: a device that goes away while its join is linking nodes is not left on the node', { timeout: 30_000 }, async () => {
  const { createSfuCluster } = await import('../server/sfu-cluster.js');
  const n1 = await createSfuNode({ port: 0, host: '127.0.0.1', secret: SECRET, log: () => {} });
  const n2 = await createSfuNode({ port: 0, host: '127.0.0.1', secret: SECRET, log: () => {} });
  const cluster = createSfuCluster({ urls: [`ws://127.0.0.1:${n1.port}`, `ws://127.0.0.1:${n2.port}`], secret: SECRET, cap: 1, send: () => {}, log: () => {} });
  const room = 'room_' + 'k'.repeat(20);
  try {
    const t0 = Date.now();
    while (!cluster.stats().nodes.every((n) => n.up)) { if (Date.now() - t0 > 5000) throw new Error('nodes down'); await new Promise((r) => setTimeout(r, 25)); }
    await cluster.ws('@a.veil#dev1abcd', { type: 'sfu_join', room });
    // cap 1: the second member goes to the other node, which first links to the first
    const pending = cluster.ws('@b.veil#dev1abcd', { type: 'sfu_join', room });
    cluster.gone('@b.veil#dev1abcd');
    await pending;
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(cluster.nodeOf('@b.veil#dev1abcd'), null);
    assert.equal(n1.sfu.stats().members + n2.sfu.stats().members, 1, 'only the member still connected');
    assert.equal(cluster.stats().members, 1);
  } finally {
    cluster.close();
    await Promise.all([n1.close(), n2.close()]);
  }
});

/** Write one raw request and resolve with the status line of the answer ('' if none came). */
const rawStatus = (port, head) => new Promise((resolve, reject) => {
  const s = net.connect(port, '127.0.0.1');
  let got = '';
  s.on('connect', () => s.write(`${head}\r\nConnection: close\r\n\r\n`));
  s.on('data', (d) => { got += d; });
  s.on('close', () => resolve(got.split('\r\n')[0]));
  s.on('error', reject);
});

test('sfu node: an upgrade for a path that is no URL is refused, not a crash', async (t) => {
  const node = await createSfuNode({ port: 0, host: '127.0.0.1', secret: SECRET, log: () => {} });
  t.after(() => node.close());
  for (const target of ['//', '//[', `//x/ctl?token=${encodeURIComponent(nodeToken(SECRET, 'ctl'))}`]) {
    const status = await rawStatus(node.port, `GET ${target} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==`);
    assert.match(status, / 403 /, target);
  }
  assert.equal((await fetch(`http://127.0.0.1:${node.port}/health`)).status, 200);
});

test('relay: "//" paths are not found, and never read as another host and path', async (t) => {
  const { createRelay } = await import('../server/relay.js');
  const logged = [];
  const relay = await createRelay({ port: 0, dataFile: null, log: (s) => logged.push(String(s)) });
  t.after(() => relay.close());
  for (const target of ['//', '//[', '//x/api/health', '//x/internal/peer']) {
    assert.match(await rawStatus(relay.port, `GET ${target} HTTP/1.1\r\nHost: x`), / 404 /, target);
  }
  assert.match(await rawStatus(relay.port, 'GET /api/health HTTP/1.1\r\nHost: x'), / 200 /);
  assert.deepEqual(logged.filter((l) => /http error/.test(l)), []);
});
