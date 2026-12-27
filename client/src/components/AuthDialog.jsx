import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';

export default function AuthDialog({ onClose, onAuth }) {
  const [mode, setMode] = useState('signup');
  const [form, setForm] = useState({ name: '', email: '', password: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const dialogRef = useRef(null);
  const firstRef = useRef(null);

  // The parent re-renders on every live ball, so onClose is read through a ref: focus must
  // move only when the dialog opens/closes or the mode changes, never on a re-render.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const prev = document.activeElement;
    return () => prev?.focus?.();
  }, []);

  useEffect(() => {
    firstRef.current?.focus();
  }, [mode]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onCloseRef.current();
      if (e.key === 'Tab') {
        const f = dialogRef.current.querySelectorAll('button, input');
        const first = f[0];
        const last = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const body = mode === 'signup' ? form : { email: form.email, password: form.password };
      onAuth(await api(`/api/auth/${mode}`, { method: 'POST', body }));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dialog card" role="dialog" aria-modal="true" aria-labelledby="auth-title" ref={dialogRef}>
        <div className="dialog-head">
          <h2 id="auth-title">{mode === 'signup' ? 'Join the stands' : 'Welcome back'}</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>×</button>
        </div>
        <form onSubmit={submit} className="form">
          {mode === 'signup' && (
            <label>
              Name
              <input ref={firstRef} value={form.name} onChange={set('name')} required maxLength={40} autoComplete="nickname" />
            </label>
          )}
          <label>
            Email
            <input ref={mode === 'login' ? firstRef : undefined} type="email" value={form.email} onChange={set('email')} required autoComplete="email" />
          </label>
          <label>
            Password
            <input type="password" value={form.password} onChange={set('password')} required minLength={6} autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} />
          </label>
          {error && <p className="error" role="alert">{error}</p>}
          <button type="submit" className="btn primary block" disabled={busy}>{busy ? 'Please wait…' : mode === 'signup' ? 'Create account' : 'Log in'}</button>
        </form>
        <p className="muted switch">
          {mode === 'signup' ? 'Already have an account?' : 'New here?'}{' '}
          <button type="button" className="link" onClick={() => { setMode(mode === 'signup' ? 'login' : 'signup'); setError(null); }}>
            {mode === 'signup' ? 'Log in' : 'Create an account'}
          </button>
        </p>
      </div>
    </div>
  );
}
