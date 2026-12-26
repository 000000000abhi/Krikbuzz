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

function WicketAlerts({ matchId, toast }) {
  const supported = typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const [on, setOn] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!supported) return;
    navigator.serviceWorker.getRegistration().then((reg) => reg?.pushManager.getSubscription()).then((sub) => setOn(Boolean(sub))).catch(() => {});
  }, [supported]);

  if (!supported) return null;

  const toggle = async () => {
    setBusy(true);
    try {
      const reg = await navigator.serviceWorker.ready;
      if (on) {
        const sub = await reg.pushManager.getSubscription();
        if (sub) {
          await api('/api/push', { method: 'DELETE', body: { endpoint: sub.endpoint } }).catch(() => {});
          await sub.unsubscribe();
        }
        setOn(false);
        toast({ title: 'Wicket alerts off' });
        return;
      }
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        toast({ title: 'Notifications blocked', body: 'Allow notifications in your browser settings to get wicket alerts.' });
        return;
      }
      const { publicKey } = await api('/api/push/key');
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey) });
      await api(`/api/matches/${matchId}/push`, { method: 'POST', body: { subscription: sub.toJSON() } });
      setOn(true);
      toast({ title: 'Wicket alerts on', body: "We'll notify you the moment a wicket falls." });
    } catch (err) {
      toast({ title: "Couldn't change wicket alerts", body: err.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <button type="button" className={`btn ghost small ${on ? 'on' : ''}`} onClick={toggle} disabled={busy} aria-pressed={on} title="Push notification when a wicket falls">
      <span aria-hidden="true">{on ? '🔔' : '🔕'}</span> <span className="hide-xs">Wicket alerts</span>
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
