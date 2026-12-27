import { useEffect, useState } from 'react';
import { api } from '../api.js';

const STATUS = {
  live: { label: 'Live', cls: 'live' },
  connecting: { label: 'Connecting…', cls: 'wait' },
  reconnecting: { label: 'Reconnecting…', cls: 'wait' },
  offline: { label: 'Offline', cls: 'off' },
};

function urlBase64ToUint8Array(base64) {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

const ALERTS_KEY = 'krikbuzz.alerts';
export function alertsEnabled() {
  try { return localStorage.getItem(ALERTS_KEY) === '1'; } catch { return false; }
}
function setAlertsEnabled(v) {
  try { if (v) localStorage.setItem(ALERTS_KEY, '1'); else localStorage.removeItem(ALERTS_KEY); } catch { /* storage unavailable */ }
}

const withTimeout = (promise, ms, what) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error(`${what} timed out`), { timeout: true })), ms)),
]);

/** Why background push may be unavailable here, in words a fan can act on. */
function pushBlocker() {
  const ua = navigator.userAgent;
  const ios = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone;
  if (ios && !standalone) return 'On iPhone/iPad, tap Share → "Add to Home Screen", open Krikbuzz from there, then turn alerts on.';
  if (navigator.brave) return 'Brave blocks push by default: enable "Use Google services for push messaging" in brave://settings/privacy.';
  return 'Your browser could not reach its push service (some office networks and privacy settings block it).';
}

function WicketAlerts({ matchId, toast }) {
  const canNotify = typeof window !== 'undefined' && 'Notification' in window && 'serviceWorker' in navigator;
  const canPush = canNotify && 'PushManager' in window;
  const [on, setOn] = useState(alertsEnabled);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!canNotify) return;
    if (Notification.permission !== 'granted' && on) { setOn(false); setAlertsEnabled(false); }
  }, [canNotify]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!canNotify) return null;

  const turnOff = async () => {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager?.getSubscription();
    if (sub) {
      await api('/api/push', { method: 'DELETE', body: { endpoint: sub.endpoint } }).catch(() => {});
      await sub.unsubscribe().catch(() => {});
    }
    setAlertsEnabled(false);
    setOn(false);
    toast({ title: 'Wicket alerts off' });
  };

  const turnOn = async () => {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') {
      toast({ title: 'Notifications are blocked', body: 'Allow notifications for this site in your browser (and check Windows/Android notification settings), then try again.', ttl: 9000 });
      return;
    }
    // Alerts while Krikbuzz is open (even in a background tab) need no push service at all.
    setAlertsEnabled(true);
    setOn(true);
    if (!canPush) {
      toast({ title: 'Wicket alerts on (while Krikbuzz is open)', body: 'This browser has no background push, so keep the tab open.', ttl: 9000 });
      return;
    }
    try {
      const reg = await withTimeout(navigator.serviceWorker.ready, 10_000, 'service worker');
      const { publicKey } = await api('/api/push/key');
      const existing = await reg.pushManager.getSubscription();
      const sub = existing || await withTimeout(
        reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey) }),
        15_000,
        'push subscription',
      );
      await api(`/api/matches/${matchId}/push`, { method: 'POST', body: { subscription: sub.toJSON() } });
      await api('/api/push/test', { method: 'POST', body: { endpoint: sub.endpoint } }).catch(() => {});
      toast({ title: 'Wicket alerts on', body: 'A test alert is on its way. If it never appears, check your system notification settings (e.g. Windows Focus Assist).', ttl: 9000 });
    } catch (err) {
      toast({ title: 'Wicket alerts on while Krikbuzz is open', body: `Background alerts aren't available: ${pushBlocker()}`, ttl: 12000 });
      console.warn('[alerts] push subscription failed:', err.message);
    }
  };

  const toggle = async () => {
    setBusy(true);
    try {
      if (on) await turnOff();
      else await turnOn();
    } catch (err) {
      toast({ title: "Couldn't change wicket alerts", body: err.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <button type="button" className={`btn ghost small ${on ? 'on' : ''}`} onClick={toggle} disabled={busy} aria-pressed={on} title="Notify me when a wicket falls">
      <span aria-hidden="true">{busy ? '…' : on ? '🔔' : '🔕'}</span> <span className="hide-xs">Wicket alerts</span>
    </button>
  );
}

export default function Header({ status, auth, onLogin, onLogout, matchId, toast }) {
  const s = STATUS[status] || STATUS.connecting;
  return (
    <header className="header">
      <div className="brand">
        <span className="logo" aria-hidden="true" />
        <span>Krikbuzz <em>Live</em></span>
      </div>
      <div className="header-actions">
        <span className={`pill ${s.cls}`} role="status" aria-label={`Connection: ${s.label}`}>
          <span className="pulse" aria-hidden="true" />
          {s.label}
        </span>
        {matchId && toast && <WicketAlerts matchId={matchId} toast={toast} />}
        {auth?.user ? (
          <div className="user">
            <span className="avatar" aria-hidden="true">{auth.user.name.slice(0, 1).toUpperCase()}</span>
            <span className="hide-xs">{auth.user.name}{auth.user.role === 'admin' ? ' (admin)' : ''}</span>
            <button type="button" className="btn ghost small" onClick={onLogout}>Log out</button>
          </div>
        ) : (
          <button type="button" className="btn primary small" onClick={onLogin}>Sign in</button>
        )}
      </div>
    </header>
  );
}
