import { ballChip } from '@shared/cricket.js';
import { BallChip } from './Scoreboard.jsx';

export default function Feed({ balls }) {
  if (!balls.length) {
    return (
      <div className="empty card">
        <p><strong>No balls bowled yet in this game.</strong></p>
        <p className="muted">Commentary appears here ball by ball.</p>
      </div>
    );
  }
  const recent = balls.slice(-90).reverse();
  const items = [];
  let prevKey = null;
  for (const b of recent) {
    const key = `${b.innings}-${b.over}`;
    if (key !== prevKey) {
      items.push(
        <li key={`h-${key}`} className="over-sep" aria-hidden="true">
          {b.battingTeam} · Over {b.over + 1}
        </li>,
      );
      prevKey = key;
    }
    items.push(
      <li key={b.seq} className={`ball-row ${b.isWicket ? 'is-w' : ''} ${b.runsBat >= 4 ? 'is-boundary' : ''}`}>
        <span className="ball-label">{b.label}</span>
        <BallChip value={ballChip(b)} small />
        <div className="ball-text">
          <p>{b.commentary}</p>
          <p className="muted tiny">
            {b.score.runs}/{b.score.wickets}
            {b.commentarySource === 'ai' && <span className="ai-tag" title="AI-written line, checked against the ball data">AI</span>}
          </p>
        </div>
      </li>,
    );
    if (b.inningsComplete) {
      items.splice(items.length - 1, 0, (
        <li key={`end-${b.seq}`} className="over-sep end">
          {b.gameResult ? b.gameResult : `End of innings: ${b.battingTeam} ${b.score.runs}/${b.score.wickets}`}
        </li>
      ));
    }
  }
  return (
    <div className="card feed">
      <h2 className="sr-only">Ball by ball commentary</h2>
      <ol className="feed-list" aria-label="Ball by ball, newest first">{items}</ol>
    </div>
  );
}
