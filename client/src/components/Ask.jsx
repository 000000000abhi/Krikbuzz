import { useRef, useState } from 'react';
import { api } from '../api.js';

const SUGGESTIONS = ['Who is the top scorer?', "What's the score?", 'Who is the best bowler?', 'How many runs are needed?', 'Who has hit the most sixes?', 'Who will win?'];
const SpeechRecognition = typeof window !== 'undefined' ? window.SpeechRecognition || window.webkitSpeechRecognition : null;

export default function Ask({ matchId }) {
  const [q, setQ] = useState('');
  const [items, setItems] = useState([]);
  const [busy, setBusy] = useState(false);
  const [listening, setListening] = useState(false);
  const [error, setError] = useState(null);
  const recRef = useRef(null);

  const ask = async (question, { speak = false } = {}) => {
    const text = question.trim();
    if (!text || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api(`/api/matches/${matchId}/ask`, { method: 'POST', body: { question: text } });
      setItems((it) => [{ id: Date.now(), q: text, a: r.answer, source: r.source }, ...it].slice(0, 20));
      setQ('');
      if (speak && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
        window.speechSynthesis.speak(new SpeechSynthesisUtterance(r.answer));
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const listen = () => {
    if (!SpeechRecognition) return;
    if (listening) { recRef.current?.stop(); return; }
    const rec = new SpeechRecognition();
    rec.lang = 'en-IN';
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    rec.onresult = (e) => {
      const said = e.results[0][0].transcript;
      setQ(said);
      ask(said, { speak: true });
    };
    rec.onerror = (e) => setError(e.error === 'not-allowed' ? 'Microphone permission was denied.' : "Didn't catch that — try again.");
    rec.onend = () => setListening(false);
    recRef.current = rec;
    setListening(true);
    rec.start();
  };

  return (
    <div className="stack">
      <div className="card">
        <h2 className="card-title">Ask the match</h2>
        <p className="muted">Answers come only from this game's recorded balls. If the data can't answer, it says so.</p>
        <form className="ask-form" onSubmit={(e) => { e.preventDefault(); ask(q); }}>
          <label htmlFor="ask-input" className="sr-only">Your question</label>
          <input id="ask-input" value={q} onChange={(e) => setQ(e.target.value)} maxLength={300} placeholder="e.g. Who is the top scorer?" autoComplete="off" />
          {SpeechRecognition && (
            <button type="button" className={`btn ghost ${listening ? 'on' : ''}`} onClick={listen} aria-pressed={listening} aria-label={listening ? 'Stop listening' : 'Ask by voice'}>
              <span aria-hidden="true">{listening ? '■' : '🎤'}</span>
            </button>
          )}
          <button type="submit" className="btn primary" disabled={busy || !q.trim()}>{busy ? '…' : 'Ask'}</button>
        </form>
        <div className="suggestions" aria-label="Suggested questions">
          {SUGGESTIONS.map((s) => (
            <button key={s} type="button" className="suggestion" onClick={() => ask(s)} disabled={busy}>{s}</button>
          ))}
        </div>
        {error && <p className="error" role="alert">{error}</p>}
      </div>
      <div aria-live="polite">
        {items.length === 0 ? (
          <p className="muted empty-inline">Your answers will appear here.</p>
        ) : (
          items.map((it) => (
            <div key={it.id} className="card qa">
              <p className="q">{it.q}</p>
              <p className="a">{it.a}</p>
              <p className="muted tiny">{it.source === 'data' ? 'From the scorecard' : it.source === 'ai' ? 'AI answer, numbers checked against the scorecard' : 'Outside what the match data can answer'}</p>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
