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

const BATCH_SYSTEM = [
  'You are a lively Indian cricket TV commentator.',
  'The JSON array lists consecutive deliveries. For EACH delivery write exactly ONE line (max 25 words) of commentary.',
  'Use ONLY facts in that delivery\'s object. Do not invent shot types, fielding positions, distances, speeds, crowd details, records or any number not in it.',
  'Only name players that appear in that object. Write numbers as digits. No hashtags, no emojis.',
  'Respond as JSON: {"lines": [{"seq": <seq of the delivery>, "text": "..."}]}',
].join(' ');

const MAX_BATCH = 8;
const MAX_BATCH_AGE_MS = 30_000;

/**
 * Per-ball AI commentary, or per-over batches when the provider's daily quota is small.
 * mode: 'ball' | 'over' | 'auto' (auto = 'over' when the provider reports < 5000 requests/day).
 */
export function createCommentator({ llm, perMinute = 30, hasViewers = () => true, mode = 'auto', log = console }) {
  // Token bucket so a 1-ball-every-2s feed stays inside provider per-minute limits.
  let tokens = perMinute;
  let last = Date.now();
  const refill = () => {
    const now = Date.now();
    tokens = Math.min(perMinute, tokens + ((now - last) / 60_000) * perMinute);
    last = now;
  };
  const pending = [];

  function currentMode() {
    if (mode === 'ball' || mode === 'over') return mode;
    const q = typeof llm.quota === 'function' ? llm.quota() : [];
    const known = q.filter((x) => x.limit !== null && !x.retired);
    return known.length && known.every((x) => x.limit < 5000) ? 'over' : 'ball';
  }

  function grounded(line, ball) {
    const text = oneLine(String(line || '').split('\n')[0]);
    if (text.length < 8) return null;
    // Players from the squads and real-world names are checked; Title Case exclamations
    // ("Cracking Shot!") are fine in commentary.
    const verdict = checkGrounded(text, { ...commentaryFacts(ball), ballNumber: ball.ballInOver });
    if (!verdict.ok) {
      log.info?.(`[commentary] rejected ungrounded line for seq ${ball.seq}: ${JSON.stringify(verdict)}`);
      return null;
    }
    return text;
  }

  async function generate(ball) {
    if (!llm.enabled || !hasViewers(ball.matchId)) return null;
    refill();
    const exciting = ball.isWicket || ball.runsBat >= 4 || ball.inningsComplete;
    if (tokens < 1 || (!exciting && tokens < 3)) return null;
    tokens -= 1;
    const raw = await llm.chat(
      [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: JSON.stringify(commentaryFacts(ball)) },
      ],
      { maxTokens: 60, temperature: 0.8, timeoutMs: 3500 },
    );
    return raw ? grounded(raw, ball) : null;
  }

  async function flush() {
    const batch = pending.splice(0, pending.length);
    if (!batch.length) return [];
    const res = await llm.chatJson(
      [
        { role: 'system', content: BATCH_SYSTEM },
        { role: 'user', content: JSON.stringify(batch.map((b) => ({ seq: b.seq, ...commentaryFacts(b) }))) },
      ],
      { maxTokens: 70 * batch.length, temperature: 0.8, timeoutMs: 8000 },
    );
    const out = [];
    for (const item of Array.isArray(res?.lines) ? res.lines : []) {
      const ball = batch.find((b) => b.seq === Number(item?.seq));
      const text = ball && grounded(item.text, ball);
      if (text && !out.some((o) => o.seq === ball.seq)) out.push({ seq: ball.seq, text });
    }
    return out;
  }

  /** Called for every ball; resolves to the AI lines ready now ([] if none). */
  async function handle(ball) {
    if (!llm.enabled || !hasViewers(ball.matchId)) return [];
    if (currentMode() === 'ball') {
      const text = await generate(ball);
      return text ? [{ seq: ball.seq, text }] : [];
    }
    pending.push(ball);
    const oldest = pending[0];
    const due = ball.overComplete || ball.inningsComplete || pending.length >= MAX_BATCH || Date.now() - oldest.ts > MAX_BATCH_AGE_MS;
    return due ? flush() : [];
  }

  return { generate, handle, mode: currentMode };
}
