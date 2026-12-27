import { useEffect, useState } from 'react';
import { api } from '../api.js';

const BUCKETS = [
  { id: '0-5', label: '0–5', hint: 'Tight over' },
  { id: '6-10', label: '6–10', hint: 'Par over' },
  { id: '11+', label: '11+', hint: 'Big over' },
];

export default function Predict({ matchId, open, board, auth, leaderboard, lastOver, version, onNeedLogin, toast }) {
  const [choice, setChoice] = useState(null);
  const [mine, setMine] = useState(null); // my prediction for the open over
  const [history, setHistory] = useState([]);
  const [counts, setCounts] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const openKey = open ? `${open.innings}-${open.over}` : 'none';

  useEffect(() => {
    setChoice(null);
    setError(null);
    setMine(null); // a "Locked in" for the previous over must never hide the new over's buckets
    let cancelled = false;
    api(`/api/matches/${matchId}/predictions/open`, { token: auth?.token })
      .then((r) => {
        if (cancelled) return;
        setCounts(r.counts);
        setMine(r.mine && r.innings === open?.innings && r.over === open?.over ? r.mine : null);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [openKey, matchId, auth?.token]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!auth?.token) { setHistory([]); return; }
    api(`/api/matches/${matchId}/predictions/me`, { token: auth.token }).then((r) => setHistory(r.predictions)).catch(() => {});
  }, [auth?.token, matchId, version]);

  useEffect(() => {
    if (!lastOver || !auth) return;
    const p = history.find((h) => h.innings === lastOver.innings && h.over === lastOver.over);
    if (p && p.points === null) {
      const pts = p.bucket === lastOver.bucket ? 10 : Math.abs(['0-5', '6-10', '11+'].indexOf(p.bucket) - ['0-5', '6-10', '11+'].indexOf(lastOver.bucket)) === 1 ? 3 : 0;
      toast({ title: `Over ${lastOver.over + 1}: ${lastOver.runs} runs`, body: pts ? `You picked ${p.bucket} — +${pts} points!` : `You picked ${p.bucket}. No points this time.`, tone: pts ? 'good' : '' });
    }
  }, [lastOver]); // eslint-disable-line react-hooks/exhaustive-deps

  const submit = async () => {
    if (!auth) return onNeedLogin();
    if (!choice || !open) return undefined;
    setBusy(true);
    setError(null);
    try {
      const r = await api(`/api/matches/${matchId}/predictions`, { method: 'POST', token: auth.token, body: { innings: open.innings, over: open.over, bucket: choice } });
      setMine(r.prediction);
      setHistory((h) => [r.prediction, ...h]);
      setCounts((c) => c && { ...c, [choice]: (c[choice] || 0) + 1 });
    } catch (err) {
      if (err.body?.error === 'already_predicted') setMine(err.body.prediction);
      setError(err.body?.error === 'over_locked' ? 'Too late — that over has started. Predict the next one!' : err.message);
    } finally {
      setBusy(false);
    }
    return undefined;
  };

  const sameInnings = open && board?.current && open.innings === board.current.innings;
  const total = counts ? Object.values(counts).reduce((a, b) => a + b, 0) : 0;

  return (
    <div className="stack">
      <div className="card">
        <h2 className="card-title">Predict the next over</h2>
        {!open ? (
          <p className="muted">Predictions open again when the next over is set.</p>
        ) : (
          <>
            <p className="muted">
              How many runs in <strong>over {open.over + 1}</strong>{sameInnings ? '' : ' of the next innings'}? Locks when its first ball is bowled.
              {' '}Exact bucket = 10 pts, neighbouring bucket = 3 pts.
            </p>
            {mine ? (
              <p className="locked" role="status">Locked in: <strong>{mine.bucket}</strong> runs for over {mine.over + 1}. Good luck!</p>
            ) : (
              <>
                <div className="buckets" role="radiogroup" aria-label="Runs in the over">
                  {BUCKETS.map((b) => (
                    <button
                      key={b.id}
                      type="button"
                      role="radio"
                      aria-checked={choice === b.id}
                      className={`bucket ${choice === b.id ? 'selected' : ''}`}
                      onClick={() => setChoice(b.id)}
                    >
                      <span className="bucket-label">{b.label}</span>
                      <span className="muted tiny">{b.hint}</span>
                      {counts && total > 0 && <span className="tiny share">{Math.round(((counts[b.id] || 0) * 100) / total)}% of fans</span>}
                    </button>
                  ))}
                </div>
                <button type="button" className="btn primary block" disabled={busy || (!choice && Boolean(auth))} onClick={submit}>
                  {!auth ? 'Sign in to predict' : busy ? 'Locking in…' : choice ? `Lock in ${choice}` : 'Pick a bucket'}
                </button>
              </>
            )}
            {error && <p className="error" role="alert">{error}</p>}
          </>
        )}
        {lastOver && (
          <p className="muted tiny last-over">Last completed over: over {lastOver.over + 1} went for {lastOver.runs} ({lastOver.bucket}).</p>
        )}
      </div>

      {auth && history.length > 0 && (
        <div className="card">
          <h2 className="card-title">Your predictions</h2>
          <ul className="pred-list">
            {history.slice(0, 8).map((p) => (
              <li key={p.id}>
                <span>Game {Math.ceil(p.innings / 2)} · {p.innings % 2 ? '1st' : '2nd'} inn · Over {p.over + 1}</span>
                <span>{p.bucket}</span>
                <span className={p.points === null ? 'muted' : p.points > 0 ? 'good' : 'muted'}>
                  {p.points === null ? 'pending' : `${p.points} pts${p.actualRuns !== null ? ` (${p.actualRuns})` : ''}`}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="card">
        <h2 className="card-title">Leaderboard</h2>
        {leaderboard.length === 0 ? (
          <p className="muted">No scored predictions yet. Be the first on the board!</p>
        ) : (
          <table className="table">
            <thead>
              <tr><th scope="col">#</th><th scope="col">Fan</th><th scope="col" className="num">Exact</th><th scope="col" className="num">Points</th></tr>
            </thead>
            <tbody>
              {leaderboard.map((r) => (
                <tr key={r.userId} className={auth?.user?.id === r.userId ? 'me' : ''}>
                  <td>{r.rank}</td>
                  <td>{r.name}{auth?.user?.id === r.userId ? ' (you)' : ''}</td>
                  <td className="num">{r.exact}</td>
                  <td className="num"><strong>{r.points}</strong></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
