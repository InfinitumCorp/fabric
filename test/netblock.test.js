import test from 'node:test';
import assert from 'node:assert/strict';
import { netblock, isLoopback } from '../server/netblock.js';

test('netblock: IPv4 collapses to /24, including v4-mapped IPv6', () => {
  assert.equal(netblock('203.0.113.7'), '203.0.113.0/24');
  assert.equal(netblock('::ffff:203.0.113.200'), '203.0.113.0/24');
});

test('netblock: hex-spelled v4-mapped IPv6 matches its dotted form, not a shared ::/48', () => {
  assert.equal(netblock('::ffff:cb00:7107'), '203.0.113.0/24');
  assert.equal(netblock('0:0:0:0:0:ffff:cb00:7107'), '203.0.113.0/24');
  assert.equal(netblock('0:0::ffff:cb00:7107'), '203.0.113.0/24');
  assert.equal(netblock('::0:ffff:cb00:7107'), '203.0.113.0/24');
  assert.equal(netblock('::ffff:cb00:7107%eth0'), '203.0.113.0/24');
  assert.equal(netblock('::FFFF:c633:6401'), netblock('198.51.100.1'));
  assert.notEqual(netblock('::ffff:cb00:7107'), netblock('::ffff:c633:6401'));
});

test('netblock: IPv6 collapses to /48 across notations', () => {
  assert.equal(netblock('2001:db8:5:1::9'), '2001:db8:5::/48');
  assert.equal(netblock('2001:DB8:0005:ffff::'), '2001:db8:5::/48');
  assert.equal(netblock('2001:db8::1'), '2001:db8:0::/48');
  assert.equal(netblock('2001:db8:5:1:2:3:4:5'), '2001:db8:5::/48');
  assert.equal(netblock('fe80::1%eth0'), 'fe80:0:0::/48');
  assert.equal(netblock('2001:db8::1.2.3.4'), '2001:db8:0::/48');
  assert.equal(netblock('::1'), '0:0:0::/48');
});

test('netblock: neighbours share a block, others do not', () => {
  assert.equal(netblock('198.51.100.1'), netblock('198.51.100.254'));
  assert.notEqual(netblock('198.51.100.1'), netblock('198.51.101.1'));
  assert.equal(netblock('2001:db8:5:1::1'), netblock('2001:db8:5:ffff::2'));
  assert.notEqual(netblock('2001:db8:5::1'), netblock('2001:db8:6::1'));
});

test('netblock: non-addresses pass through or become empty string', () => {
  assert.equal(netblock('not-an-ip'), 'not-an-ip');
  assert.equal(netblock(''), '');
  assert.equal(netblock(undefined), '');
  assert.equal(netblock(null), '');
});

test('isLoopback', () => {
  for (const ip of ['127.0.0.1', '127.9.9.9', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:ffff:7f00:1', '0:0::ffff:7f00:1', '::1%lo', '0:0:0:0:0:0:0:1', '0::1', '0:0::1', '::0001', '0:0:0:0:0:0:0:0001%lo']) assert.equal(isLoopback(ip), true, ip);
  for (const ip of ['128.0.0.1', '10.0.0.1', '2001:db8::1', '::ffff:cb00:7107', '0:0:0:0:0:0:0:2', '', undefined]) assert.equal(isLoopback(ip), false, String(ip));
});

test('netblock/isLoopback: dotted-quad tails in any zero spelling unmap to the IPv4 host', () => {
  for (const ip of ['0:0:0:0:0:ffff:203.0.113.7', '0:0::ffff:203.0.113.7', '::ffff:203.0.113.7%eth0']) assert.equal(netblock(ip), '203.0.113.0/24', ip);
  assert.equal(isLoopback('0:0:0:0:0:ffff:127.0.0.1'), true);
  assert.equal(isLoopback('::ffff:127.0.0.1%lo'), true);
  assert.equal(netblock('2001:db8:5::1.2.3.4'), '2001:db8:5::/48');
});

test('netblock/isLoopback: padded and bracketed literals are the same host', () => {
  assert.equal(netblock(' 203.0.113.7 '), '203.0.113.0/24');
  assert.equal(netblock('[2001:db8:5::1]'), '2001:db8:5::/48');
  assert.equal(netblock('[::ffff:203.0.113.7]'), '203.0.113.0/24');
  assert.equal(isLoopback('[::1]'), true);
  assert.equal(isLoopback(' 127.0.0.1'), true);
  assert.equal(isLoopback('[2001:db8::1]'), false);
});

test('netblock/isLoopback: only real IPv4 literals in 127/8 are loopback', () => {
  for (const s of ['127.evil.example', '127.0.0.1.attacker.test', '127.0.0', '127.0.0.256', '127']) assert.equal(isLoopback(s), false, s);
  assert.equal(isLoopback('127.255.255.254'), true);
});

test('netblock/isLoopback: a proxy-appended port does not make a new network', () => {
  assert.equal(netblock('203.0.113.7:8080'), '203.0.113.0/24');
  assert.equal(netblock('[2001:db8:5::1]:443'), '2001:db8:5::/48');
  assert.equal(netblock('[::ffff:203.0.113.7]:1234'), '203.0.113.0/24');
  assert.equal(isLoopback('127.0.0.1:3000'), true);
  assert.equal(isLoopback('[::1]:3000'), true);
  assert.equal(isLoopback('203.0.113.7:127'), false);
});

test('netblock: unspecified, truncated-zero and upper-case IPv6 spellings group consistently', () => {
  assert.equal(netblock('::'), '0:0:0::/48');
  assert.equal(netblock('1::'), '1:0:0::/48');
  assert.equal(netblock('1:2:3:4:5:6:7::'), '1:2:3::/48');
  assert.equal(netblock('::2:3:4:5:6:7:8'), '0:2:3::/48');
  assert.equal(netblock('2001:DB8:5::1'), netblock('2001:db8:5:0:0:0:0:1'));
  assert.equal(netblock('::FFFF:CB00:7107'), '203.0.113.0/24');
  assert.equal(netblock('[fe80::1%eth0]:443'), 'fe80:0:0::/48');
});

test('netblock/isLoopback: bracketed zoned literals with a port still resolve to the host', () => {
  assert.equal(isLoopback('[::1%lo]:3000'), true);
  assert.equal(isLoopback('[::ffff:127.0.0.1]:80'), true);
  assert.equal(netblock('[::ffff:203.0.113.7%eth0]:80'), '203.0.113.0/24');
  assert.equal(netblock('[fe80::1%eth0]'), 'fe80:0:0::/48');
  assert.equal(isLoopback('[fe80::1%eth0]'), false);
});

test('netblock/isLoopback: the relay\'s "unknown" fallback and the unspecified address are never loopback', () => {
  assert.equal(netblock('unknown'), 'unknown');
  assert.equal(isLoopback('unknown'), false);
  assert.equal(isLoopback('::'), false);
  assert.equal(isLoopback('0.0.0.0'), false);
  assert.equal(netblock('::'), '0:0:0::/48');
});

test('netblock/isLoopback: only ::ffff:0:0/96 is unmapped; IPv4-compatible and NAT64 forms stay IPv6 blocks', () => {
  assert.equal(netblock('::127.0.0.1'), '0:0:0::/48');
  assert.equal(isLoopback('::127.0.0.1'), false);
  assert.equal(netblock('64:ff9b::1.2.3.4'), '64:ff9b:0::/48');
  assert.equal(netblock('::ffff:0:1.2.3.4'), '0:0:0::/48');
  assert.equal(netblock('0:0:0:0:0:ffff:1.2.3.4'), '1.2.3.0/24');
});

test('netblock/isLoopback: bracketed v4-mapped literals with a port unmap to their IPv4 host', () => {
  assert.equal(netblock('[::ffff:203.0.113.7]:443'), '203.0.113.0/24');
  assert.equal(netblock('[::ffff:cb00:7107]:443'), '203.0.113.0/24');
  assert.equal(isLoopback('[::ffff:127.0.0.1]:8080'), true);
  assert.equal(isLoopback('[::FFFF:7F00:1]:8080'), true);
  assert.equal(isLoopback('[::ffff:203.0.113.7]:8080'), false);
});

test('netblock/isLoopback: padding around bracketed literals and port 0 do not change the host', () => {
  assert.equal(isLoopback('  [::1]:0 '), true);
  assert.equal(isLoopback(' 127.0.0.1:0 '), true);
  assert.equal(netblock(' [2001:db8:5:1::9]:443 '), '2001:db8:5::/48');
  assert.equal(netblock(' 203.0.113.7:65535 '), '203.0.113.0/24');
});

test('netblock/isLoopback: case, full-width "::" edges, and empty/nullish input are handled', () => {
  assert.equal(netblock('2001:DB8:0005::1'), '2001:db8:5::/48');
  assert.equal(netblock('1:2:3:4:5:6:7::'), '1:2:3::/48');
  assert.equal(netblock('::1:2:3:4:5:6:7'), '0:1:2::/48');
  assert.equal(netblock('::FFFF:1.2.3.4%x'), '1.2.3.0/24');
  assert.equal(netblock(''), '');
  assert.equal(netblock(null), '');
  assert.equal(isLoopback(null), false);
  assert.equal(isLoopback('[::1]:abc'), false);
});

test('netblock/isLoopback: unspecified addresses keep a stable block, including v4-mapped 0.0.0.0', () => {
  assert.equal(netblock('::'), '0:0:0::/48');
  assert.equal(netblock('::ffff:0.0.0.0'), '0.0.0.0/24');
  assert.equal(netblock('1::'), '1:0:0::/48');
  assert.equal(isLoopback('::ffff:0.0.0.0'), false);
  assert.equal(isLoopback('::'), false);
});
