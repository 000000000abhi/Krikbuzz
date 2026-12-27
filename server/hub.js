// WebSocket hub: /ws?matchId=<id>&since=<seq>
//
// Gap-free reconnect: the socket is subscribed to live events FIRST (live balls are buffered),
// THEN missed balls are read from the database and sent in seq order, THEN the buffer is
// flushed skipping anything already sent. Because the simulator stores a ball before it
// publishes it, every ball is either in the DB read or in the buffer — never in neither.
import { WebSocketServer } from 'ws';

const MAX_BUFFERED_BYTES = 1_000_000;
const REPLAY_PAGE = 500;

export function createHub({ server, store, bus, log = console }) {
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 16 * 1024 });
  const rooms = new Map(); // matchId -> Set<client>
  const stats = { connections: 0, sent: 0, dropped: 0 };

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/ws' && url.pathname !== '/ws/') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, url));
  });

  function room(matchId) {
    if (!rooms.has(matchId)) rooms.set(matchId, new Set());
    return rooms.get(matchId);
  }

  function sendRaw(client, raw) {
    const { ws } = client;
    if (ws.readyState !== ws.OPEN) return;
    // The slow-consumer cut-off applies to live traffic only; replay paces itself instead.
    if (!client.replaying && ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      // A client this far behind is dropped; it reconnects with its last seq and replays.
      stats.dropped += 1;
      ws.terminate();
      return;
    }
    ws.send(raw);
    stats.sent += 1;
  }

  function deliver(client, payload, raw) {
    if (payload.type === 'ball') {
      if (client.replaying) {
        client.buffer.push(payload);
        return;
      }
      if (payload.seq <= client.lastSeq) return;
      client.lastSeq = payload.seq;
    } else if (client.replaying) {
      client.buffer.push(payload);
      return;
    }
    sendRaw(client, raw);
  }

  bus.onEvent(({ matchId, payload }) => {
    const set = rooms.get(matchId);
    if (!set || set.size === 0) return;
    const raw = JSON.stringify(payload); // serialise once, send to everyone
    for (const client of set) deliver(client, payload, raw);
  });

  async function onConnection(ws, url) {
    const matchId = url.searchParams.get('matchId') || 'demo';
    const sinceRaw = url.searchParams.get('since');
    const sinceInvalid = sinceRaw !== null && sinceRaw !== '' && !/^\d+$/.test(sinceRaw);
    let since = sinceRaw !== null && /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : null;
    const match = await store.getMatch(matchId).catch(() => null);
    if (!match) {
      ws.send(JSON.stringify({ type: 'error', error: 'match_not_found', matchId }));
      ws.close(4404, 'match not found');
      return;
    }

    const client = { ws, matchId, lastSeq: since ?? Number.MAX_SAFE_INTEGER, replaying: true, buffer: [], alive: true };
    const set = room(matchId);
    set.add(client);
    stats.connections += 1;

    ws.on('pong', () => { client.alive = true; });
    ws.on('message', (data) => {
      let msg;
      try { msg = JSON.parse(String(data)); } catch { return; }
      if (msg?.type === 'ping') sendRaw(client, JSON.stringify({ type: 'pong', ts: Date.now() }));
    });
    ws.on('close', () => {
      set.delete(client);
      stats.connections -= 1;
      if (set.size === 0) rooms.delete(matchId);
    });
    ws.on('error', () => {});

    try {
      const { oldestSeq, latestSeq } = await store.seqBounds(matchId);
      // A since the server never issued (e.g. after a database reset) would silently swallow
      // every live ball up to it. Treat it as "start from now" and tell the client to resync.
      const resync = since !== null && since > latestSeq;
      if (resync) since = latestSeq;
      sendRaw(client, JSON.stringify({ type: 'hello', matchId, since, latestSeq, oldestSeq, resync, serverTime: Date.now() }));
      if (sinceInvalid) sendRaw(client, JSON.stringify({ type: 'error', error: 'invalid_since', message: 'since must be a non-negative integer; streaming live balls only' }));
      let replayed = 0;
      if (since === null) {
        // Live-only connection. Start one ball back: if the newest stored ball hadn't been
        // broadcast yet when we subscribed, it arrives through the buffer instead of being lost.
        // If it was already broadcast before we subscribed, it isn't in the buffer, so no duplicate.
        client.lastSeq = Math.max(0, latestSeq - 1);
      } else {
        client.lastSeq = since;
        if (oldestSeq && since < oldestSeq - 1) {
          // Balls this old were pruned: say so instead of leaving a silent hole.
          sendRaw(client, JSON.stringify({ type: 'gap', from: since + 1, to: oldestSeq - 1, reason: 'pruned' }));
        }
        let cursor = since;
        for (;;) {
          const page = await store.ballsSince(matchId, cursor, REPLAY_PAGE);
          for (const ball of page) {
            sendRaw(client, JSON.stringify(ball));
            client.lastSeq = ball.seq;
            replayed += 1;
          }
          if (page.length < REPLAY_PAGE) break;
          cursor = page[page.length - 1].seq;
          await drained(ws);
        }
      }
      client.replaying = false;
      const buffered = client.buffer;
      client.buffer = [];
      for (const payload of buffered) deliver(client, payload, JSON.stringify(payload));
      sendRaw(client, JSON.stringify({ type: 'replay_done', replayed, lastSeq: client.lastSeq }));
    } catch (err) {
      log.error('[hub] replay failed', err.message);
      ws.close(1011, 'replay failed');
    }
  }

  /** Wait until the socket's send buffer has room (or give up after 10 s). */
  async function drained(ws) {
    for (let i = 0; i < 200 && ws.readyState === ws.OPEN && ws.bufferedAmount > 256 * 1024; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  const heartbeat = setInterval(() => {
    for (const set of rooms.values()) {
      for (const client of set) {
        if (!client.alive) { client.ws.terminate(); continue; }
        client.alive = false;
        client.ws.ping();
      }
    }
  }, 30_000);
  heartbeat.unref();

  return {
    stats: () => ({ ...stats, rooms: rooms.size }),
    viewers: (matchId) => rooms.get(matchId)?.size || 0,
    close() {
      clearInterval(heartbeat);
      for (const set of rooms.values()) for (const c of set) c.ws.terminate();
      wss.close();
    },
  };
}
