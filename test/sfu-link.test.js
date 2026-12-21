import test from 'node:test';
import assert from 'node:assert/strict';
import { nodeToken, checkNodeToken } from '../server/sfu-link.js';

const SECRET = 'a node secret that is long enough';
const NOW = 1_800_000_000_000;

test('node token: valid within its minute, rejected the second after expiry', () => {
  const t = nodeToken(SECRET, 'ctl', '', NOW);
  assert.ok(checkNodeToken(SECRET, t, 'ctl', '', NOW));
  assert.ok(checkNodeToken(SECRET, t, 'ctl', '', NOW + 60_000));
  assert.ok(!checkNodeToken(SECRET, t, 'ctl', '', NOW + 61_000));
});

test('node token: an expiry far in the future is refused even with a matching MAC', () => {
  const far = nodeToken(SECRET, 'ctl', '', NOW + 3_600_000); // minted for an hour from now
  assert.ok(!checkNodeToken(SECRET, far, 'ctl', '', NOW));
  assert.ok(checkNodeToken(SECRET, far, 'ctl', '', NOW + 3_600_000));
});

test('node token: malformed, tampered and non-string input is refused without throwing', () => {
  const t = nodeToken(SECRET, 'link', 'room', NOW);
  const [exp, mac] = t.split('.');
  for (const bad of [undefined, null, 0, {}, '', 'x', `${exp}`, `${exp}.`, `.${mac}`, `${exp}.${mac}A`, `${exp}.${mac.slice(1)}`, `-1.${mac}`, `${exp}.${'!'.repeat(43)}`]) {
    assert.ok(!checkNodeToken(SECRET, bad, 'link', 'room', NOW), String(bad));
  }
  const flipped = mac[0] === 'A' ? 'B' : 'A';
  assert.ok(!checkNodeToken(SECRET, `${exp}.${flipped}${mac.slice(1)}`, 'link', 'room', NOW), 'tampered MAC');
  assert.ok(!checkNodeToken(SECRET, `${Number(exp) + 1}.${mac}`, 'link', 'room', NOW), 'MAC does not cover a changed expiry');
});
