// G2: innings summary with exactly 3 highlights when an innings ends.
// Highlights are computed from the scorecard; the LLM may only rephrase the summary line,
// and that line must pass the grounding guard.
import { buildScorecard } from '../cricket.js';
import { checkGrounded, oneLine } from './guard.js';

export function computeHighlights(inn) {
  const highlights = [];
  const topBat = [...inn.batting].sort((a, b) => b.runs - a.runs || a.balls - b.balls)[0];
  if (topBat) highlights.push(`${topBat.name} top-scored with ${topBat.runs}${topBat.out ? '' : '*'} off ${topBat.balls} balls (${topBat.fours} fours, ${topBat.sixes} sixes).`);
  const topBowl = [...inn.bowling].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0];
  if (topBowl) highlights.push(`${topBowl.name} was the pick of the bowlers with ${topBowl.wickets}/${topBowl.runs} from ${topBowl.overs} overs.`);
  const bigOver = [...inn.overSummaries].sort((a, b) => b.runs - a.runs)[0];
  if (bigOver) highlights.push(`The biggest over was over ${bigOver.over + 1} from ${bigOver.bowler}, which went for ${bigOver.runs} runs.`);
  while (highlights.length < 3) highlights.push(`${inn.battingTeam} hit ${inn.fours} fours and ${inn.sixes} sixes.`);
  return highlights.slice(0, 3);
}

export function templateSummary(inn, result) {
  let s = `${inn.battingTeam} finished on ${inn.runs}/${inn.wickets} in ${inn.overs} overs at ${inn.runRate} an over.`;
  if (inn.inningsOfGame === 1) s += ` ${inn.bowlingTeam} need ${inn.runs + 1} to win.`;
  if (result) s += ` ${result}.`;
  return s;
}

export function createSummarizer({ llm, log = console }) {
  async function summarize(balls, ball) {
    const inn = buildScorecard(balls.filter((b) => b.innings === ball.innings))[0];
    if (!inn) return null;
    const highlights = computeHighlights(inn);
    const fallback = templateSummary(inn, ball.gameResult);
    const facts = {
      battingTeam: inn.battingTeam,
      bowlingTeam: inn.bowlingTeam,
      runs: inn.runs,
      wickets: inn.wickets,
      overs: inn.overs,
      runRate: inn.runRate,
      targetSet: inn.inningsOfGame === 1 ? inn.runs + 1 : null,
      result: ball.gameResult,
      highlights,
    };
    let text = fallback;
    let source = 'template';
    if (llm.enabled) {
      const raw = await llm.chat(
        [
          { role: 'system', content: 'Write a 2-sentence cricket innings summary using ONLY the JSON facts. Do not add any number, player or event that is not in the JSON. Numbers as digits.' },
          { role: 'user', content: JSON.stringify(facts) },
        ],
        { maxTokens: 120, temperature: 0.5, timeoutMs: 6000 },
      );
      const line = raw && oneLine(raw, 400);
      if (line && checkGrounded(line, facts, { strictNames: true }).ok) {
        text = line;
        source = 'ai';
      } else if (line) log.info?.('[summary] rejected ungrounded summary');
    }
    return {
      type: 'innings_summary',
      innings: inn.innings,
      game: inn.game,
      inningsOfGame: inn.inningsOfGame,
      battingTeam: inn.battingTeam,
      score: `${inn.runs}/${inn.wickets}`,
      overs: inn.overs,
      text,
      highlights,
      result: ball.gameResult || null,
      source,
      createdAt: new Date().toISOString(),
    };
  }
  return { summarize };
}
