// PeerJS transport for one game: {send, onMessage, onStatus, close, drop}.
// The host's onMessage gets a `link` {send, close, accept} for a connection it has not accepted.

const REDIAL_MS = 2000;
const DIAL_TRIES = 5; // ticks a pending dial may take before it is abandoned
const FAIL_MS = 20000;

export function newGameId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function linkFor(id, href) {
  return `${href.split('#')[0]}#g=${id}`;
}

export function idFrom(hash) {
  return /^#g=([0-9a-f]{32})$/.exec(hash)?.[1] ?? null;
}

export function createPeerTransport({ role, gameId, loadPeer, timers = globalThis }) {
  const { setTimeout, clearTimeout } = timers;
  const host = role === 'host';
  const hostId = `otb-${gameId}`;
  let Peer;
  let peer;
  let active = null;
  let pending = null;
  let waited = 0;
  let up = false;
  let closed = false;
  let dialTimer;
  let retryTimer;

  // PeerJS may be merely cut off from signalling, or destroyed for good.
  function recover() {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      if (closed) return;
      if (peer.destroyed) start();
      else if (peer.disconnected) peer.reconnect();
    }, REDIAL_MS);
  }

  const status = (s) => {
    if (!closed) transport.onStatus?.(s);
  };
  const failTimer = setTimeout(() => {
    if (!up) status('failed');
  }, FAIL_MS);

  const transport = {
    onMessage: null,
    onStatus: null,
    send(text) {
      if (active?.open) active.send(text);
    },
    drop() {
      active?.close();
    },
    close() {
      closed = true;
      for (const id of [failTimer, dialTimer, retryTimer]) clearTimeout(id);
      peer?.destroy();
    },
  };

  function lost(conn) {
    if (conn === pending) pending = null;
    if (conn !== active) return;
    active = null;
    status('closed');
  }

  function wire(conn, link) {
    conn.on('data', (data) => {
      if (!closed) transport.onMessage?.(data, conn === active ? undefined : link);
    });
    conn.on('close', () => lost(conn));
    conn.on('error', () => {
      conn.close();
      lost(conn);
    });
  }

  function take(conn) {
    wire(conn, {
      send: (text) => conn.open && conn.send(text),
      close: () => conn.close(),
      accept() {
        const old = active;
        active = conn;
        if (old && old !== conn) old.close();
      },
    });
  }

  function dial() {
    clearTimeout(dialTimer);
    if (closed) return;
    dialTimer = setTimeout(dial, REDIAL_MS);
    if (active?.open || (pending && ++waited < DIAL_TRIES)) return;
    pending?.close();
    waited = 0;
    const conn = peer.connect(hostId, { reliable: true, serialization: 'raw' });
    if (!conn) return; // signalling is down; try again next tick
    pending = conn;
    wire(conn);
    conn.on('open', () => {
      if (closed) return;
      pending = null;
      up = true;
      clearTimeout(failTimer);
      active = conn;
      status('open');
    });
  }

  function start() {
    peer = host ? new Peer(hostId) : new Peer();
    peer.on('open', () => {
      if (!host) return dial();
      up = true;
      clearTimeout(failTimer);
    });
    peer.on('connection', host ? take : (conn) => conn.close());
    peer.on('disconnected', recover);
    peer.on('error', (error) => {
      if (error.type === 'peer-unavailable') {
        pending = null;
        return;
      }
      // A refreshed host's old id stays taken for a while, so keep asking for it.
      if (error.type === 'unavailable-id') peer.destroy();
      recover();
    });
  }

  loadPeer()
    .then((loaded) => {
      Peer = loaded;
      if (!closed) start();
    })
    .catch(() => status('failed'));

  return transport;
}
