import { useEffect, useRef, useState } from 'react';

/**
 * Keeps one WebSocket open for a match. On every (re)connect it sends the last seq it has
 * applied, so the server replays exactly the missed balls before live ones. Backoff is
 * exponential with jitter so 100k fans don't reconnect in the same millisecond.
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

    const connect = () => {
      clearTimeout(timer);
      if (stopped) return;
      if (!navigator.onLine) {
        setStatus('offline');
        return;
      }
      setStatus(attempt === 0 ? 'connecting' : 'reconnecting');
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const since = lastSeqRef.current();
      ws = new WebSocket(`${proto}//${window.location.host}/ws?matchId=${encodeURIComponent(matchId)}&since=${since}`);
      ws.onmessage = (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.type === 'replay_done') {
          attempt = 0;
          setStatus('live');
        }
        handler.current(msg);
      };
      ws.onclose = () => {
        if (stopped) return;
        attempt += 1;
        const delay = Math.min(10_000, 500 * 2 ** Math.min(attempt, 5)) * (0.5 + Math.random() / 2);
        setStatus(navigator.onLine ? 'reconnecting' : 'offline');
        timer = setTimeout(connect, delay);
      };
      ws.onerror = () => ws.close();
    };

    const kick = () => {
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        attempt = 0;
        connect();
      }
    };
    const onOffline = () => setStatus('offline');
    const onVisible = () => { if (document.visibilityState === 'visible') kick(); };
    window.addEventListener('online', kick);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', onVisible);
    connect();

    return () => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener('online', kick);
      window.removeEventListener('offline', onOffline);
      document.removeEventListener('visibilitychange', onVisible);
      if (ws) ws.close();
    };
  }, [matchId, enabled]);

  return status;
}
