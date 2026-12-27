import { useEffect, useRef, useState } from 'react';

const PING_EVERY_MS = 10_000;
const SILENCE_LIMIT_MS = 25_000; // a ball arrives every ~2 s and we ping every 10 s
const FATAL_CODES = new Set([4404, 1008]); // unknown match / policy: retrying can't help

/**
 * Keeps one WebSocket open for a match. On every (re)connect it sends the last seq it has
 * applied, so the server replays exactly the missed balls before live ones. Backoff is
 * exponential with jitter so 100k fans don't reconnect in the same millisecond, and a
 * watchdog replaces a half-open socket (e.g. after a wifi -> mobile switch) that would
 * otherwise sit silently "live".
 */
export function useMatchSocket({ matchId, enabled, getLastSeq, onMessage }) {
  const [status, setStatus] = useState('connecting');
  const handler = useRef(onMessage);
  handler.current = onMessage;
  const lastSeqRef = useRef(getLastSeq);
  lastSeqRef.current = getLastSeq;

  useEffect(() => {
    if (!enabled) return undefined;
    let ws = null;
    let attempt = 0;
    let timer = null;
    let stopped = false;
    let lastMessageAt = Date.now();
    let connects = 0;
    let fatal = false; // e.g. the match doesn't exist: never reconnect

    const connect = () => {
      clearTimeout(timer);
      if (stopped || fatal) return;
      if (!navigator.onLine) {
        setStatus('offline');
        return;
      }
      setStatus(attempt === 0 && connects === 0 ? 'connecting' : 'reconnecting');
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const since = lastSeqRef.current();
      const socket = new WebSocket(`${proto}//${window.location.host}/ws?matchId=${encodeURIComponent(matchId)}&since=${since}`);
      ws = socket;
      const isReconnect = connects > 0;
      connects += 1;
      lastMessageAt = Date.now();
      socket.onmessage = (ev) => {
        lastMessageAt = Date.now();
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.type === 'replay_done') {
          attempt = 0;
          setStatus('live');
          msg.reconnect = isReconnect;
        }
        handler.current(msg);
      };
      socket.onclose = (ev) => {
        if (stopped || socket !== ws) return;
        if (FATAL_CODES.has(ev.code)) {
          fatal = true;
          setStatus('offline');
          handler.current({ type: 'fatal', code: ev.code, reason: ev.reason });
          return;
        }
        attempt += 1;
        const delay = Math.min(10_000, 500 * 2 ** Math.min(attempt, 5)) * (0.5 + Math.random() / 2);
        setStatus(navigator.onLine ? 'reconnecting' : 'offline');
        timer = setTimeout(connect, delay);
      };
      socket.onerror = () => socket.close();
    };

    // Drop the current socket without waiting for its close handshake (which can take ~60 s on
    // a half-open connection) and connect a fresh one straight away.
    const replace = () => {
      if (fatal || stopped) return;
      const old = ws;
      ws = null; // the old socket's onclose sees socket !== ws and is ignored
      if (old) { try { old.close(); } catch { /* already closed */ } }
      attempt = 0;
      setStatus('reconnecting');
      connect();
    };
    const reconnectNow = () => {
      if (fatal) return;
      if (ws && ws.readyState === WebSocket.CONNECTING) return;
      replace();
    };
    const onOnline = () => reconnectNow(); // the old socket may be bound to a dead network
    const onOffline = () => setStatus('offline');
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      if (!ws || ws.readyState !== WebSocket.OPEN || Date.now() - lastMessageAt > SILENCE_LIMIT_MS) reconnectNow();
    };
    const watchdog = setInterval(() => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - lastMessageAt > SILENCE_LIMIT_MS) {
        replace();
        return;
      }
      try { ws.send(JSON.stringify({ type: 'ping' })); } catch { /* closing */ }
    }, PING_EVERY_MS);

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', onVisible);
    connect();

    return () => {
      stopped = true;
      clearTimeout(timer);
      clearInterval(watchdog);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      document.removeEventListener('visibilitychange', onVisible);
      if (ws) ws.close();
    };
  }, [matchId, enabled]);

  return status;
}
