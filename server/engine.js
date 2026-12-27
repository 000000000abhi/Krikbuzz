// Side effects that run after every ball has been stored and published. None of these
// are on the critical path of the feed: the ball has already reached the fans.
import { bucketFor, templateCommentary } from './cricket.js';

export function createEngine({ store, bus, commentator, summarizer, push, log = console }) {
  async function scoreOver(match, ball) {
    const runs = await store.overRuns(match.id, ball.innings, ball.over);
    const scored = await store.scoreOver(match.id, ball.innings, ball.over, runs);
    await bus.publish(match.id, { type: 'over_complete', innings: ball.innings, over: ball.over, runs, bucket: bucketFor(runs), scored });
    const leaderboard = await store.leaderboard(match.id, 20);
    await bus.publish(match.id, { type: 'leaderboard', leaderboard });
  }

  async function aiCommentary(match, ball) {
    // Per ball, or a whole over at once when the provider's daily quota is small.
    const lines = await commentator.handle(ball);
    for (const { seq, text } of lines) {
      await store.setCommentary(match.id, seq, text, 'ai');
      await bus.publish(match.id, { type: 'commentary', ballSeq: seq, text, source: 'ai' });
    }
  }

  async function inningsSummary(match, ball) {
    const balls = await store.ballsForInnings(match.id, ball.innings);
    const summary = await summarizer.summarize(balls, ball);
    if (!summary) return;
    await store.saveSummary(match.id, ball.innings, summary);
    await bus.publish(match.id, summary);
  }

  return {
    /** Fill in the instant, deterministic commentary before the ball is stored. */
    decorate(ball) {
      ball.commentary = templateCommentary(ball);
      ball.commentarySource = 'template';
      return ball;
    },
    async afterBall(match, ball) {
      const jobs = [aiCommentary(match, ball)];
      if (ball.overComplete) jobs.push(scoreOver(match, ball));
      if (ball.inningsComplete) {
        jobs.push(inningsSummary(match, ball));
        jobs.push(store.voidUnplayedOvers(match.id, ball.innings, ball.over));
      }
      if (ball.isWicket && push) jobs.push(push.notifyWicket(ball));
      const results = await Promise.allSettled(jobs);
      for (const r of results) if (r.status === 'rejected') log.error('[engine]', r.reason?.message || r.reason);
    },
  };
}
