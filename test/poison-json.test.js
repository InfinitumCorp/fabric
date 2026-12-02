// JSON objects with a "toString" or "valueOf" key (not functions) used to make String()/Number()
// throw inside the relay. With such an object as the message type, the error handler threw too,
// and the unhandled rejection took the whole relay process down. shared/json.js drops those keys.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRelay } from '../server/relay.js';
import { parseUntrusted } from '../shared/json.js';
import { signIn } from './phone-helpers.js';

test('parseUntrusted: drops keys that break String() and Number(), keeps the rest', () => {
  const v = parseUntrusted('{"a":{"toString":1,"valueOf":2,"x":3},"toJSON":4,"list":[{"toLocaleString":5}],"b":"ok"}');
  assert.deepEqual(v, { a: { x: 3 }, list: [{}], b: 'ok' });
  assert.equal(String(v.a), '[object Object]');
  assert.equal(parseUntrusted('"text"'), 'text');
  assert.throws(() => parseUntrusted('{bad'));
});

test('relay: poisoned messages cost nothing, and never the process', async (t) => {
  const logs = [];
  const relay = await createRelay({ port: 0, dataFile: null, log: (m) => logs.push(String(m)) });
  t.after(() => relay.close());
  const rejections = [];
  const onRej = (e) => rejections.push(e);
  process.on('unhandledRejection', onRej);
  t.after(() => process.off('unhandledRejection', onRej));

  const a = await signIn(relay.port, '@poisona.veil');
  t.after(() => a.ws.close());
  const evil = { toString: 1, valueOf: 1 };
  a.ws.send(JSON.stringify({ type: evil }));
  for (const type of ['sealed_send', 'lookup', 'report', 'sfu_join', 'space_join', 'space_resolve', 'ads_click', 'sms_send', 'phone_voicemail']) {
    a.ws.send(JSON.stringify({ type, to: evil, handle: evil, id: evil, seq: evil, room: evil, space: evil, text: evil }));
  }
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(rejections, []);
  assert.deepEqual(logs.filter((l) => /error handling/.test(l)), []);
  // still serving
  const b = await signIn(relay.port, '@poisonb.veil');
  b.ws.close();
});

test('relay HTTP: JSON endpoints take an object; null, lists and bare values are a 400, not a 500', async (t) => {
  const logs = [];
  const relay = await createRelay({ port: 0, dataFile: null, log: (m) => logs.push(String(m)), operatorToken: 'op' });
  t.after(() => relay.close());
  for (const body of ['null', '[]', '7', '"x"']) {
    for (const path of ['/api/plus/grants', '/api/economy/settle']) {
      const r = await fetch(`http://127.0.0.1:${relay.port}${path}`, { method: 'POST', headers: { authorization: 'Bearer op', 'content-type': 'application/json' }, body });
      assert.equal(r.status, 400, `${path} ${body}`);
      assert.match((await r.json()).error, /JSON object/);
    }
  }
  assert.deepEqual(logs.filter((l) => /http error/.test(l)), []);
});

test('relay HTTP: a body over the limit gets 413 and the connection is closed', async (t) => {
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {}, operatorToken: 'op' });
  t.after(() => relay.close());
  const r = await fetch(`http://127.0.0.1:${relay.port}/api/plus/grants`, { method: 'POST', headers: { authorization: 'Bearer op' }, body: 'x'.repeat(200_000) }).catch((e) => e);
  if (r instanceof Response) {
    assert.equal(r.status, 413);
    assert.equal(r.headers.get('connection'), 'close');
  }
  // the next request works either way
  assert.equal((await fetch(`http://127.0.0.1:${relay.port}/api/health`)).status, 200);
});
