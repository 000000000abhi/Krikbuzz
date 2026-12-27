// All SQL lives here. Routes and services talk to the store, never to the db directly.
import { BUCKETS, pointsFor } from './cricket.js';

const rowToBall = (r) => ({
  ...r.data,
  commentary: r.commentary ?? r.data.commentary ?? null,
  commentarySource: r.commentary_source ?? r.data.commentarySource ?? null,
});

export function createStore(db) {
  return {
    db,

    // ---------- users ----------
    async createUser({ email, name, passwordHash, role = 'fan' }) {
      const { rows } = await db.query(
        `INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, $3, $4)
         ON CONFLICT (email) DO NOTHING RETURNING id, email, name, role, created_at`,
        [email, name, passwordHash, role],
      );
      return rows[0] || null;
    },
    async userByEmail(email) {
      const { rows } = await db.query('SELECT * FROM users WHERE email = $1', [email]);
      return rows[0] || null;
    },
    async userById(id) {
      const { rows } = await db.query('SELECT id, email, name, role, created_at FROM users WHERE id = $1', [id]);
      return rows[0] || null;
    },
    async insertAdminIfAbsent({ email, name, passwordHash }) {
      const { rows } = await db.query(
        `INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, $3, 'admin')
         ON CONFLICT (email) DO NOTHING RETURNING id`,
        [email, name, passwordHash],
      );
      return rows.length > 0;
    },
    async upsertAdmin({ email, name, passwordHash }) {
      await db.query(
        `INSERT INTO users (email, name, password_hash, role) VALUES ($1, $2, $3, 'admin')
         ON CONFLICT (email) DO UPDATE SET role = 'admin', password_hash = EXCLUDED.password_hash`,
        [email, name, passwordHash],
      );
    },

    // ---------- matches ----------
    async upsertMatch(m) {
      await db.query(
        `INSERT INTO matches (id, title, team_a, team_b, max_overs, looping, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, team_a = EXCLUDED.team_a, team_b = EXCLUDED.team_b,
           max_overs = EXCLUDED.max_overs, looping = EXCLUDED.looping`,
        [m.id, m.title, m.teamA, m.teamB, m.maxOvers, m.looping, m.status || 'live'],
      );
    },
    async setMatchStatus(id, status) {
      await db.query('UPDATE matches SET status = $2 WHERE id = $1', [id, status]);
    },
    async listMatches() {
      const { rows } = await db.query(
        `SELECT m.*, (SELECT max(seq) FROM balls b WHERE b.match_id = m.id) AS last_seq
         FROM matches m ORDER BY m.created_at`,
      );
      return rows.map(toMatch);
    },
    async getMatch(id) {
      const { rows } = await db.query('SELECT m.*, NULL AS last_seq FROM matches m WHERE id = $1', [id]);
      return rows[0] ? toMatch(rows[0]) : null;
    },

    // ---------- balls ----------
    async insertBall(ball) {
      await db.query(
        `INSERT INTO balls (match_id, seq, innings, over_no, data, commentary, commentary_source)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [ball.matchId, ball.seq, ball.innings, ball.over, JSON.stringify(ball), ball.commentary ?? null, ball.commentarySource ?? null],
      );
    },
    async setCommentary(matchId, seq, text, source) {
      await db.query('UPDATE balls SET commentary = $3, commentary_source = $4 WHERE match_id = $1 AND seq = $2', [matchId, seq, text, source]);
    },
    async ballsSince(matchId, since, limit = 100000) {
      const { rows } = await db.query(
        'SELECT data, commentary, commentary_source FROM balls WHERE match_id = $1 AND seq > $2 ORDER BY seq ASC LIMIT $3',
        [matchId, since, limit],
      );
      return rows.map(rowToBall);
    },
    async lastBall(matchId) {
      const { rows } = await db.query('SELECT data, commentary, commentary_source FROM balls WHERE match_id = $1 ORDER BY seq DESC LIMIT 1', [matchId]);
      return rows[0] ? rowToBall(rows[0]) : null;
    },
    async ballsForInnings(matchId, fromInnings, toInnings = fromInnings) {
      const { rows } = await db.query(
        'SELECT data, commentary, commentary_source FROM balls WHERE match_id = $1 AND innings BETWEEN $2 AND $3 ORDER BY seq ASC',
        [matchId, fromInnings, toInnings],
      );
      return rows.map(rowToBall);
    },
    async overRuns(matchId, innings, over) {
      const { rows } = await db.query(
        `SELECT coalesce(sum((data->>'runsBat')::int + (data->>'extras')::int), 0)::int AS runs
         FROM balls WHERE match_id = $1 AND innings = $2 AND over_no = $3`,
        [matchId, innings, over],
      );
      return rows[0].runs;
    },
    async seqBounds(matchId) {
      const { rows } = await db.query('SELECT min(seq) AS oldest, max(seq) AS latest FROM balls WHERE match_id = $1', [matchId]);
      return { oldestSeq: rows[0]?.oldest === null ? 0 : Number(rows[0].oldest), latestSeq: rows[0]?.latest === null ? 0 : Number(rows[0].latest) };
    },
    async pruneBalls(matchId, keepFromInnings) {
      const r = await db.query('DELETE FROM balls WHERE match_id = $1 AND innings < $2', [matchId, keepFromInnings]);
      return r.rowCount;
    },
    async resetMatch(matchId) {
      await db.query('DELETE FROM balls WHERE match_id = $1', [matchId]);
      await db.query('DELETE FROM predictions WHERE match_id = $1', [matchId]);
      await db.query('DELETE FROM innings_summaries WHERE match_id = $1', [matchId]);
    },

    // ---------- predictions ----------
    /**
     * Atomic lock check + insert: the row is only written if no delivery of this over
     * (or any later over/innings) exists yet, and the UNIQUE constraint blocks doubles.
     */
    async insertPrediction({ matchId, userId, innings, over, bucket }) {
      const { rows } = await db.query(
        `INSERT INTO predictions (match_id, user_id, innings, over_no, bucket)
         SELECT $1, $2, $3, $4, $5
         WHERE NOT EXISTS (
           SELECT 1 FROM balls WHERE match_id = $1 AND (innings > $3 OR (innings = $3 AND over_no >= $4))
         )
         ON CONFLICT (match_id, user_id, innings, over_no) DO NOTHING
         RETURNING id, match_id, user_id, innings, over_no, bucket, points, created_at`,
        [matchId, userId, innings, over, bucket],
      );
      return rows[0] ? toPrediction(rows[0]) : null;
    },
    async findPrediction(matchId, userId, innings, over) {
      const { rows } = await db.query(
        'SELECT * FROM predictions WHERE match_id = $1 AND user_id = $2 AND innings = $3 AND over_no = $4',
        [matchId, userId, innings, over],
      );
      return rows[0] ? toPrediction(rows[0]) : null;
    },
    async userPredictions(matchId, userId, limit = 30) {
      const { rows } = await db.query(
        'SELECT * FROM predictions WHERE match_id = $1 AND user_id = $2 ORDER BY innings DESC, over_no DESC LIMIT $3',
        [matchId, userId, limit],
      );
      return rows.map(toPrediction);
    },
    /** Abandoned overs (admin new game) can never be scored, so their pending predictions are voided. */
    async voidPendingPredictions(matchId, fromInnings, toInningsExclusive) {
      const r = await db.query(
        'DELETE FROM predictions WHERE match_id = $1 AND innings >= $2 AND innings < $3 AND points IS NULL',
        [matchId, fromInnings, toInningsExclusive],
      );
      return r.rowCount;
    },
    /** Overs after an innings ended early (all out / chase done) will never be bowled. */
    async voidUnplayedOvers(matchId, innings, afterOver) {
      const r = await db.query(
        'DELETE FROM predictions WHERE match_id = $1 AND innings = $2 AND over_no > $3 AND points IS NULL',
        [matchId, innings, afterOver],
      );
      return r.rowCount;
    },
    async scoreOver(matchId, innings, over, actualRuns) {
      const pts = BUCKETS.map((b) => pointsFor(b, actualRuns));
      const r = await db.query(
        `UPDATE predictions
         SET points = CASE bucket WHEN '0-5' THEN $4::int WHEN '6-10' THEN $5::int ELSE $6::int END,
             actual_runs = $7, scored_at = now()
         WHERE match_id = $1 AND innings = $2 AND over_no = $3 AND points IS NULL`,
        [matchId, innings, over, pts[0], pts[1], pts[2], actualRuns],
      );
      return r.rowCount;
    },
    async predictionCounts(matchId, innings, over) {
      const { rows } = await db.query(
        'SELECT bucket, count(*)::int AS n FROM predictions WHERE match_id = $1 AND innings = $2 AND over_no = $3 GROUP BY bucket',
        [matchId, innings, over],
      );
      const out = { '0-5': 0, '6-10': 0, '11+': 0 };
      for (const r of rows) out[r.bucket] = r.n;
      return out;
    },
    async leaderboard(matchId, limit = 50) {
      // Only fans with at least one scored over; equal points and exact hits share a rank.
      const { rows } = await db.query(
        `SELECT user_id, name, points, scored, exact,
                rank() OVER (ORDER BY points DESC, exact DESC)::int AS rank
         FROM (
           SELECT u.id AS user_id, u.name,
                  coalesce(sum(p.points), 0)::int AS points,
                  count(*) FILTER (WHERE p.points IS NOT NULL)::int AS scored,
                  count(*) FILTER (WHERE p.points = 10)::int AS exact,
                  min(p.created_at) AS first_at
           FROM predictions p JOIN users u ON u.id = p.user_id
           WHERE p.match_id = $1
           GROUP BY u.id, u.name
         ) t
         WHERE scored > 0
         ORDER BY points DESC, exact DESC, first_at ASC
         LIMIT $2`,
        [matchId, limit],
      );
      return rows.map((r) => ({ rank: r.rank, userId: r.user_id, name: r.name, points: r.points, predictions: r.scored, exact: r.exact }));
    },

    // ---------- chat ----------
    async insertChat({ matchId, userId, userName, text }) {
      const { rows } = await db.query(
        'INSERT INTO chat_messages (match_id, user_id, user_name, text) VALUES ($1, $2, $3, $4) RETURNING *',
        [matchId, userId, userName, text],
      );
      return toChat(rows[0]);
    },
    async recentChat(matchId, limit = 50) {
      const { rows } = await db.query('SELECT * FROM chat_messages WHERE match_id = $1 ORDER BY id DESC LIMIT $2', [matchId, limit]);
      return rows.reverse().map(toChat);
    },

    // ---------- innings summaries ----------
    async saveSummary(matchId, innings, summary) {
      await db.query(
        `INSERT INTO innings_summaries (match_id, innings, summary) VALUES ($1, $2, $3)
         ON CONFLICT (match_id, innings) DO UPDATE SET summary = EXCLUDED.summary`,
        [matchId, innings, JSON.stringify(summary)],
      );
    },
    async summaries(matchId, limit = 6) {
      const { rows } = await db.query('SELECT summary FROM innings_summaries WHERE match_id = $1 ORDER BY innings DESC LIMIT $2', [matchId, limit]);
      return rows.map((r) => r.summary);
    },

    // ---------- push + kv ----------
    async savePushSubscription(matchId, sub) {
      await db.query(
        `INSERT INTO push_subscriptions (endpoint, match_id, subscription) VALUES ($1, $2, $3)
         ON CONFLICT (endpoint) DO UPDATE SET match_id = EXCLUDED.match_id, subscription = EXCLUDED.subscription`,
        [sub.endpoint, matchId, JSON.stringify(sub)],
      );
    },
    async deletePushSubscription(endpoint) {
      await db.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
    },
    async pushSubscriptionByEndpoint(endpoint) {
      const { rows } = await db.query('SELECT subscription FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
      return rows[0]?.subscription || null;
    },
    async pushSubscriptions(matchId) {
      const { rows } = await db.query('SELECT subscription FROM push_subscriptions WHERE match_id = $1', [matchId]);
      return rows.map((r) => r.subscription);
    },
    async kvGet(key) {
      const { rows } = await db.query('SELECT value FROM kv WHERE key = $1', [key]);
      return rows[0]?.value ?? null;
    },
    async kvSet(key, value) {
      await db.query('INSERT INTO kv (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, JSON.stringify(value)]);
    },
    async kvDelete(key) {
      await db.query('DELETE FROM kv WHERE key = $1', [key]);
    },
    async kvSetIfAbsent(key, value) {
      await db.query('INSERT INTO kv (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [key, JSON.stringify(value)]);
      return this.kvGet(key);
    },
  };
}

function toMatch(r) {
  return {
    id: r.id,
    title: r.title,
    teamA: r.team_a,
    teamB: r.team_b,
    maxOvers: r.max_overs,
    looping: r.looping,
    status: r.status,
    lastSeq: r.last_seq === null || r.last_seq === undefined ? undefined : Number(r.last_seq),
  };
}

function toPrediction(r) {
  return {
    id: r.id,
    matchId: r.match_id,
    userId: r.user_id,
    innings: r.innings,
    over: r.over_no,
    bucket: r.bucket,
    points: r.points ?? null,
    actualRuns: r.actual_runs ?? null,
    createdAt: r.created_at,
  };
}

function toChat(r) {
  return { id: r.id, matchId: r.match_id, userId: r.user_id, user: r.user_name, text: r.text, createdAt: r.created_at };
}
