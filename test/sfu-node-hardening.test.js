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
