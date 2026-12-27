import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { HttpError } from './auth.js';
import { buildScoreboard, buildScorecard, normalizeBucket, openOverFor } from './cricket.js';
import { buildFacts } from './ai/ask.js';
import { newGameKey } from './simulator.js';

const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export function createApp(deps) {
  const { config, store, bus, auth, simulate, asker, moderator, chatLimiter, askLimiter, authLimiters, push, health, feedReads = new Map() } = deps;
  const app = express();
  app.disable('x-powered-by');
  // Trust only the proxy hops in front of us (1 = Render/nginx), so a client can't pick its own
  // req.ip with a forged X-Forwarded-For and dodge per-IP limits.
  app.set('trust proxy', config.trustProxy);
  app.use(express.json({ limit: '32kb' }));
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (req.path.startsWith('/api/')) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'OPTIONS') return res.sendStatus(204);
    }
    return next();
  });

  // ---- scoreboard cache: recomputed only when a newer ball has been seen on the bus ----
  const latestSeq = new Map();
  const boardCache = new Map();
  bus.onEvent(({ matchId, payload }) => {
    if (payload.type === 'ball') latestSeq.set(matchId, Math.max(latestSeq.get(matchId) || 0, payload.seq));
  });

  async function currentGameBalls(matchId) {
    const last = await store.lastBall(matchId);
    if (!last) return { last: null, balls: [] };
    const balls = await store.ballsForInnings(matchId, 2 * last.game - 1, 2 * last.game);
    return { last, balls };
  }

  async function scoreboardFor(match) {
    const cached = boardCache.get(match.id);
    if (cached && latestSeq.has(match.id) && cached.lastSeq === latestSeq.get(match.id)) return cached;
    const { balls } = await currentGameBalls(match.id);
    const board = buildScoreboard(match, balls, match.maxOvers);
    boardCache.set(match.id, board);
    return board;
  }

  /** The over open for predictions; an admin "new game" opens the new game's over 0 at once. */
  async function openOver(match) {
    const last = await store.lastBall(match.id);
    const marker = last ? await store.kvGet(newGameKey(match.id)) : null;
    if (marker && marker.afterSeq === last.seq) return { innings: marker.innings, over: 0 };
    return openOverFor(last, match.maxOvers);
  }

  const toInt = (v) => (typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : v);
  const tooMany = (res, rl, msg) => {
    const secs = Math.max(1, Math.ceil(rl.retryAfterMs / 1000));
    res.setHeader('Retry-After', String(secs));
    return new HttpError(429, 'rate_limited', msg, { retryAfter: secs });
  };

  const loadMatch = ah(async (req, _res, next) => {
    const match = await store.getMatch(req.params.id);
    if (!match) throw new HttpError(404, 'match_not_found', `No match with id "${req.params.id}"`);
    req.match = match;
    if (req.method === 'GET') feedReads.set(match.id, Date.now()); // someone is following this match
    next();
  });

  const optionalUser = ah(async (req, _res, next) => {
    req.user = await auth.userFromRequest(req).catch(() => null);
    next();
  });

  // ---------------- health & auth ----------------
  app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));
  app.get('/api/health/details', auth.requireAuth, auth.requireRole('admin'), ah(async (_req, res) => res.json({ status: 'ok', ...(await health()) })));

  app.post('/api/auth/signup', ah(async (req, res) => {
    const rl = await authLimiters.signup.hit(`signup:${req.ip}`);
    if (!rl.allowed) throw tooMany(res, rl, 'Too many sign-ups from this network, try again shortly');
    res.status(201).json(await auth.signup(req.body));
  }));
  app.post('/api/auth/login', ah(async (req, res) => {
    // Brute-force guard keyed by (client IP, account): an attacker can only lock out their own
    // attempts, never the real owner. The slot is taken BEFORE the password check, so parallel
    // guesses can't all slip through; a successful login clears it.
    const key = `login:${req.ip}|${String(req.body?.email || '').trim().toLowerCase()}`;
    const rl = await authLimiters.loginFail.hit(key);
    if (!rl.allowed) throw tooMany(res, rl, 'Too many login attempts for this account from your network, try again later');
    const result = await auth.login(req.body);
    await authLimiters.loginFail.reset(key);
    res.json(result);
  }));
  app.get('/api/auth/me', auth.requireAuth, (req, res) => res.json({ user: req.user }));

  // ---------------- matches & balls ----------------
  app.get('/api/matches', ah(async (_req, res) => {
    const matches = await store.listMatches();
    const out = await Promise.all(matches.map(async (m) => {
      const board = await scoreboardFor(m);
      return { ...m, lastSeq: board.lastSeq, scoreboard: board.current, result: board.result, live: m.status === 'live' };
    }));
    res.json({ matches: out });
  }));

  app.post('/api/matches', auth.requireAuth, auth.requireRole('admin'), ah(async (req, res) => {
    const { id, title, teamA, teamB, maxOvers = 5, looping = false } = req.body || {};
    if (!/^[a-z0-9-]{2,40}$/.test(String(id || ''))) throw new HttpError(400, 'invalid_id', 'id must be 2-40 chars of a-z, 0-9 or -');
    if (!teamA || !teamB || teamA === teamB) throw new HttpError(400, 'invalid_teams', 'teamA and teamB are required and must differ');
    const overs = Math.min(50, Math.max(1, Number(maxOvers) || 5));
    if (await store.getMatch(id)) throw new HttpError(409, 'match_exists', 'Match id already exists');
    await store.upsertMatch({ id, title: title || `${teamA} vs ${teamB}`, teamA, teamB, maxOvers: overs, looping: Boolean(looping), status: 'stopped' });
    res.status(201).json({ match: await store.getMatch(id) });
  }));

  app.get('/api/matches/:id', loadMatch, ah(async (req, res) => {
    res.json({ match: req.match, scoreboard: await scoreboardFor(req.match) });
  }));

  // One-shot bootstrap for the web client: the current game's balls (the client runs the same
  // scorecard reducer locally), plus summaries, leaderboard and recent chat.
  app.get('/api/matches/:id/live', loadMatch, ah(async (req, res) => {
    const { balls } = await currentGameBalls(req.match.id);
    const [summaries, leaderboard, chat, bounds] = await Promise.all([
      store.summaries(req.match.id, 4),
      store.leaderboard(req.match.id, 20),
      store.recentChat(req.match.id, 50),
      store.seqBounds(req.match.id),
    ]);
    res.json({ match: req.match, scoreboard: buildScoreboard(req.match, balls, req.match.maxOvers), balls, latestSeq: bounds.latestSeq, open: await openOver(req.match), summaries, leaderboard, chat, serverTime: Date.now() });
  }));

  app.get('/api/matches/:id/scoreboard', loadMatch, ah(async (req, res) => res.json(await scoreboardFor(req.match))));

  app.get('/api/matches/:id/scorecard', loadMatch, ah(async (req, res) => {
    const { last, balls } = await currentGameBalls(req.match.id);
    res.json({ matchId: req.match.id, game: last?.game ?? null, result: last?.gameResult ?? null, innings: buildScorecard(balls) });
  }));

  app.get('/api/matches/:id/balls', loadMatch, ah(async (req, res) => {
    const since = req.query.since === undefined || req.query.since === '' ? 0 : Number(req.query.since);
    if (!Number.isInteger(since) || since < 0) throw new HttpError(400, 'invalid_since', 'since must be a non-negative integer');
    const limit = req.query.limit === undefined ? 100000 : Math.min(100000, Math.max(1, Number(req.query.limit) || 1));
    const [balls, bounds] = await Promise.all([store.ballsSince(req.match.id, since, limit), store.seqBounds(req.match.id)]);
    res.json({
      matchId: req.match.id,
      since,
      count: balls.length,
      lastSeq: balls.length ? balls[balls.length - 1].seq : Math.min(since, bounds.latestSeq),
      latestSeq: bounds.latestSeq,
      oldestSeq: bounds.oldestSeq, // older balls of the looping demo are pruned
      balls,
    });
  }));

  // ---------------- predictions ----------------
  app.get('/api/matches/:id/predictions/open', loadMatch, optionalUser, ah(async (req, res) => {
    const open = await openOver(req.match);
    const counts = await store.predictionCounts(req.match.id, open.innings, open.over);
    const mine = req.user ? await store.findPrediction(req.match.id, req.user.id, open.innings, open.over) : null;
    res.json({ ...open, displayOver: open.over + 1, counts, mine });
  }));

  app.get('/api/matches/:id/predictions/me', loadMatch, auth.requireAuth, ah(async (req, res) => {
    res.json({ predictions: await store.userPredictions(req.match.id, req.user.id) });
  }));

  app.post('/api/matches/:id/predictions', loadMatch, auth.requireAuth, ah(async (req, res) => {
    let innings = toInt(req.body?.innings);
    const over = toInt(req.body?.over);
    const bucket = normalizeBucket(req.body?.bucket);
    const open = await openOver(req.match);
    if (!Number.isInteger(innings) || innings < 1) throw new HttpError(400, 'invalid_innings', 'innings must be a positive integer (ball.innings)', { open });
    if (!Number.isInteger(over) || over < 0 || over > req.match.maxOvers) {
      throw new HttpError(400, 'invalid_over', `over must be an integer from 0 to ${req.match.maxOvers - 1} (0-based, same as ball.over). The over open now is in "open".`, { open });
    }
    if (!bucket) throw new HttpError(400, 'invalid_bucket', 'bucket must be one of "0-5", "6-10", "11+"', { open });
    // innings is the global ball.innings; 1 or 2 is also accepted as "innings of the current game".
    const game = Math.ceil(open.innings / 2);
    if (innings <= 2 && game > 1) innings += 2 * (game - 1);
    let overN = over;
    // "ball.over + 1" during an innings' last over means the next innings' first over.
    if (overN === req.match.maxOvers && innings + 1 === open.innings && open.over === 0) { innings = open.innings; overN = 0; }

    if (overN >= req.match.maxOvers) {
      throw new HttpError(400, 'invalid_over', `over must be an integer from 0 to ${req.match.maxOvers - 1} (0-based, same as ball.over). The over open now is in "open".`, { open });
    }
    const before = innings < open.innings || (innings === open.innings && overN < open.over);
    if (before) throw new HttpError(409, 'over_locked', 'Predictions for this over are locked: it has already started', { open });
    if (innings !== open.innings || overN !== open.over) {
      throw new HttpError(409, 'over_not_open', 'You can only predict the next over; see "open"', { open });
    }

    const prediction = await store.insertPrediction({ matchId: req.match.id, userId: req.user.id, innings, over: overN, bucket });
    if (!prediction) {
      const existing = await store.findPrediction(req.match.id, req.user.id, innings, overN);
      if (existing) throw new HttpError(409, 'already_predicted', 'You have already predicted this over', { prediction: existing, open });
      throw new HttpError(409, 'over_locked', 'Predictions for this over are locked: it has already started', { open: await openOver(req.match) });
    }
    res.status(201).json({ prediction });
  }));

  app.get('/api/matches/:id/leaderboard', loadMatch, ah(async (req, res) => {
    res.json({ matchId: req.match.id, leaderboard: await store.leaderboard(req.match.id, 50) });
  }));

  // ---------------- chat ----------------
  app.get('/api/matches/:id/chat', loadMatch, ah(async (req, res) => {
    res.json({ messages: await store.recentChat(req.match.id, 50) });
  }));

  app.post('/api/matches/:id/chat', loadMatch, auth.requireAuth, ah(async (req, res) => {
    const text = String(req.body?.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text) throw new HttpError(400, 'empty_message', 'Message text is required');
    if (text.length > 280) throw new HttpError(400, 'message_too_long', 'Messages are limited to 280 characters');
    // 1. Clear-cut abuse is a 422 whatever the rate limit says (and doesn't use up the quota).
    const local = moderator.local(text);
    if (local) throw new HttpError(422, 'message_blocked', `Message blocked by moderation: ${local}`, { reason: local, stage: 'filter' });
    // 2. 5 messages per 10 s per fan. Checked before the LLM so spam can't burn AI quota.
    const rl = await chatLimiter.hit(`chat:${req.user.id}`);
    if (!rl.allowed) throw tooMany(res, rl, `Slow down: ${config.chatLimit} messages per ${config.chatWindowMs / 1000} seconds`);
    // 3. AI moderation for everything the word filter can't judge.
    const verdict = await moderator.ai(text);
    if (!verdict.allowed) throw new HttpError(422, 'message_blocked', `Message blocked by moderation: ${verdict.reason}`, { reason: verdict.reason, stage: verdict.stage });
    const message = await store.insertChat({ matchId: req.match.id, userId: req.user.id, userName: req.user.name, text });
    await bus.publish(req.match.id, { type: 'chat', message });
    res.status(201).json({ message, moderation: verdict.stage });
  }));

  // ---------------- ask the match ----------------
  app.post('/api/matches/:id/ask', loadMatch, ah(async (req, res) => {
    const question = String(req.body?.question ?? '').trim();
    if (!question) throw new HttpError(400, 'empty_question', 'question is required');
    if (question.length > 300) throw new HttpError(400, 'question_too_long', 'Questions are limited to 300 characters');
    const { balls } = await currentGameBalls(req.match.id);
    const summaries = await store.summaries(req.match.id, 2);
    const facts = buildFacts(req.match, balls, { maxOvers: req.match.maxOvers, summaries });
    // Data-rule answers are free; only questions that would reach the LLM are rate limited.
    if (asker.needsLLM(question, facts)) {
      const rl = await askLimiter.hit(`ask:${req.ip}`);
      if (!rl.allowed) throw tooMany(res, rl, 'Too many open-ended questions, try again shortly');
    }
    const result = await asker.answer(question, facts);
    res.json({ question, ...result, asOfSeq: balls.length ? balls[balls.length - 1].seq : 0 });
  }));

  app.get('/api/matches/:id/summaries', loadMatch, ah(async (req, res) => {
    res.json({ summaries: await store.summaries(req.match.id, 6) });
  }));

  // ---------------- admin ----------------
  app.post('/api/matches/:id/simulate', auth.requireAuth, auth.requireRole('admin'), loadMatch, ah(async (req, res) => {
    const { action = 'step', outcome, intervalMs } = req.body || {};
    res.json(await simulate({ matchId: req.match.id, action, outcome, intervalMs }));
  }));

  // ---------------- push (bonus) ----------------
  app.get('/api/push/key', (_req, res) => {
    if (!push) return res.status(503).json({ error: 'push_unavailable' });
    return res.json({ publicKey: push.publicKey });
  });
  app.post('/api/matches/:id/push', loadMatch, ah(async (req, res) => {
    if (!push) throw new HttpError(503, 'push_unavailable', 'Push is not configured');
    const rl = await authLimiters.signup.hit(`push:${req.ip}`);
    if (!rl.allowed) throw tooMany(res, rl, 'Too many subscription attempts');
    await push.subscribe(req.match.id, req.body?.subscription);
    res.status(201).json({ ok: true });
  }));
  app.post('/api/push/test', ah(async (req, res) => {
    if (!push) throw new HttpError(503, 'push_unavailable', 'Push is not configured');
    const rl = await authLimiters.signup.hit(`pushtest:${req.ip}`);
    if (!rl.allowed) throw tooMany(res, rl, 'Too many test alerts');
    res.json(await push.sendTest(String(req.body?.endpoint || '')));
  }));
  app.delete('/api/push', ah(async (req, res) => {
    if (push && req.body?.endpoint) await push.unsubscribe(String(req.body.endpoint));
    res.json({ ok: true });
  }));

  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'not_found', 'Unknown API route')));

  // ---------------- static client (PWA) ----------------
  const dist = path.resolve(config.clientDist);
  if (fs.existsSync(path.join(dist, 'index.html'))) {
    app.use(express.static(dist, {
      index: false,
      setHeaders(res, file) {
        if (file.endsWith('sw.js') || file.endsWith('.webmanifest') || file.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache');
        else if (file.includes(`${path.sep}assets${path.sep}`)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      },
    }));
    app.get(/^\/(?!api\/|ws).*/, (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(dist, 'index.html'));
    });
  } else {
    app.get('/', (_req, res) => res.type('text').send('Krikbuzz Live API is running. Build the client with `npm run build`.'));
  }

  // ---------------- errors ----------------
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid_json', message: 'Request body must be valid JSON' });
    const status = err.status || 500;
    if (status >= 500) console.error('[api]', err);
    return res.status(status).json({ error: err.code || (status >= 500 ? 'internal_error' : 'error'), message: status >= 500 ? 'Something went wrong' : err.message, ...(err.extra || {}) });
  });

  return app;
}
