import test from 'node:test';
import assert from 'node:assert/strict';
import { createRelay } from '../server/relay.js';
import { CFG, signIn, webhook } from './phone-helpers.js';

test('relay: a suspended account makes and answers no phone calls until the suspension lifts', async (t) => {
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {}, phone: CFG, operatorToken: 'op', fetchImpl: async () => new Response('{}', { status: 404 }) });
  t.after(() => relay.close());
  const { port } = relay;
  const operator = async (path, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { authorization: 'Bearer op' }, body: JSON.stringify(body) });
    assert.equal(r.status, 200);
  };
  const ana = await signIn(port, '@ana.veil');
  t.after(() => ana.ws.close());
  await operator('/api/phone/numbers', { number: '+15550001111', handle: '@ana.veil' });
  // the Voice token a device holds keeps working at Twilio after the suspension, so the webhooks must refuse
  await ana.ask({ type: 'phone_token' }, 'phone_token');

  const callOut = () => webhook(port, '/api/phone/voice', { From: 'client:ana', To: '+15557654321', CallSid: 'CA' + '1'.repeat(32) });
  const callIn = () => webhook(port, '/api/phone/incoming', { To: '+15550001111', From: '+15557654321', CallSid: 'CA' + '2'.repeat(32) });

  await operator('/api/suspensions', { handle: '@ana.veil', action: 'suspend' });
  const out = await callOut();
  assert.doesNotMatch(out.body, /<Dial/);
  assert.match(out.body, /<Hangup\/>/);
  const inc = await callIn();
  assert.doesNotMatch(inc.body, /<Dial|<Client/);
  assert.match(inc.body, /not in service/);
  // a text is still kept (sealed) for the account, so nothing is lost when the suspension lifts
  const texts = () => relay.store.phoneLog('@ana.veil').length;
  const before = texts();
  assert.equal((await webhook(port, '/api/phone/sms', { To: '+15550001111', From: '+15557654321', Body: 'kept' })).status, 200);
  assert.equal(texts(), before + 1);

  await operator('/api/suspensions', { handle: '@ana.veil', action: 'lift' });
  assert.match((await callOut()).body, /<Dial callerId="\+15550001111"/);
  assert.match((await callIn()).body, /<Client><Identity>ana<\/Identity>/);
});
