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
    if (url.pathname !== '/ws') {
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
    if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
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
    const since = sinceRaw !== null && /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : null;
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
      const latest = await store.lastBall(matchId);
      sendRaw(client, JSON.stringify({ type: 'hello', matchId, since, latestSeq: latest?.seq ?? 0, serverTime: Date.now() }));
      let replayed = 0;
      if (since === null) {
        // Live-only connection: start right after the newest stored ball.
        client.lastSeq = latest?.seq ?? 0;
      } else {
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
    close() {
      clearInterval(heartbeat);
      for (const set of rooms.values()) for (const c of set) c.ws.terminate();
      wss.close();
    },
  };
}
