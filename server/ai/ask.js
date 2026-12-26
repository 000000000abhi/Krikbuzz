// "Ask the match": answers come from stored balls only.
// 1) Questions about the future / outside the data are refused.
// 2) Common questions are answered by deterministic rules over the scorecard (cannot invent).
// 3) Anything else goes to the LLM with the facts JSON; its answer must pass the grounding
//    guard (every number and player must exist in the facts) or we refuse.
import { buildScorecard } from '../cricket.js';
import { checkGrounded, oneLine, playersIn } from './guard.js';

export const REFUSAL = "I can only answer from this match's recorded balls, and that isn't in the data. Try asking about the score, top scorer, best bowler, run rate, target, or a player's runs.";

const FUTURE = /\b(will|going to|gonna|predict|prediction|chance|chances|likely|odds|forecast|should|would|bet|win probability)\b/i;
const OUT_OF_SCOPE = /\b(weather|rain|pitch report|toss|venue|stadium|ground|umpire|crowd|attendance|ticket|career|average|batting average|ipl|world cup|ranking|salary|age|born|wife|captain|coach|last season|yesterday|previous match|history|record)\b/i;

const fmtBat = (b) => `${b.name} ${b.runs}${b.out ? '' : '*'} (${b.balls})`;
const fmtBowl = (b) => `${b.name} ${b.wickets}/${b.runs} (${b.overs} ov)`;

/** Everything the model is allowed to know, built from the current game's balls. */
export function buildFacts(match, balls, { maxOvers, summaries = [] } = {}) {
  const innings = buildScorecard(balls);
  const last = balls[balls.length - 1] || null;
  const allBat = innings.flatMap((i) => i.batting.map((b) => ({ ...b, team: i.battingTeam, innings: i.inningsOfGame })));
  const allBowl = innings.flatMap((i) => i.bowling.map((b) => ({ ...b, team: i.bowlingTeam, innings: i.inningsOfGame })));
  const top = [...allBat].sort((a, b) => b.runs - a.runs || a.balls - b.balls);
  const bestBowl = [...allBowl].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs);
  const current = innings[innings.length - 1] || null;
  return {
    match: match.title,
    teams: [match.teamA, match.teamB],
    oversPerInnings: maxOvers,
    game: last?.game ?? 1,
    status: last ? (last.gameResult ? 'finished' : last.inningsComplete ? 'innings break' : 'live') : 'not started',
    result: last?.gameResult || null,
    innings: innings.map((i) => ({
      inningsOfGame: i.inningsOfGame,
      battingTeam: i.battingTeam,
      bowlingTeam: i.bowlingTeam,
      score: `${i.runs}/${i.wickets}`,
      runs: i.runs,
      wickets: i.wickets,
      overs: i.overs,
      runRate: i.runRate,
      target: i.target,
      runsNeeded: i.required ?? null,
      extras: i.extras.total,
      fours: i.fours,
      sixes: i.sixes,
      complete: i.complete,
      batting: i.batting.map((b) => ({ name: b.name, runs: b.runs, balls: b.balls, fours: b.fours, sixes: b.sixes, strikeRate: b.strikeRate, status: b.dismissal })),
      bowling: i.bowling.map((b) => ({ name: b.name, overs: b.overs, runs: b.runs, wickets: b.wickets, economy: b.economy, maidens: b.maidens })),
      fallOfWickets: i.fallOfWickets,
      overs_by_over: i.overSummaries.map((o) => ({ over: o.over + 1, bowler: o.bowler, runs: o.runs, wickets: o.wickets })),
    })),
    current: current && last && !last.gameResult
      ? {
        battingTeam: current.battingTeam,
        striker: last.nextStriker,
        nonStriker: last.nextNonStriker,
        bowler: last.bowler,
        ballsLeft: last.score.ballsLeft,
      }
      : null,
    lastBall: last ? { over: last.label, bowler: last.bowler, batter: last.batter, runs: last.runs, wicket: last.isWicket ? last.dismissed : null } : null,
    leaders: {
      topScorers: top.slice(0, 3).map((b) => ({ name: b.name, team: b.team, runs: b.runs, balls: b.balls })),
      bestBowlers: bestBowl.slice(0, 3).map((b) => ({ name: b.name, team: b.team, wickets: b.wickets, runs: b.runs, overs: b.overs })),
    },
    inningsSummaries: summaries.map((s) => ({ battingTeam: s.battingTeam, highlights: s.highlights })),
    _bat: allBat,
    _bowl: allBowl,
    _innings: innings,
    _last: last,
  };
}

function publicFacts(facts) {
  const { _bat, _bowl, _innings, _last, ...rest } = facts;
  return rest;
}

function joinNames(arr) {
  if (arr.length <= 1) return arr.join('');
  return `${arr.slice(0, -1).join(', ')} and ${arr[arr.length - 1]}`;
}

/** Deterministic answers. Returns null when no rule matches. */
export function ruleAnswer(question, facts) {
  const q = question.toLowerCase();
  const inns = facts._innings;
  const cur = inns[inns.length - 1];
  const last = facts._last;
  if (!cur) return 'The match has not started yet, so there is no data to answer from.';

  const mentioned = [...playersIn(question)];
  if (mentioned.length) {
    const lines = mentioned.map((name) => {
      const bat = facts._bat.filter((b) => b.name === name);
      const bowl = facts._bowl.filter((b) => b.name === name);
      const parts = [];
      for (const b of bat) parts.push(`batting: ${b.runs}${b.out ? '' : '*'} off ${b.balls} balls (${b.fours} fours, ${b.sixes} sixes), ${b.dismissal}`);
      for (const b of bowl) parts.push(`bowling: ${b.wickets}/${b.runs} in ${b.overs} overs`);
      return parts.length ? `${name} — ${parts.join('; ')}.` : `${name} has not batted or bowled in this game yet.`;
    });
    return lines.join(' ');
  }

  if (/(top|highest|leading|best)\s*(run)?\s*(scorer|batter|batsman)|most runs|who.*scored the most/.test(q)) {
    const top = [...facts._bat].sort((a, b) => b.runs - a.runs || a.balls - b.balls);
    if (!top.length || top[0].runs === 0) return 'Nobody has scored a run off the bat yet in this game.';
    const best = top.filter((b) => b.runs === top[0].runs);
    return `Top scorer so far: ${joinNames(best.map((b) => `${fmtBat(b)} for ${b.team}`))}.`;
  }
  if (/(best|top|leading)\s*bowler|most wickets|wicket[- ]?taker|who.*(took|taken).*wickets/.test(q)) {
    const best = [...facts._bowl].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs);
    if (!best.length) return 'No overs have been bowled yet.';
    if (best[0].wickets === 0) return `No bowler has taken a wicket yet. Most economical so far: ${fmtBowl(best[0])}.`;
    return `Best bowler so far: ${fmtBowl(best[0])} for ${best[0].team}.`;
  }
  if (/most sixes|most 6s|who.*hit.*six/.test(q)) {
    const s = [...facts._bat].sort((a, b) => b.sixes - a.sixes)[0];
    if (!s || s.sixes === 0) return 'No sixes have been hit yet in this game.';
    return `${s.name} has hit the most sixes: ${s.sixes}.`;
  }
  if (/most fours|most 4s|who.*hit.*four/.test(q)) {
    const s = [...facts._bat].sort((a, b) => b.fours - a.fours)[0];
    if (!s || s.fours === 0) return 'No fours have been hit yet in this game.';
    return `${s.name} has hit the most fours: ${s.fours}.`;
  }
  if (/how many sixes|number of sixes|total sixes/.test(q)) return `${cur.battingTeam} have hit ${cur.sixes} sixes this innings (${inns.reduce((s, i) => s + i.sixes, 0)} in the game).`;
  if (/how many fours|number of fours|total fours|boundaries/.test(q)) return `${cur.battingTeam} have hit ${cur.fours} fours and ${cur.sixes} sixes this innings.`;
  if (/required run ?rate|rrr|asking rate/.test(q)) {
    if (!cur.target) return 'There is no chase on yet, so there is no required run rate.';
    const left = last.score.ballsLeft;
    const need = Math.max(0, cur.target - cur.runs);
    return `${cur.battingTeam} need ${need} from ${left} balls (required rate ${left ? Math.round((need * 600) / left) / 100 : 0}).`;
  }
  if (/run ?rate|\brr\b|scoring rate/.test(q)) return `${cur.battingTeam} are scoring at ${cur.runRate} runs per over (${cur.runs} in ${cur.overs} overs).`;
  if (/target|need|required|to win|chase|chasing/.test(q)) {
    if (!cur.target) return `${cur.battingTeam} are batting first; there is no target yet.`;
    if (last.gameResult) return `Result: ${last.gameResult}. The target was ${cur.target}.`;
    return `${cur.battingTeam} are chasing ${cur.target}: they need ${Math.max(0, cur.target - cur.runs)} runs from ${last.score.ballsLeft} balls.`;
  }
  if (/who (won|is winning)|result|winner/.test(q)) {
    if (last.gameResult) return `${last.gameResult}.`;
    return 'The game is still in progress, so there is no result yet. I don\'t predict outcomes.';
  }
  if (/extras/.test(q)) return `${cur.battingTeam}'s innings has ${cur.extras.total} extras (${cur.extras.wides} wides, ${cur.extras.noballs} no-balls, ${cur.extras.byes} byes, ${cur.extras.legbyes} leg byes).`;
  if (/who.*(bowling|bowler now|has the ball)/.test(q)) return `${last.bowler} bowled the last ball (${last.label}).`;
  if (/(who.*(batting|at the crease|on strike|in the middle))|partnership/.test(q)) {
    if (!facts.current) return 'Nobody is batting right now; the innings is over.';
    const bats = [facts.current.striker, facts.current.nonStriker].filter(Boolean).map((n) => cur.batting.find((b) => b.name === n)).filter(Boolean);
    return `At the crease: ${joinNames(bats.map(fmtBat))}.`;
  }
  if (/last (ball|delivery)/.test(q)) return `Last ball (${last.label}): ${last.bowler} to ${last.batter}, ${last.isWicket ? `WICKET, ${last.dismissed} out` : `${last.runs} run${last.runs === 1 ? '' : 's'}`}.`;
  if (/last over|this over/.test(q)) {
    const ov = cur.overSummaries[cur.overSummaries.length - 1];
    return `Over ${ov.over + 1} by ${ov.bowler}: ${ov.balls.join(' ')}, ${ov.runs} runs${ov.wickets ? `, ${ov.wickets} wicket${ov.wickets > 1 ? 's' : ''}` : ''}.`;
  }
  if (/how many wickets|wickets (fallen|down|lost)/.test(q)) return `${cur.battingTeam} have lost ${cur.wickets} wickets (${cur.runs}/${cur.wickets} in ${cur.overs} overs).`;
  if (/score|how many runs|what.*(total|happening)|status|update/.test(q)) {
    const lines = inns.map((i) => `${i.battingTeam} ${i.runs}/${i.wickets} (${i.overs} ov${i.complete ? '' : ', RR ' + i.runRate})`);
    let ans = lines.join('; ');
    if (last.gameResult) ans += `. ${last.gameResult}`;
    else if (cur.target) ans += `. Need ${Math.max(0, cur.target - cur.runs)} from ${last.score.ballsLeft} balls`;
    return `${ans}.`;
  }
  return null;
}

const ASK_SYSTEM = [
  'You answer questions about ONE live cricket game using ONLY the JSON facts provided.',
  'Rules: never invent or estimate a number, player or event. Every number in your answer must appear in the facts.',
  'If the facts do not contain the answer (future events, predictions, other matches, career stats, weather, venue, anything not in the JSON), set answerable to false.',
  'Keep answers to at most 2 short sentences. Write numbers as digits.',
  'Respond as JSON: {"answerable": true|false, "answer": "..."}',
].join(' ');

export function createAsker({ llm, log = console }) {
  async function answer(question, facts) {
    const q = String(question || '').trim();
    if (!q) return { answer: 'Ask me something about this match, like "who is the top scorer?"', grounded: true, source: 'refusal' };
    if (FUTURE.test(q)) {
      return { answer: "I only report what has happened in this match — I won't predict what will happen next.", grounded: true, source: 'refusal' };
    }
    if (OUT_OF_SCOPE.test(q)) return { answer: REFUSAL, grounded: true, source: 'refusal' };

    const rule = ruleAnswer(q, facts);
    if (rule) return { answer: rule, grounded: true, source: 'data' };

    if (!llm.enabled) return { answer: REFUSAL, grounded: true, source: 'refusal' };
    const pub = publicFacts(facts);
    const res = await llm.chatJson(
      [
        { role: 'system', content: ASK_SYSTEM },
        { role: 'user', content: `FACTS:\n${JSON.stringify(pub)}\n\nQUESTION: ${q}` },
      ],
      { maxTokens: 160, temperature: 0, timeoutMs: 6000 },
    );
    if (!res || typeof res.answer !== 'string') return { answer: REFUSAL, grounded: true, source: 'refusal' };
    if (res.answerable === false) return { answer: REFUSAL, grounded: true, source: 'refusal' };
    const text = oneLine(res.answer, 400);
    const questionNumbers = [...q.matchAll(/\d+(?:\.\d+)?/g)].map((m) => m[0]);
    const verdict = checkGrounded(text, pub, { extraAllowed: questionNumbers });
    if (!verdict.ok) {
      log.info?.(`[ask] rejected ungrounded answer ${JSON.stringify(verdict)}`);
      return { answer: REFUSAL, grounded: true, source: 'refusal' };
    }
    return { answer: text, grounded: true, source: 'ai' };
  }
  return { answer };
}
