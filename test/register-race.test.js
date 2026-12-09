// Two first-time sign-ins for the same new address, racing: the second must not take over the first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRelay } from '../server/relay.js';
import { signIn } from './phone-helpers.js';

test('register: two new accounts racing for one address, only one gets it', async (t) => {
  const relay = await createRelay({ port: 0, dataFile: null, log: () => {} });
  t.after(() => relay.close());
  for (let round = 0; round < 3; round++) {
    const handle = `@race${round}x.veil`;
    const rs = await Promise.allSettled([signIn(relay.port, handle), signIn(relay.port, handle)]);
    for (const r of rs) if (r.status === 'fulfilled') t.after(() => r.value.ws.close());
    const won = rs.filter((r) => r.status === 'fulfilled');
    assert.equal(won.length, 1, rs.map((r) => r.reason?.message || 'registered').join(' / '));
    assert.match(rs.find((r) => r.status === 'rejected').reason.message, /handle taken/);
  }
});
