import { useState } from 'react';
import { api } from '../api.js';

const ACTIONS = [
  { label: 'Pause', body: { action: 'pause' } },
  { label: 'Resume', body: { action: 'resume' } },
  { label: 'Next ball', body: { action: 'step' } },
  { label: 'Force 6', body: { action: 'step', outcome: { runs: 6 } } },
  { label: 'Force wicket', body: { action: 'step', outcome: { wicket: true } } },
  { label: 'New game', body: { action: 'newgame' } },
];

export default function AdminBar({ matchId, token, toast }) {
  const [busy, setBusy] = useState(false);
  const run = async (a) => {
    setBusy(true);
    try {
      await api(`/api/matches/${matchId}/simulate`, { method: 'POST', token, body: a.body });
      toast({ title: `Simulator: ${a.label}` });
    } catch (err) {
      toast({ title: 'Simulator error', body: err.message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="card admin" role="group" aria-label="Admin simulator controls">
      <span className="tiny muted">Admin</span>
      {ACTIONS.map((a) => (
        <button key={a.label} type="button" className="btn ghost small" disabled={busy} onClick={() => run(a)}>{a.label}</button>
      ))}
    </div>
  );
}
