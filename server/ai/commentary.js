// AI commentary: one line per ball, generated from that ball's data only.
// The ball is already published (with a template line) before this runs, so the LLM can
// never block or delay the live feed. If the AI line is late, invalid or ungrounded we
// keep the template line.
import { checkGrounded, oneLine } from './guard.js';

export function commentaryFacts(ball) {
  const f = {
    over: ball.label,
    bowler: ball.bowler,
    batter: ball.batter,
    battingTeam: ball.battingTeam,
    bowlingTeam: ball.bowlingTeam,
    runsOffBat: ball.runsBat,
    extras: ball.extras,
    extraType: ball.extraType,
    wicket: ball.isWicket ? { kind: ball.wicketKind, out: ball.dismissed, fielder: ball.fielder, newBatter: ball.newBatter } : null,
    scoreAfterBall: `${ball.score.runs}/${ball.score.wickets} in ${ball.score.overs} overs`,
  };
  if (ball.score.target) f.chase = { target: ball.score.target, runsNeeded: ball.score.required, ballsLeft: ball.score.ballsLeft };
  if (ball.inningsComplete) f.inningsOver = true;
  if (ball.gameResult) f.result = ball.gameResult;
  return f;
}

const SYSTEM = [
  'You are a lively Indian cricket TV commentator.',
  'Write exactly ONE line (max 25 words) of live commentary for the delivery described in the JSON.',
  'Use ONLY facts present in the JSON. Do not invent shot types, fielding positions, distances, speeds, crowd details, records or any number not in the JSON.',
  'Only name players that appear in the JSON. Write numbers as digits. No hashtags, no emojis, no quotes.',
].join(' ');

export function createCommentator({ llm, perMinute = 30, hasViewers = () => true, log = console }) {
  // Token bucket so a 1-ball-every-2s feed stays inside free-tier provider limits.
  let tokens = perMinute;
  let last = Date.now();
  const refill = () => {
    const now = Date.now();
    tokens = Math.min(perMinute, tokens + ((now - last) / 60_000) * perMinute);
    last = now;
  };

  async function generate(ball) {
    if (!llm.enabled || !hasViewers(ball.matchId)) return null;
    refill();
    const exciting = ball.isWicket || ball.runsBat >= 4 || ball.inningsComplete;
    if (tokens < 1 || (!exciting && tokens < 3)) return null;
    tokens -= 1;
    const facts = commentaryFacts(ball);
    const raw = await llm.chat(
      [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: JSON.stringify(facts) },
      ],
      { maxTokens: 60, temperature: 0.8, timeoutMs: 3500 },
    );
    if (!raw) return null;
    const line = oneLine(raw.split('\n')[0]);
    if (line.length < 8) return null;
    // Players from the squads and real-world names are checked; Title Case exclamations
    // ("Cracking Shot!") are fine in commentary.
    const verdict = checkGrounded(line, { ...facts, ballNumber: ball.ballInOver });
    if (!verdict.ok) {
      log.info?.(`[commentary] rejected ungrounded line for seq ${ball.seq}: ${JSON.stringify(verdict)}`);
      return null;
    }
    return line;
  }

  return { generate };
}
