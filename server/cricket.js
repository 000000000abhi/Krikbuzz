// Pure cricket domain logic. No I/O here, so the simulator, the API, the AI grounding
// layer and the unit tests all compute the scoreboard from the same function.

export const BUCKETS = ['0-5', '6-10', '11+'];

export function bucketFor(runs) {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

export function normalizeBucket(input) {
  if (input === undefined || input === null) return null;
  const s = String(input).trim().replace(/\s+/g, '').replace(/[–—]/g, '-').toLowerCase();
  const map = { '0-5': '0-5', '0to5': '0-5', '6-10': '6-10', '6to10': '6-10', '11+': '11+', '11plus': '11+', '11': '11+' };
  return map[s] || null;
}

/** 10 points for the exact bucket, 3 for an adjacent bucket, 0 otherwise. */
export function pointsFor(predicted, actualRuns) {
  const actual = bucketFor(actualRuns);
  const diff = Math.abs(BUCKETS.indexOf(predicted) - BUCKETS.indexOf(actual));
  if (diff === 0) return 10;
  if (diff === 1) return 3;
  return 0;
}

export function oversLabel(legalBalls) {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

export function runRate(runs, legalBalls) {
  if (!legalBalls) return 0;
  return Math.round((runs * 6 * 100) / legalBalls) / 100;
}

/** Global innings number -> game number and innings-of-game (1 or 2). */
export function inningsParts(innings) {
  return { game: Math.ceil(innings / 2), inningsOfGame: innings % 2 === 1 ? 1 : 2 };
}

export function dismissalText(ball) {
  switch (ball.wicketKind) {
    case 'bowled': return `b ${ball.bowler}`;
    case 'lbw': return `lbw b ${ball.bowler}`;
    case 'caught': return `c ${ball.fielder || 'sub'} b ${ball.bowler}`;
    case 'stumped': return `st ${ball.fielder || 'wk'} b ${ball.bowler}`;
    case 'run out': return `run out (${ball.fielder || 'sub'})`;
    default: return 'out';
  }
}

export const BOWLER_WICKETS = new Set(['bowled', 'lbw', 'caught', 'stumped']);

function emptyInnings(innings, ball) {
  return {
    innings,
    ...inningsParts(innings),
    battingTeam: ball.battingTeam,
    bowlingTeam: ball.bowlingTeam,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    extras: { wides: 0, noballs: 0, byes: 0, legbyes: 0, total: 0 },
    fours: 0,
    sixes: 0,
    target: ball.score?.target ?? null,
    batting: new Map(),
    bowling: new Map(),
    overs: new Map(), // over index -> { runs, wickets, legal, balls: [labels] }
    fallOfWickets: [],
    lastSeq: 0,
    complete: false,
  };
}

function batterEntry(inn, name, order) {
  if (!inn.batting.has(name)) {
    inn.batting.set(name, { name, order: order ?? inn.batting.size, runs: 0, balls: 0, fours: 0, sixes: 0, out: false, dismissal: 'not out' });
  }
  return inn.batting.get(name);
}

function bowlerEntry(inn, name) {
  if (!inn.bowling.has(name)) {
    inn.bowling.set(name, { name, legalBalls: 0, runs: 0, wickets: 0, maidens: 0, wides: 0, noballs: 0 });
  }
  return inn.bowling.get(name);
}

export function ballChip(ball) {
  if (ball.isWicket) return 'W';
  if (ball.extraType === 'wide') return `${ball.extras}wd`;
  if (ball.extraType === 'noball') return ball.runsBat ? `${ball.runsBat}nb` : 'nb';
  if (ball.extraType === 'bye') return `${ball.extras}b`;
  if (ball.extraType === 'legbye') return `${ball.extras}lb`;
  return String(ball.runsBat);
}

/** Apply one delivery to an innings accumulator (mutates `inn`). */
export function applyBall(inn, ball) {
  const total = ball.runsBat + ball.extras;
  inn.runs += total;
  inn.lastSeq = ball.seq;
  if (ball.score?.target) inn.target = ball.score.target;

  const ex = inn.extras;
  if (ball.extraType === 'wide') ex.wides += ball.extras;
  else if (ball.extraType === 'noball') ex.noballs += ball.extras;
  else if (ball.extraType === 'bye') ex.byes += ball.extras;
  else if (ball.extraType === 'legbye') ex.legbyes += ball.extras;
  ex.total += ball.extras;

  batterEntry(inn, ball.batter);
  batterEntry(inn, ball.nonStriker);
  const bat = inn.batting.get(ball.batter);
  bat.runs += ball.runsBat;
  if (ball.extraType !== 'wide') bat.balls += 1;
  if (ball.runsBat === 4) { bat.fours += 1; inn.fours += 1; }
  if (ball.runsBat === 6) { bat.sixes += 1; inn.sixes += 1; }

  const bowl = bowlerEntry(inn, ball.bowler);
  const conceded = ball.runsBat + (ball.extraType === 'wide' || ball.extraType === 'noball' ? ball.extras : 0);
  bowl.runs += conceded;
  if (ball.extraType === 'wide') bowl.wides += ball.extras;
  if (ball.extraType === 'noball') bowl.noballs += ball.extras;

  if (!inn.overs.has(ball.over)) inn.overs.set(ball.over, { over: ball.over, bowler: ball.bowler, runs: 0, conceded: 0, wickets: 0, legal: 0, balls: [] });
  const ov = inn.overs.get(ball.over);
  ov.runs += total;
  ov.conceded += conceded;
  ov.balls.push(ballChip(ball));

  if (ball.isLegal) {
    inn.legalBalls += 1;
    bowl.legalBalls += 1;
    ov.legal += 1;
    if (ov.legal === 6 && ov.conceded === 0) bowl.maidens += 1;
  }

  if (ball.isWicket) {
    inn.wickets += 1;
    ov.wickets += 1;
    const out = batterEntry(inn, ball.dismissed || ball.batter);
    out.out = true;
    out.dismissal = dismissalText(ball);
    if (BOWLER_WICKETS.has(ball.wicketKind)) bowl.wickets += 1;
    inn.fallOfWickets.push({ wicket: inn.wickets, runs: inn.runs, over: oversLabel(inn.legalBalls), batter: out.name });
  }
  if (ball.inningsComplete) inn.complete = true;
  return inn;
}

function finalizeInnings(inn) {
  const batting = [...inn.batting.values()]
    .sort((a, b) => a.order - b.order)
    .map((b) => ({ ...b, strikeRate: b.balls ? Math.round((b.runs * 10000) / b.balls) / 100 : 0 }));
  const bowling = [...inn.bowling.values()].map((b) => ({
    ...b,
    overs: oversLabel(b.legalBalls),
    economy: runRate(b.runs, b.legalBalls),
  }));
  const overs = [...inn.overs.values()].sort((a, b) => a.over - b.over);
  const out = {
    innings: inn.innings,
    game: inn.game,
    inningsOfGame: inn.inningsOfGame,
    battingTeam: inn.battingTeam,
    bowlingTeam: inn.bowlingTeam,
    runs: inn.runs,
    wickets: inn.wickets,
    legalBalls: inn.legalBalls,
    overs: oversLabel(inn.legalBalls),
    runRate: runRate(inn.runs, inn.legalBalls),
    extras: inn.extras,
    fours: inn.fours,
    sixes: inn.sixes,
    target: inn.target,
    complete: inn.complete,
    lastSeq: inn.lastSeq,
    batting,
    bowling,
    overSummaries: overs,
    fallOfWickets: inn.fallOfWickets,
  };
  if (inn.target) {
    out.required = Math.max(0, inn.target - inn.runs);
  }
  return out;
}

/** Build full scorecards (one per innings) from an ordered list of balls. */
export function buildScorecard(balls) {
  const byInnings = new Map();
  for (const ball of balls) {
    if (!byInnings.has(ball.innings)) byInnings.set(ball.innings, emptyInnings(ball.innings, ball));
    applyBall(byInnings.get(ball.innings), ball);
  }
  return [...byInnings.values()].sort((a, b) => a.innings - b.innings).map(finalizeInnings);
}

/** The compact live scoreboard shown at the top of the screen. */
export function buildScoreboard(match, balls, maxOvers) {
  const innings = buildScorecard(balls);
  const current = innings[innings.length - 1] || null;
  const last = balls[balls.length - 1] || null;
  if (!current || !last) {
    return { matchId: match.id, title: match.title, status: 'waiting', lastSeq: 0, innings: [], current: null };
  }
  const striker = current.batting.find((b) => b.name === last.nextStriker) || null;
  const nonStriker = current.batting.find((b) => b.name === last.nextNonStriker) || null;
  const thisOverIndex = last.inningsComplete ? last.over : Math.floor(current.legalBalls / 6);
  const thisOver = current.overSummaries.find((o) => o.over === thisOverIndex) || null;
  const bowler = current.bowling.find((b) => b.name === last.bowler) || null;
  const ballsLeft = maxOvers ? Math.max(0, maxOvers * 6 - current.legalBalls) : null;
  const requiredRunRate = current.target && ballsLeft ? runRate(Math.max(0, current.target - current.runs), ballsLeft) : null;
  return {
    matchId: match.id,
    title: match.title,
    status: last.gameResult ? 'result' : last.inningsComplete ? 'innings_break' : 'live',
    lastSeq: last.seq,
    game: current.game,
    maxOvers,
    current: {
      innings: current.innings,
      inningsOfGame: current.inningsOfGame,
      battingTeam: current.battingTeam,
      bowlingTeam: current.bowlingTeam,
      runs: current.runs,
      wickets: current.wickets,
      overs: current.overs,
      legalBalls: current.legalBalls,
      runRate: current.runRate,
      target: current.target,
      required: current.required ?? null,
      ballsLeft,
      requiredRunRate,
      striker: striker && { name: striker.name, runs: striker.runs, balls: striker.balls },
      nonStriker: nonStriker && { name: nonStriker.name, runs: nonStriker.runs, balls: nonStriker.balls },
      bowler: bowler && { name: bowler.name, overs: bowler.overs, runs: bowler.runs, wickets: bowler.wickets },
      thisOver: thisOver ? thisOver.balls : [],
    },
    predictOver: openOverFor(last, maxOvers),
    result: last.gameResult || null,
    innings: innings.map((i) => ({ innings: i.innings, inningsOfGame: i.inningsOfGame, battingTeam: i.battingTeam, runs: i.runs, wickets: i.wickets, overs: i.overs, complete: i.complete })),
  };
}

/**
 * The over fans can currently predict: the first over (of the current or next innings)
 * that has not had a single delivery yet. Once any delivery of an over exists it is locked.
 */
export function openOverFor(lastBall, maxOvers) {
  if (!lastBall) return { innings: 1, over: 0 };
  if (lastBall.inningsComplete) return { innings: lastBall.innings + 1, over: 0 };
  const next = lastBall.over + 1;
  if (maxOvers && next >= maxOvers) return { innings: lastBall.innings + 1, over: 0 };
  return { innings: lastBall.innings, over: next };
}

/** Deterministic, data-only commentary used when the LLM is slow or unavailable. */
export function templateCommentary(ball) {
  const who = `${ball.bowler} to ${ball.batter}`;
  if (ball.isWicket) {
    const how = {
      bowled: 'clean bowled',
      lbw: 'trapped lbw',
      caught: `caught by ${ball.fielder}`,
      stumped: `stumped by ${ball.fielder}`,
      'run out': `run out by ${ball.fielder}`,
    }[ball.wicketKind] || 'out';
    return `${who}, OUT! ${ball.dismissed || ball.batter} is ${how}. ${ball.battingTeam} ${ball.score.runs}/${ball.score.wickets}.`;
  }
  // Only facts carried by the ball: no invented shot types, lines or fielding positions.
  const score = `${ball.battingTeam} ${ball.score.runs}/${ball.score.wickets}`;
  if (ball.extraType === 'wide') return `${who}, wide, ${ball.extras} extra. ${score}.`;
  if (ball.extraType === 'noball') return `${who}, no-ball${ball.runsBat ? ` and ${ball.runsBat} off the bat` : ''}. ${score}.`;
  if (ball.extraType === 'bye') return `${who}, ${ball.extras} bye${ball.extras > 1 ? 's' : ''}. ${score}.`;
  if (ball.extraType === 'legbye') return `${who}, ${ball.extras} leg bye${ball.extras > 1 ? 's' : ''}. ${score}.`;
  switch (ball.runsBat) {
    case 0: return `${who}, no run. ${score}.`;
    case 1: return `${who}, 1 run. ${score}.`;
    case 4: return `${who}, FOUR! ${score}.`;
    case 6: return `${who}, SIX! ${score}.`;
    default: return `${who}, ${ball.runsBat} runs. ${score}.`;
  }
}
