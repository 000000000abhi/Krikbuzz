import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bucketFor, pointsFor, normalizeBucket, oversLabel, runRate, buildScorecard, buildScoreboard, openOverFor } from '../../server/cricket.js';
import { freshInnings, nextBall, restoreState, stateAfter } from '../../server/simulator.js';

const match = { id: 't', title: 'A vs B', teamA: 'Mumbai Monsoons', teamB: 'Chennai Cyclones', maxOvers: 2, looping: true };

function play(outcomes, st = freshInnings(match, { game: 1, innings: 1, inningsOfGame: 1 }), startSeq = 1) {
  const balls = [];
  let seq = startSeq;
  for (const o of outcomes) {
    const b = nextBall(st, seq++, { forced: o });
    balls.push(b);
    st = stateAfter(match, b, st);
  }
  return { balls, st };
}

test('buckets and scoring: 10 exact, 3 adjacent, 0 otherwise', () => {
  assert.equal(bucketFor(0), '0-5');
  assert.equal(bucketFor(5), '0-5');
  assert.equal(bucketFor(6), '6-10');
  assert.equal(bucketFor(10), '6-10');
  assert.equal(bucketFor(11), '11+');
  assert.equal(pointsFor('6-10', 8), 10);
  assert.equal(pointsFor('0-5', 8), 3);
  assert.equal(pointsFor('11+', 8), 3);
  assert.equal(pointsFor('11+', 2), 0);
  assert.equal(pointsFor('0-5', 20), 0);
  assert.equal(normalizeBucket(' 6 - 10 '), '6-10');
  assert.equal(normalizeBucket('11+'), '11+');
  assert.equal(normalizeBucket('7'), null);
});

test('overs count legal balls only and run rate is per 6 legal balls', () => {
  assert.equal(oversLabel(0), '0.0');
  assert.equal(oversLabel(13), '2.1');
  assert.equal(runRate(15, 14), 6.43);
  const R = (runs) => ({ kind: 'run', runs });
  const { balls } = play([R(1), { kind: 'wide', extras: 1 }, R(4), { kind: 'noball', runsBat: 2 }, R(0), { kind: 'wicket', wicketKind: 'bowled' }, R(6), R(2)]);
  const [inn] = buildScorecard(balls);
  assert.equal(inn.legalBalls, 6);
  assert.equal(inn.overs, '1.0');
  assert.equal(inn.runs, 1 + 1 + 4 + 3 + 0 + 0 + 6 + 2);
  assert.equal(inn.wickets, 1);
  assert.equal(inn.extras.wides, 1);
  assert.equal(inn.extras.noballs, 1);
  assert.equal(inn.runRate, runRate(17, 6));
  // wide is not a ball faced, no-ball is
  const faced = inn.batting.reduce((s, b) => s + b.balls, 0);
  assert.equal(faced, 7);
  // bowler is charged wides + no-balls + bat runs; wicket credited for "bowled"
  const conceded = inn.bowling.reduce((s, b) => s + b.runs, 0);
  assert.equal(conceded, 17);
  assert.equal(inn.bowling.reduce((s, b) => s + b.wickets, 0), 1);
});

test('strike rotates on odd runs and at the end of the over', () => {
  const { balls } = play([{ kind: 'run', runs: 1 }]);
  assert.equal(balls[0].nextStriker, 'Rohan Kulkarni');
  const six = play(Array.from({ length: 6 }, () => ({ kind: 'run', runs: 0 })));
  const last = six.balls[5];
  assert.equal(last.overComplete, true);
  assert.equal(last.nextStriker, 'Rohan Kulkarni', 'batters swap ends after the over');
  assert.notEqual(six.balls[0].bowler, nextBall(six.st, 7, { forced: { kind: 'run', runs: 0 } }).bowler, 'new bowler each over');
});

test('wicket brings in the next batter in order', () => {
  const { balls } = play([{ kind: 'wicket', wicketKind: 'caught' }]);
  assert.equal(balls[0].dismissed, 'Arjun Mehta');
  assert.equal(balls[0].newBatter, 'Vikram Rao');
  assert.equal(balls[0].nextStriker, 'Vikram Rao');
  assert.ok(balls[0].fielder);
});

test('innings ends at max overs, chase sets target, game result and loop', () => {
  const R = (runs) => ({ kind: 'run', runs });
  const first = play(Array.from({ length: 12 }, () => R(1)));
  const end1 = first.balls[11];
  assert.equal(end1.inningsComplete, true);
  assert.equal(end1.score.runs, 12);
  assert.equal(first.st.inningsOfGame, 2);
  assert.equal(first.st.target, 13);
  assert.equal(first.st.innings, 2);
  const second = play([R(6), R(6), R(1)], first.st, 13);
  const end2 = second.balls[2];
  assert.equal(end2.inningsComplete, true);
  assert.match(end2.gameResult, /Chennai Cyclones won by 10 wickets/);
  assert.equal(second.st.game, 2, 'demo loops into game 2');
  assert.equal(second.st.innings, 3);
});

test('restoreState continues the exact innings after a restart', () => {
  const outcomes = [1, 4, 0, 1, 6, 2, 1].map((runs) => ({ kind: 'run', runs }));
  const { balls, st } = play(outcomes);
  const restored = restoreState(match, balls[balls.length - 1]);
  for (const k of ['runs', 'wickets', 'legalBalls', 'striker', 'nonStriker', 'nextBatterIdx', 'innings']) assert.deepEqual(restored[k], st[k], k);
});

test('open over for predictions is the first over without any delivery', () => {
  assert.deepEqual(openOverFor(null, 5), { innings: 1, over: 0 });
  assert.deepEqual(openOverFor({ innings: 1, over: 2, inningsComplete: false }, 5), { innings: 1, over: 3 });
  assert.deepEqual(openOverFor({ innings: 1, over: 4, inningsComplete: false }, 5), { innings: 2, over: 0 });
  assert.deepEqual(openOverFor({ innings: 3, over: 4, inningsComplete: true }, 5), { innings: 4, over: 0 });
});

test('scoreboard shows batters, bowler and this over', () => {
  const { balls } = play([1, 0, 4].map((runs) => ({ kind: 'run', runs })));
  const board = buildScoreboard(match, balls, 2);
  assert.equal(board.current.runs, 5);
  assert.equal(board.current.overs, '0.3');
  assert.deepEqual(board.current.thisOver, ['1', '0', '4']);
  assert.equal(board.current.striker.name, 'Rohan Kulkarni');
  assert.equal(board.lastSeq, 3);
});
