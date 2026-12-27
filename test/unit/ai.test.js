import { test } from 'node:test';
import assert from 'node:assert/strict';
import { numbersIn, checkGrounded } from '../../server/ai/guard.js';
import { buildFacts, createAsker, ruleAnswer, REFUSAL } from '../../server/ai/ask.js';
import { createCommentator } from '../../server/ai/commentary.js';
import { computeHighlights } from '../../server/ai/summary.js';
import { buildScorecard } from '../../server/cricket.js';
import { freshInnings, nextBall } from '../../server/simulator.js';

const match = { id: 't', title: 'Mumbai Monsoons vs Chennai Cyclones', teamA: 'Mumbai Monsoons', teamB: 'Chennai Cyclones', maxOvers: 5, looping: true };
const silent = { info() {}, warn() {}, error() {} };

function balls(outcomes) {
  const st = freshInnings(match, { game: 1, innings: 1, inningsOfGame: 1 });
  return outcomes.map((o, i) => nextBall(st, i + 1, { forced: o }));
}
const R = (runs) => ({ kind: 'run', runs });
// Arjun 4,4,1 | Rohan 6, bowled | Vikram 2 (end of over, swap) | Arjun 1  => 18/1 in 1.1
const sample = balls([R(4), R(4), R(1), R(6), { kind: 'wicket', wicketKind: 'bowled' }, R(2), R(1)]);
const facts = buildFacts(match, sample, { maxOvers: 5 });

/** A fake LLM that returns a canned reply. */
const fakeLLM = (reply) => ({ enabled: true, chat: async () => (typeof reply === 'string' ? reply : JSON.stringify(reply)), chatJson: async () => reply });

test('numbersIn reads digits and number words', () => {
  assert.deepEqual([...numbersIn('He hit 2 sixes and scored 14.5 runs')].sort(), ['14.5', '2']);
  assert.ok(numbersIn('a FOUR through covers').has('4'));
  assert.ok(numbersIn('brought up his fifty').has('50'));
});

test('grounding guard rejects invented numbers and unknown players', () => {
  assert.equal(checkGrounded('Arjun Mehta has 10 runs', facts).ok, true);
  const bad = checkGrounded('Arjun Mehta has 47 runs', facts);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.badNumbers, ['47']);
  const badPlayer = checkGrounded('Kunal Bhatia is batting well', facts);
  assert.equal(badPlayer.ok, false);
  assert.deepEqual(badPlayer.badPlayers, ['Kunal Bhatia']);
});

test('rule answers come straight from the scorecard', () => {
  const top = ruleAnswer('who is the top scorer?', facts);
  assert.match(top, /Arjun Mehta 10\* \(4 balls, SR 250\)/);
  assert.match(ruleAnswer("what's the score", facts), /Mumbai Monsoons 18\/1 \(1\.1 ov/);
  assert.match(ruleAnswer('best bowler?', facts), /1\/17/);
  assert.match(ruleAnswer('How many runs has Rohan Kulkarni scored', facts), /Rohan Kulkarni — batting: 6 off 2 balls .*b /);
  assert.match(ruleAnswer('who has hit the most sixes', facts), /Rohan Kulkarni has hit the most sixes: 1/);
});

test('asker refuses predictions and out-of-scope questions without calling the LLM', async () => {
  let called = 0;
  const llm = { enabled: true, chatJson: async () => { called += 1; return null; } };
  const asker = createAsker({ llm, log: silent });
  assert.equal((await asker.answer('Who will win the match?', facts)).source, 'refusal');
  assert.equal((await asker.answer("What's the weather at the stadium?", facts)).answer, REFUSAL);
  assert.equal((await asker.answer("What is Arjun Mehta's career average?", facts)).answer, REFUSAL);
  assert.equal(called, 0);
});

test('asker throws away an LLM answer that invents a number', async () => {
  const asker = createAsker({ llm: fakeLLM({ answerable: true, answer: 'The partnership is worth 73 runs.' }), log: silent });
  const res = await asker.answer('describe the bowling of the innings in one line', facts);
  assert.equal(res.answer, REFUSAL);
  const ok = createAsker({ llm: fakeLLM({ answerable: true, answer: 'Mumbai Monsoons are 18/1 after 1.1 overs.', citations: ['innings[0].score', 'innings[0].overs'] }), log: silent });
  const res2 = await ok.answer('describe the innings in one line', facts);
  assert.equal(res2.source, 'ai');
});

test('asker without an LLM refuses unknown questions instead of guessing', async () => {
  const asker = createAsker({ llm: { enabled: false }, log: silent });
  assert.equal((await asker.answer('describe the vibe of the innings', facts)).answer, REFUSAL);
});

test('commentary keeps grounded AI lines and drops invented ones', async () => {
  const ball = sample[3]; // Rohan's six
  const good = createCommentator({ llm: fakeLLM(`${ball.bowler} to ${ball.batter}, SIX! Massive hit, ${ball.battingTeam} move to ${ball.score.runs}/${ball.score.wickets}.`), log: silent });
  assert.match(await good.generate(ball), /SIX/);
  const bad = createCommentator({ llm: fakeLLM(`${ball.batter} smashes it 98 metres for his 3rd six!`), log: silent });
  assert.equal(await bad.generate(ball), null);
  const disabled = createCommentator({ llm: { enabled: false }, log: silent });
  assert.equal(await disabled.generate(ball), null);
});

test('innings summary always has 3 data-backed highlights', () => {
  const [inn] = buildScorecard(sample);
  const h = computeHighlights(inn);
  assert.equal(h.length, 3);
  assert.match(h[0], /Arjun Mehta top-scored with 10\* off 4 balls/);
  for (const line of h) assert.equal(checkGrounded(line, inn).ok, true, line);
});
