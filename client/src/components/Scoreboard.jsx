const ord = (n) => (n === 1 ? '1st' : '2nd');

function chipClass(c) {
  if (c === 'W') return 'chip w';
  if (c === '4') return 'chip four';
  if (c === '6') return 'chip six';
  if (/wd|nb|lb|b$/.test(c)) return 'chip extra';
  if (c === '0') return 'chip dot';
  return 'chip';
}

export function BallChip({ value, small }) {
  return <span className={`${chipClass(value)}${small ? ' small' : ''}`} aria-label={value === '0' ? 'dot ball' : value === 'W' ? 'wicket' : `${value} runs`}>{value === '0' ? '•' : value}</span>;
}

export default function Scoreboard({ board, match, flash }) {
  if (!board || !board.current) {
    return (
      <section className="card scoreboard" aria-label="Scoreboard">
        <p className="eyebrow">{match?.title}</p>
        <div className="empty">
          <p><strong>Waiting for the first ball…</strong></p>
          <p className="muted">The live feed starts automatically.</p>
        </div>
      </section>
    );
  }
  const c = board.current;
  const prev = board.innings.filter((i) => i.innings !== c.innings).slice(-1)[0];
  const flashKind = flash && flash.seq === board.lastSeq ? flash.kind : null;

  return (
    <section className="card scoreboard" aria-label="Scoreboard">
      <div className="sb-top">
        <p className="eyebrow">{board.title} · Game {board.game}</p>
        <p className="eyebrow">{ord(c.inningsOfGame)} innings · {board.maxOvers} overs</p>
      </div>
      {prev && (
        <p className="prev-innings">
          {prev.battingTeam} <strong>{prev.runs}/{prev.wickets}</strong> <span className="muted">({prev.overs})</span>
        </p>
      )}
      <div className="sb-main">
        <div>
          <h1 className="team">{c.battingTeam}</h1>
          <p className="score" aria-live="off">
            <span className="runs">{c.runs}/{c.wickets}</span>
            <span className="overs">({c.overs} ov)</span>
          </p>
        </div>
        {flashKind && (
          <div key={board.lastSeq} className={`flash flash-${flashKind}`} aria-hidden="true">
            {flashKind === 'W' ? 'WICKET' : flashKind === '6' ? 'SIX' : 'FOUR'}
          </div>
        )}
        <dl className="rates">
          <div><dt>CRR</dt><dd>{c.runRate.toFixed(2)}</dd></div>
          {c.target && <div><dt>Target</dt><dd>{c.target}</dd></div>}
          {c.target && c.requiredRunRate !== null && !board.result && <div><dt>RRR</dt><dd>{c.requiredRunRate.toFixed(2)}</dd></div>}
        </dl>
      </div>
      {board.result ? (
        <p className="result" role="status">{board.result}</p>
      ) : c.target ? (
        <p className="equation">{c.battingTeam} need <strong>{c.required}</strong> runs from <strong>{c.ballsLeft}</strong> balls</p>
      ) : board.status === 'innings_break' ? (
        <p className="equation">Innings break — {c.bowlingTeam} need {c.runs + 1} to win</p>
      ) : null}

      <div className="sb-players">
        <div className="batters" aria-label="Batters">
          {[c.striker, c.nonStriker].filter(Boolean).map((b, i) => (
            <p key={b.name} className="player">
              <span>{b.name}{i === 0 && <span className="strike" aria-label="on strike">*</span>}</span>
              <span className="num">{b.runs} <span className="muted">({b.balls})</span></span>
            </p>
          ))}
        </div>
        {c.bowler && (
          <div className="bowler" aria-label="Bowler">
            <p className="player">
              <span>{c.bowler.name}</span>
              <span className="num">{c.bowler.wickets}-{c.bowler.runs} <span className="muted">({c.bowler.overs})</span></span>
            </p>
          </div>
        )}
      </div>
      <div className="this-over" aria-label="This over">
        <span className="muted small-label">This over</span>
        <div className="chips">
          {c.thisOver.length ? c.thisOver.map((v, i) => <BallChip key={`${i}-${v}`} value={v} />) : <span className="muted">—</span>}
        </div>
      </div>
    </section>
  );
}
