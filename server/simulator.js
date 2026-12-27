// Ball simulator: drives the always-live demo match (id "demo") and any admin-created match.
// State is rebuilt from the last stored ball, so a restart (or a new leader instance after
// failover) continues the same innings with the next seq.
import { oversLabel, runRate } from './cricket.js';
import { MAX_BALL_INTERVAL_MS as MAX_INTERVAL } from './config.js';

export const SQUADS = {
  'Mumbai Monsoons': ['Arjun Mehta', 'Rohan Kulkarni', 'Vikram Rao', 'Siddharth Iyer', 'Kabir Shah', 'Aditya Desai', 'Nikhil Patil', 'Harsh Joshi', 'Pranav Naik', 'Yash Thakur', 'Omkar Sawant'],
  'Chennai Cyclones': ['Karthik Raman', 'Surya Prakash', 'Dinesh Babu', 'Gokul Nathan', 'Murali Venkat', 'Bharath Kumar', 'Hari Subramanian', 'Prasanna Iyengar', 'Ravi Chandran', 'Senthil Raj', 'Arvind Selvam'],
  'Delhi Dynamos': ['Kunal Bhatia', 'Varun Malhotra', 'Ishaan Kapoor', 'Manav Sethi', 'Rahul Arora', 'Tarun Gill', 'Dev Khanna', 'Sahil Batra', 'Mohit Chawla', 'Ankit Suri', 'Gaurav Bedi'],
  'Kolkata Comets': ['Sourav Basu', 'Arnab Ghosh', 'Debashis Roy', 'Ritwik Sen', 'Subhro Dutta', 'Anirban Pal', 'Tanmay Bose', 'Indranil Saha', 'Pritam Das', 'Sayan Mitra', 'Koushik Nag'],
};

export const DEMO_MATCH = {
  id: 'demo',
  title: 'Mumbai Monsoons vs Chennai Cyclones',
  teamA: 'Mumbai Monsoons',
  teamB: 'Chennai Cyclones',
  looping: true,
};

export function squadFor(team) {
  return SQUADS[team] || Array.from({ length: 11 }, (_, i) => `${team} Player ${i + 1}`);
}

const WEIGHTS = [
  [{ kind: 'run', runs: 0 }, 27],
  [{ kind: 'run', runs: 1 }, 30],
  [{ kind: 'run', runs: 2 }, 10],
  [{ kind: 'run', runs: 3 }, 2],
  [{ kind: 'run', runs: 4 }, 13],
  [{ kind: 'run', runs: 6 }, 7],
  [{ kind: 'wicket' }, 4.5],
  [{ kind: 'wide', extras: 1 }, 3.5],
  [{ kind: 'noball', runsBat: 0 }, 1],
  [{ kind: 'noball', runsBat: 1 }, 0.5],
  [{ kind: 'legbye', extras: 1 }, 1.5],
  [{ kind: 'bye', extras: 1 }, 0.5],
];
const TOTAL_WEIGHT = WEIGHTS.reduce((s, [, w]) => s + w, 0);
const WICKET_KINDS = [['caught', 55], ['bowled', 20], ['lbw', 13], ['run out', 8], ['stumped', 4]];

function pick(rng, pairs, total) {
  let r = rng() * total;
  for (const [v, w] of pairs) {
    r -= w;
    if (r <= 0) return v;
  }
  return pairs[0][0];
}

export function freshInnings(match, { game, innings, inningsOfGame, target = null }) {
  const firstBatting = game % 2 === 1 ? match.teamA : match.teamB;
  const other = firstBatting === match.teamA ? match.teamB : match.teamA;
  const battingTeam = inningsOfGame === 1 ? firstBatting : other;
  const bowlingTeam = battingTeam === match.teamA ? match.teamB : match.teamA;
  const battingOrder = squadFor(battingTeam);
  const fielders = squadFor(bowlingTeam);
  return {
    matchId: match.id,
    maxOvers: match.maxOvers,
    game,
    innings,
    inningsOfGame,
    battingTeam,
    bowlingTeam,
    battingOrder,
    bowlers: fielders.slice(6, 11),
    fielders,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    striker: battingOrder[0],
    nonStriker: battingOrder[1],
    nextBatterIdx: 2,
    target,
  };
}

/** Rebuild the generator state from the last stored ball (or start game 1). */
export function restoreState(match, lastBall) {
  if (!lastBall) return freshInnings(match, { game: 1, innings: 1, inningsOfGame: 1 });
  if (lastBall.gameResult) {
    return freshInnings(match, { game: lastBall.game + 1, innings: lastBall.innings + 1, inningsOfGame: 1 });
  }
  if (lastBall.inningsComplete) {
    return freshInnings(match, { game: lastBall.game, innings: lastBall.innings + 1, inningsOfGame: 2, target: lastBall.score.runs + 1 });
  }
  const st = freshInnings(match, { game: lastBall.game, innings: lastBall.innings, inningsOfGame: lastBall.inningsOfGame, target: lastBall.score.target ?? null });
  st.runs = lastBall.score.runs;
  st.wickets = lastBall.score.wickets;
  st.legalBalls = lastBall.score.legalBalls;
  st.striker = lastBall.nextStriker;
  st.nonStriker = lastBall.nextNonStriker;
  st.nextBatterIdx = st.wickets + 2;
  return st;
}

/** The state that follows a stored ball (handles innings / game transitions). */
export function stateAfter(match, ball, state) {
  if (ball.gameResult) return match.looping ? restoreState(match, ball) : null;
  if (ball.inningsComplete) return restoreState(match, ball);
  return state;
}

export function normalizeForced(input) {
  if (!input || typeof input !== 'object') return null;
  if (input.wicket) return { kind: 'wicket', wicketKind: typeof input.wicket === 'string' ? input.wicket : undefined };
  if (input.extra === 'wide') return { kind: 'wide', extras: Number(input.runs) || 1 };
  if (input.extra === 'noball') return { kind: 'noball', runsBat: Number(input.runs) || 0 };
  if (input.extra === 'bye' || input.extra === 'legbye') return { kind: input.extra, extras: Number(input.runs) || 1 };
  if (input.runs !== undefined && [0, 1, 2, 3, 4, 5, 6].includes(Number(input.runs))) return { kind: 'run', runs: Number(input.runs) };
  return null;
}

/**
 * Produce the next delivery. Mutates `st` to the post-ball state and returns the ball.
 * Every field of the ball is derived from this state, so commentary and Q&A can be grounded on it.
 */
export function nextBall(st, seq, { forced = null, rng = Math.random } = {}) {
  const outcome = forced || pick(rng, WEIGHTS, TOTAL_WEIGHT);
  const over = Math.floor(st.legalBalls / 6);
  const bowler = st.bowlers[over % st.bowlers.length];
  const batter = st.striker;
  const nonStriker = st.nonStriker;

  let runsBat = 0;
  let extras = 0;
  let extraType = null;
  let isLegal = true;
  let isWicket = false;
  let wicketKind = null;
  let fielder = null;
  let ranRuns = 0;

  switch (outcome.kind) {
    case 'run':
      runsBat = outcome.runs;
      ranRuns = outcome.runs === 4 || outcome.runs === 6 ? 0 : outcome.runs;
      break;
    case 'wide':
      extraType = 'wide';
      extras = outcome.extras;
      isLegal = false;
      ranRuns = outcome.extras - 1;
      break;
    case 'noball':
      extraType = 'noball';
      extras = 1;
      runsBat = outcome.runsBat;
      isLegal = false;
      ranRuns = outcome.runsBat === 4 || outcome.runsBat === 6 ? 0 : outcome.runsBat;
      break;
    case 'bye':
    case 'legbye':
      extraType = outcome.kind;
      extras = outcome.extras;
      ranRuns = outcome.extras === 4 ? 0 : outcome.extras;
      break;
    case 'wicket':
      isWicket = true;
      wicketKind = outcome.wicketKind || pick(rng, WICKET_KINDS, 100);
      if (wicketKind !== 'bowled' && wicketKind !== 'lbw') {
        const pool = wicketKind === 'stumped' ? [st.fielders[5]] : st.fielders.filter((f) => f !== bowler);
        fielder = pool[Math.floor(rng() * pool.length)];
      }
      break;
    default:
      throw new Error(`unknown outcome ${outcome.kind}`);
  }

  st.runs += runsBat + extras;
  if (isLegal) st.legalBalls += 1;
  let dismissed = null;
  let newBatter = null;
  if (isWicket) {
    st.wickets += 1;
    dismissed = batter;
    if (st.wickets < 10) {
      newBatter = st.battingOrder[st.nextBatterIdx] || null;
      st.nextBatterIdx += 1;
      st.striker = newBatter;
    } else {
      st.striker = null;
    }
  }
  if (ranRuns % 2 === 1) [st.striker, st.nonStriker] = [st.nonStriker, st.striker];
  const overComplete = isLegal && st.legalBalls % 6 === 0;
  if (overComplete) [st.striker, st.nonStriker] = [st.nonStriker, st.striker];

  const allOut = st.wickets >= 10;
  const oversDone = st.legalBalls >= st.maxOvers * 6;
  const chased = st.target !== null && st.runs >= st.target;
  const inningsComplete = allOut || oversDone || chased;

  let gameResult = null;
  if (inningsComplete && st.inningsOfGame === 2) {
    if (chased) gameResult = `${st.battingTeam} won by ${10 - st.wickets} wicket${10 - st.wickets === 1 ? '' : 's'}`;
    else if (st.runs === st.target - 1) gameResult = 'Match tied';
    else gameResult = `${st.bowlingTeam} won by ${st.target - 1 - st.runs} run${st.target - 1 - st.runs === 1 ? '' : 's'}`;
  }

  const legalInOver = st.legalBalls - over * 6;
  const ballsLeft = Math.max(0, st.maxOvers * 6 - st.legalBalls);
  return {
    type: 'ball',
    matchId: st.matchId,
    seq,
    game: st.game,
    innings: st.innings,
    inningsOfGame: st.inningsOfGame,
    battingTeam: st.battingTeam,
    bowlingTeam: st.bowlingTeam,
    over,
    ballInOver: isLegal ? legalInOver : legalInOver + 1,
    label: `${over}.${isLegal ? legalInOver : legalInOver + 1}`,
    batter,
    nonStriker,
    bowler,
    runsBat,
    extras,
    extraType,
    runs: runsBat + extras,
    isLegal,
    isWicket,
    wicketKind,
    dismissed,
    fielder,
    newBatter,
    nextStriker: st.striker,
    nextNonStriker: st.nonStriker,
    overComplete: overComplete || inningsComplete,
    inningsComplete,
    gameResult,
    score: {
      runs: st.runs,
      wickets: st.wickets,
      legalBalls: st.legalBalls,
      overs: oversLabel(st.legalBalls),
      runRate: runRate(st.runs, st.legalBalls),
      target: st.target,
      required: st.target !== null ? Math.max(0, st.target - st.runs) : null,
      ballsLeft,
    },
    commentary: null,
    ts: Date.now(),
    // The over fans can predict after this ball (same rule as GET /predictions/open).
    nextOpenOver: inningsComplete
      ? { innings: st.innings + 1, over: 0 }
      : over + 1 >= st.maxOvers ? { innings: st.innings + 1, over: 0 } : { innings: st.innings, over: over + 1 },
  };
}

/**
 * Runs one timer per live match. Ticks are serialized per match so an admin "step"
 * and the timer can never produce two balls with the same seq.
 */
export const newGameKey = (matchId) => `newgame:${matchId}`;

const simError = (status, code, message) => Object.assign(new Error(message), { status, code });

export class Simulator {
  constructor({ store, bus, config, onBall = () => {}, decorate = (b) => b, log = console }) {
    this.store = store;
    this.bus = bus;
    this.config = config;
    this.onBall = onBall;
    this.decorate = decorate;
    this.log = log;
    this.onNewGame = null; // (matchId, {game, abandonedFrom}) => Promise
    this.sims = new Map();
    this.running = false;
  }

  async start() {
    this.running = true;
    const matches = await this.store.listMatches();
    for (const m of matches) if (m.status === 'live') await this.startMatch(m);
  }

  stop() {
    this.running = false;
    for (const sim of this.sims.values()) { clearTimeout(sim.timer); clearTimeout(sim.resumeTimer); }
    this.sims.clear();
  }

  async startMatch(match, { intervalMs } = {}) {
    if (this.sims.has(match.id)) return this.sims.get(match.id);
    const last = await this.store.lastBall(match.id);
    // An admin "new game" that hasn't bowled its first ball yet survives a restart.
    const marker = await this.store.kvGet(newGameKey(match.id));
    const pendingNewGame = Boolean(marker && last && marker.afterSeq === last.seq);
    const sim = {
      match,
      state: pendingNewGame ? freshInnings(match, { game: marker.game, innings: marker.innings, inningsOfGame: 1 }) : restoreState(match, last),
      seq: last ? last.seq : 0,
      pendingNewGame,
      paused: false,
      intervalMs: Math.min(MAX_INTERVAL, intervalMs || this.config.ballIntervalMs),
      timer: null,
      resumeTimer: null,
      lastTickAt: 0,
      chain: Promise.resolve(),
    };
    this.sims.set(match.id, sim);
    this.schedule(sim, Math.min(sim.intervalMs, 500)); // resume quickly after a restart
    return sim;
  }

  schedule(sim, delay) {
    clearTimeout(sim.timer);
    if (!this.running || sim.paused || !this.sims.has(sim.match.id)) return;
    // Fixed cadence: subtract the time the last tick took, so I/O never stretches the gap.
    const wait = delay ?? Math.max(0, sim.intervalMs - (Date.now() - sim.lastTickAt));
    sim.timer = setTimeout(() => {
      sim.lastTickAt = Date.now();
      this.tick(sim.match.id).finally(() => this.schedule(sim));
    }, wait);
    sim.timer.unref?.();
  }

  tick(matchId, forced = null) {
    const sim = this.sims.get(matchId);
    if (!sim) return Promise.resolve(null);
    const run = sim.chain.then(() => this.produce(sim, forced));
    sim.chain = run.catch(() => {});
    return run;
  }

  async produce(sim, forced) {
    if (!sim.state) return null;
    const draft = structuredClone(sim.state);
    sim.lastTickAt = Date.now(); // admin steps count too, so the timer never fires right after one
    const ball = this.decorate(nextBall(draft, sim.seq + 1, { forced }));
    try {
      await this.store.insertBall(ball); // persist first: replay must never miss a published ball
    } catch (err) {
      this.log.error('[sim] insert failed, resyncing from db', err.message);
      const last = await this.store.lastBall(sim.match.id);
      sim.seq = last ? last.seq : 0;
      sim.state = restoreState(sim.match, last);
      return null;
    }
    sim.seq = ball.seq;
    sim.state = stateAfter(sim.match, ball, draft);
    if (sim.pendingNewGame) {
      sim.pendingNewGame = false;
      this.store.kvDelete(newGameKey(sim.match.id)).catch(() => {});
    }
    await this.bus.publish(sim.match.id, ball);
    if (ball.gameResult && sim.match.looping) {
      const keepFrom = ball.innings + 1 - 2 * Math.max(1, this.config.keepGames - 1);
      if (keepFrom > 1) this.store.pruneBalls(sim.match.id, keepFrom).catch(() => {});
    }
    if (!sim.state) {
      clearTimeout(sim.timer);
      this.sims.delete(sim.match.id);
      await this.store.setMatchStatus(sim.match.id, 'completed');
    }
    Promise.resolve()
      .then(() => this.onBall(sim.match, ball))
      .catch((err) => this.log.error('[sim] afterBall hook failed', err));
    return ball;
  }

  async command({ matchId, action = 'step', outcome, intervalMs }) {
    let sim = this.sims.get(matchId);
    switch (action) {
      case 'step': {
        if (!sim) throw simError(409, 'match_not_running', 'Match is not running; start it first');
        const ball = await this.tick(matchId, normalizeForced(outcome));
        return { ok: true, ball };
      }
      case 'pause': {
        if (!sim) throw simError(409, 'match_not_running', 'Match is not running');
        sim.paused = true;
        clearTimeout(sim.timer);
        clearTimeout(sim.resumeTimer);
        // The looping demo must stay "always live": a forgotten pause undoes itself.
        if (sim.match.looping && this.config.demoMaxPauseMs > 0) {
          sim.resumeTimer = setTimeout(() => { sim.paused = false; this.schedule(sim, sim.intervalMs); }, this.config.demoMaxPauseMs);
          sim.resumeTimer.unref?.();
        }
        return { ok: true, paused: true, autoResumeMs: sim.match.looping ? this.config.demoMaxPauseMs : null };
      }
      case 'resume':
        if (!sim) throw simError(409, 'match_not_running', 'Match is not running');
        sim.paused = false;
        clearTimeout(sim.resumeTimer);
        this.schedule(sim, sim.intervalMs); // a full interval, so fans can still predict the open over
        return { ok: true, paused: false };
      case 'speed': {
        const ms = Math.min(MAX_INTERVAL, Math.max(200, Number(intervalMs) || this.config.ballIntervalMs));
        if (sim) { sim.intervalMs = ms; this.schedule(sim); }
        return { ok: true, intervalMs: ms };
      }
      case 'start': {
        const match = await this.store.getMatch(matchId);
        if (!match) throw simError(404, 'match_not_found', 'Match not found');
        await this.store.setMatchStatus(matchId, 'live');
        sim = await this.startMatch({ ...match, status: 'live' }, { intervalMs });
        return { ok: true, started: true };
      }
      case 'stop':
        if (sim?.match.looping || matchId === 'demo') throw simError(409, 'demo_always_live', 'The looping demo match cannot be stopped; use pause (it auto-resumes)');
        if (sim) { clearTimeout(sim.timer); this.sims.delete(matchId); }
        await this.store.setMatchStatus(matchId, 'stopped');
        return { ok: true, stopped: true };
      case 'newgame':
      case 'reset': {
        // seq keeps increasing across games so connected clients never see it go backwards.
        if (!sim) throw simError(409, 'match_not_running', 'Match is not running');
        await sim.chain;
        const last = await this.store.lastBall(matchId);
        const game = last ? last.game + 1 : 1;
        const innings = 2 * game - 1;
        sim.state = freshInnings(sim.match, { game, innings, inningsOfGame: 1 });
        sim.pendingNewGame = Boolean(last);
        if (last) {
          // Predictions open for the new game's first over straight away (see openOver in app.js).
          await this.store.kvSet(newGameKey(matchId), { game, innings, afterSeq: last.seq });
          // Only the abandoned innings' overs are void; the new game's (innings >= `innings`) are kept,
          // so a second click or a call right after a natural result deletes nothing valid.
          if (this.onNewGame && !last.gameResult) await this.onNewGame(matchId, { game, abandonedFrom: last.innings, abandonedTo: innings });
        }
        await this.bus.publish(matchId, { type: 'new_game', matchId, game, innings });
        return { ok: true, game, innings };
      }
      default:
        throw simError(400, 'unknown_action', `Unknown action "${action}". Use step, pause, resume, speed, start, stop or newgame`);
    }
  }

  status() {
    return [...this.sims.values()].map((s) => ({ matchId: s.match.id, seq: s.seq, paused: s.paused, intervalMs: s.intervalMs }));
  }
}
