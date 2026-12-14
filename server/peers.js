// Several relay processes sharing one database (FABRIC_DB on the same disk, SQLite in WAL mode).
//
// Every process stores envelopes in the shared database, but a device's socket is held by one
// process only. When a process stores something for a device that isn't connected to it, it tells
// its peers (FABRIC_PEERS: the other processes' base URLs) and the one holding that device's
// socket delivers it at once. Without this the device would only get it on its next reconnect.
//
// Peers talk over POST /internal/peer with the shared FABRIC_PEER_SECRET (32+ characters) in the
// x-fabric-peer header. Keep these addresses private (loopback or a private network): the bodies
// are envelopes and pushes the relay already sees (ciphertext for messages), never keys.
//
// Device-link mailboxes reach across peers too, and backup tickets live in the database.
// What stays per process: live calls (SFU), Cumulus://ID sign-ins and rate limits. Put the
// processes behind a load balancer with sticky sessions (by client IP), and expect each process
// to apply the limits on its own.

const PATH = '/internal/peer';
const TIMEOUT_MS = 2000;

export function peersFromEnv(env = process.env) {
  const urls = (env.FABRIC_PEERS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!urls.length) return null;
  const secret = env.FABRIC_PEER_SECRET || '';
  if (secret.length < 32) throw new Error('FABRIC_PEERS needs FABRIC_PEER_SECRET (at least 32 characters)');
  for (const u of urls) {
    let p;
    try { p = new URL(u); } catch { throw new Error(`FABRIC_PEERS: not a URL: ${u}`); }
    if (!/^https?:$/.test(p.protocol)) throw new Error(`FABRIC_PEERS: http or https only: ${u}`);
  }
  return { urls: urls.map((u) => u.replace(/\/+$/, '')), secret };
}

/**
 * The sending side. Each call is fire-and-forget: a peer that is down simply misses the wake-up,
 * and its device still gets the envelope from the database when it reconnects.
 */
export function createPeers({ urls, secret, fetchImpl = globalThis.fetch, log = () => {} }) {
  let failures = 0;
  function tell(body) {
    const text = JSON.stringify(body);
    return Promise.all(urls.map(async (u) => {
      try {
        const r = await fetchImpl(`${u}${PATH}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-fabric-peer': secret },
          body: text,
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return Number((await r.json())?.here) || 0;
      } catch (e) {
        if (failures++ % 100 === 0) log(`[peers] ${u} unreachable: ${e.message}`);
        return 0;
      }
    })).then((ns) => ns.reduce((a, b) => a + b, 0));
  }
  return {
    path: PATH,
    /** Deliver `msg` to these device addresses ("handle#device") on whichever peer holds them. */
    toDevices: (addrs, msg) => tell({ to: addrs, msg }),
    /** Send `msg` to every online device of these accounts on the peers. */
    toAccounts: (handles, msg) => tell({ handles, msg }),
    /** Close a peer's socket for this device: signed in elsewhere (4000), removed (4001), suspended (4003). */
    close: (addr, code, reason) => tell({ close: addr, code, reason }),
    /** Hand `msg` to a device-link mailbox open on a peer; resolves true if one had it. */
    toMailbox: async (id, msg) => (await tell({ mailbox: id, msg })) > 0,
  };
}
