// The network an address sits in, for limits that one person could otherwise dodge by moving
// across neighbouring addresses: an IPv4 /24, or an IPv6 /48 (what one site is usually given).

import net from 'node:net';

/** Expand an IPv6 address to its 8 groups. */
function groups6(ip) {
  const [head, tail = null] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail === null ? [] : (tail ? tail.split(':') : []);
  const fill = tail === null ? [] : Array(8 - h.length - t.length).fill('0');
  return [...h, ...fill, ...t].map((g) => g.toLowerCase().replace(/^0+(?=.)/, ''));
}

/** A v4-mapped IPv6 address (dotted or hex spelling) as plain IPv4; anything else unchanged. */
function unmap(ip) {
  // Proxy headers can carry padding or a bracketed IPv6 literal ('[::1]'); neither is a different host.
  let a = String(ip || '').trim();
  // Some proxies (e.g. Azure) append a port: '[2001:db8::1]:443' or '203.0.113.7:8080'.
  a = a.replace(/^\[(.*)\]:\d{1,5}$/, '$1').replace(/^(\d+\.\d+\.\d+\.\d+):\d{1,5}$/, '$1').replace(/^\[(.*)\]$/, '$1');
  // A trailing dotted quad (any zero spelling, optional zone id) becomes two hex groups first.
  const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)(%.*)?$/.exec(a);
  if (dotted && net.isIPv6(a)) {
    const [p0, p1, p2, p3] = dotted.slice(2, 6).map(Number);
    a = `${dotted[1]}${((p0 << 8) | p1).toString(16)}:${((p2 << 8) | p3).toString(16)}`;
  }
  // Any other spelling of a v4-mapped address (::ffff:cb00:7107, 0:0::ffff:cb00:7107, a zone id) is
  // the same host; without this every such client would share the single 0:0:0::/48 block.
  if (net.isIPv6(a)) {
    const g = groups6(a.replace(/%.*$/, ''));
    if (g.length === 8 && g.slice(0, 5).every((x) => x === '0') && g[5] === 'ffff') {
      const hi = parseInt(g[6], 16), lo = parseInt(g[7], 16);
      a = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    }
  }
  return a;
}

/** '203.0.113.7' -> '203.0.113.0/24'; '2001:db8:5:1::9' -> '2001:db8:5::/48'; anything else as is. */
export function netblock(ip) {
  let a = unmap(ip);
  if (net.isIPv4(a)) return `${a.split('.').slice(0, 3).join('.')}.0/24`;
  if (net.isIPv6(a)) {
    a = a.replace(/%.*$/, ''); // zone id
    const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(a); // trailing dotted part, e.g. 2001:db8::1.2.3.4
    if (v4) {
      const [p0, p1, p2, p3] = v4.slice(1).map(Number);
      a = `${a.slice(0, v4.index)}${((p0 << 8) | p1).toString(16)}:${((p2 << 8) | p3).toString(16)}`;
    }
    return `${groups6(a).slice(0, 3).join(':')}::/48`;
  }
  return a;
}

/** Loopback: tests, and a relay whose proxy isn't trusted, where every client looks the same. */
export function isLoopback(ip) {
  const a = unmap(ip).replace(/%.*$/, '');
  if (net.isIPv4(a)) return a.startsWith('127.');
  if (!net.isIPv6(a)) return false;
  // ::1 in any zero spelling (0::1, 0:0::1, ::0001, fully expanded).
  const g = groups6(a);
  return g.length === 8 && g.slice(0, 7).every((x) => x === '0') && parseInt(g[7], 16) === 1;
}
