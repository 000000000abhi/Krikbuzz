import { useEffect, useState } from 'react';

export default function Scorecard({ innings, summaries, result }) {
  const [sel, setSel] = useState(innings.length ? innings[innings.length - 1].innings : null);
  useEffect(() => {
    if (innings.length && !innings.some((i) => i.innings === sel)) setSel(innings[innings.length - 1].innings);
  }, [innings, sel]);

  if (!innings.length) {
    return <div className="card empty"><p><strong>The scorecard fills in once the first ball is bowled.</strong></p></div>;
  }
  const inn = innings.find((i) => i.innings === sel) || innings[innings.length - 1];
  const summary = summaries.find((s) => s.innings === inn.innings);

  return (
    <div className="stack">
      {result && <div className="card result-card" role="status">{result}</div>}
      <div className="seg" role="group" aria-label="Choose innings">
        {innings.map((i) => (
          <button key={i.innings} type="button" className={`seg-btn ${i.innings === inn.innings ? 'active' : ''}`} aria-pressed={i.innings === inn.innings} onClick={() => setSel(i.innings)}>
            {i.battingTeam} {i.runs}/{i.wickets}
          </button>
        ))}
      </div>

      {summary && (
        <div className="card summary">
          <h2 className="card-title">Innings summary {summary.source === 'ai' && <span className="ai-tag">AI</span>}</h2>
          <p>{summary.text}</p>
          <ol className="highlights">
            {summary.highlights.map((h) => <li key={h}>{h}</li>)}
          </ol>
        </div>
      )}

      <div className="card">
        <h2 className="card-title">{inn.battingTeam} — {inn.runs}/{inn.wickets} ({inn.overs} ov, RR {inn.runRate.toFixed(2)})</h2>
        <div className="table-wrap">
          <table className="table">
            <caption className="sr-only">Batting</caption>
            <thead>
              <tr><th scope="col">Batter</th><th scope="col" className="num">R</th><th scope="col" className="num">B</th><th scope="col" className="num">4s</th><th scope="col" className="num">6s</th><th scope="col" className="num">SR</th></tr>
            </thead>
            <tbody>
              {inn.batting.map((b) => (
                <tr key={b.name}>
                  <td>
                    <span className={b.out ? '' : 'not-out'}>{b.name}</span>
                    <span className="muted tiny block">{b.dismissal}</span>
                  </td>
                  <td className="num"><strong>{b.runs}</strong></td>
                  <td className="num">{b.balls}</td>
                  <td className="num">{b.fours}</td>
                  <td className="num">{b.sixes}</td>
                  <td className="num">{b.strikeRate.toFixed(1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="muted tiny">Extras {inn.extras.total} (wd {inn.extras.wides}, nb {inn.extras.noballs}, b {inn.extras.byes}, lb {inn.extras.legbyes})</p>
        {inn.fallOfWickets.length > 0 && (
          <p className="muted tiny">Fall of wickets: {inn.fallOfWickets.map((f) => `${f.runs}-${f.wicket} (${f.batter}, ${f.over})`).join(', ')}</p>
        )}
      </div>

      <div className="card">
        <h2 className="card-title">{inn.bowlingTeam} bowling</h2>
        <div className="table-wrap">
          <table className="table">
            <caption className="sr-only">Bowling</caption>
            <thead>
              <tr><th scope="col">Bowler</th><th scope="col" className="num">O</th><th scope="col" className="num">M</th><th scope="col" className="num">R</th><th scope="col" className="num">W</th><th scope="col" className="num">Econ</th></tr>
            </thead>
            <tbody>
              {inn.bowling.map((b) => (
                <tr key={b.name}>
                  <td>{b.name}</td>
                  <td className="num">{b.overs}</td>
                  <td className="num">{b.maidens}</td>
                  <td className="num">{b.runs}</td>
                  <td className="num"><strong>{b.wickets}</strong></td>
                  <td className="num">{b.economy.toFixed(2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
