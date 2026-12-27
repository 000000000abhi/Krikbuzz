import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';

const time = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export default function Chat({ matchId, messages, auth, onNeedLogin }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const listRef = useRef(null);
  const stick = useRef(true);

  useEffect(() => {
    const el = listRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages.length]);

  const send = async (e) => {
    e.preventDefault();
    if (!auth) return onNeedLogin();
    const t = text.trim();
    if (!t) return undefined;
    setBusy(true);
    setError(null);
    try {
      await api(`/api/matches/${matchId}/chat`, { method: 'POST', token: auth.token, body: { text: t } });
      setText('');
      stick.current = true;
    } catch (err) {
      if (err.status === 422) setError(`Not sent — ${err.body.reason || 'blocked by moderation'}. Keep it friendly!`);
      else if (err.status === 429) setError(`You're sending too fast. Try again in ${err.body.retryAfter || 'a few'}s.`);
      else setError(err.message);
    } finally {
      setBusy(false);
    }
    return undefined;
  };

  return (
    <div className="card chat">
      <h2 className="card-title">Fan chat</h2>
      <div
        ref={listRef}
        className="chat-list"
        role="log"
        aria-label="Chat messages"
        aria-live="polite"
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {messages.length === 0 ? (
          <p className="muted empty-inline">No messages yet. Say hello to the stadium!</p>
        ) : (
          messages.map((m) => (
            <div key={m.id} className={`msg ${auth?.user?.id === m.userId ? 'mine' : ''}`}>
              <span className="msg-meta"><strong>{m.user}</strong> <span className="muted tiny">{time(m.createdAt)}</span></span>
              <p>{m.text}</p>
            </div>
          ))
        )}
      </div>
      {auth ? (
        <>
          <form className="chat-form" onSubmit={send}>
            <label htmlFor="chat-input" className="sr-only">Message</label>
            <input
              id="chat-input"
              value={text}
              onChange={(e) => setText(e.target.value)}
              maxLength={280}
              placeholder="Cheer your team…"
              autoComplete="off"
            />
            <button type="submit" className="btn primary" disabled={busy || !text.trim()}>{busy ? '…' : 'Send'}</button>
          </form>
          <p className="muted tiny">{text.length}/280 · 5 messages per 10 seconds · AI-moderated</p>
        </>
      ) : (
        <button type="button" className="btn primary block" onClick={onNeedLogin}>Sign in to chat</button>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  );
}
