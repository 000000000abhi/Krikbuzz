# Krikbuzz Live

A real-time cricket match centre: a live scoreboard and ball-by-ball feed that reaches every
connected fan in well under a second, over-by-over run predictions with a live leaderboard,
moderated fan chat, AI commentary, and "Ask the match" answers that are grounded in stored data.

A built-in simulator keeps an always-live demo match (`demo`) running forever: one ball every
2 seconds, 5-over innings, then a new game. Teams and players are fictional.

**Live demo:** `<your deployed URL>` · **Architecture and design decisions:** [ARCHITECTURE.md](ARCHITECTURE.md)

## Features

| Requirement | Where |
|---|---|
| M1 Auth and roles (fan/admin enforced on the server) | `server/auth.js` |
| M2 Sequenced balls, scoreboard correct to the ball (legal balls only) | `server/simulator.js`, `server/cricket.js` |
| M3 WebSocket fan-out under 1 s, reconnect replay with no gaps | `server/hub.js`, `client/src/useMatchSocket.js` |
| M4 Predictions: lock at over start, one per fan per over, 10/3 scoring, live leaderboard | `server/store.js` (`insertPrediction`, `scoreOver`) |
| M5 Chat: realtime, 5 messages per 10 s, AI moderation → 422 | `server/chat.js` |
| M6 AI commentary for every ball (never blocks) and grounded "Ask the match" | `server/ai/*` |
| M7 Mobile-first UI, loading/empty/error states, keyboard and screen reader | `client/` |
| G1 Two instances behind a load balancer with Redis pub/sub | `docker-compose.yml`, `test/contract/scale.test.js` |
| G2 AI innings summary with 3 highlights | `server/ai/summary.js` |
| Bonus: wicket push notifications, offline PWA scorecard, voice Ask | `server/push.js`, `client/public/sw.js`, `client/src/components/Ask.jsx` |

## Quick start

Requires Node 20+. No database or Redis is needed locally: without `DATABASE_URL` the server uses
embedded Postgres (PGlite) in `./.data`.

```bash
npm install
npm run build        # builds the web client into client/dist
npm start            # http://localhost:8080
```

For client development with hot reload, run `npm run dev` (API on :8080) and `cd client && npm run dev`
(Vite on :5173, which proxies `/api` and `/ws`).

To enable the LLM, copy `.env.example` to your environment and set `LLM_PROVIDER` and `LLM_API_KEY`
(Groq, Gemini, OpenRouter or any OpenAI-compatible endpoint). The AI features (commentary, open-ended
Ask, moderation, the innings-summary narrative) need a key. Without one the app still runs on its
deterministic fallbacks: template commentary that contains only ball data, rule-based Ask with
refusals, and the word filter for chat.

**Local development only:** the default admin is `admin@krikbuzz.live` / `admin12345`. In production
(`NODE_ENV=production`, as in the Docker image) that password is never used: if `ADMIN_PASSWORD` is
unset or public, a random one is generated and printed in the log. A missing or public
`JWT_SECRET` stops the server from starting. Signing in as admin shows simulator controls in the UI.

### Running two instances (G1)

```bash
JWT_SECRET=$(openssl rand -hex 24) docker compose up --build   # nginx :8080 → api1 + api2, Postgres, Redis
```

## Tests

```bash
npm test                 # all 68 tests: unit + contract + scale-out (also runs in GitHub Actions)
npm run test:unit        # cricket rules, scoring, AI guardrails, moderation, rate limiter
npm run test:contract    # boots the real server and exercises the HTTP + WebSocket contract
npm run load -- http://localhost:8080 1000 5   # exits non-zero unless every client got every ball within 1 s
```

The contract tests cover health; signup and login (the role in the request body is ignored); 401
and 403 on `/simulate`; `balls?since` ordering; scoreboard arithmetic; reconnect replay with no
gaps or duplicates; 50 clients each receiving every ball within 1 s; prediction locking,
duplicates and 10/3 scoring; chat 201, 422 and 429; and Ask answers and refusals. They also cover
20 parallel duplicate predictions (exactly one accepted), predictions racing the first ball of an
over (none written after it), a stale `since` resyncing, pruned-history gap signals, and AI
commentary surviving a reload. The scale test runs two instances that share one database and Redis.

Measured on a laptop, single instance: 1000 concurrent sockets all received every ball, with
p95 latency of 51 ms and a worst case of 60 ms.

## API

All bodies are JSON. Auth is `Authorization: Bearer <token>`.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/health` | `{ "status": "ok" }`. `/api/health/details` (admin only) shows the instance, simulator and per-purpose LLM stats |
| POST | `/api/auth/signup` | `{email,password,name}` → 201 `{token,user}`. Always creates a `fan`. |
| POST | `/api/auth/login` | `{email,password}` → `{token,user}`. 10 failed attempts per account per 15 min → 429 |
| GET | `/api/auth/me` | current user |
| GET | `/api/matches` | `{ matches: [...] }` with live scoreboard per match |
| GET | `/api/matches/:id/balls?since=<seq>` | `{ balls: [...], latestSeq, oldestSeq }`: every stored ball with `seq > since`, ascending |
| GET | `/api/matches/:id/scoreboard` · `/scorecard` · `/live` | derived from stored balls |
| POST | `/api/matches/:id/predictions` | `{innings, over, bucket}`, bucket `0-5` / `6-10` / `11+`. 201, or 409 `already_predicted` / `over_locked` / `over_not_open`. Every error includes `open` |
| GET | `/api/matches/:id/predictions/open` | the over currently open for predictions, plus the share of fans per bucket |
| GET | `/api/matches/:id/predictions/me` | your predictions and points |
| GET | `/api/matches/:id/leaderboard` | `{ leaderboard: [{rank,name,points,exact,predictions}] }`. Fans with equal points and exact hits share a rank |
| POST | `/api/matches/:id/chat` | `{text}` → 201. Clear abuse is always 422; otherwise 429 over 5 messages per 10 s (with `Retry-After`), then AI moderation (422) |
| GET | `/api/matches/:id/chat` | last 50 messages |
| POST | `/api/matches/:id/ask` | `{question}` → `{ answer, source: data, ai or refusal }`. Only LLM-bound questions are rate limited |
| GET | `/api/matches/:id/summaries` | AI innings summaries (3 highlights each) |
| POST | `/api/matches/:id/simulate` | **admin**. `{action}`: `step` (optional `outcome: {runs:4}`, `{wicket:true}` or `{extra:"wide"}`), `pause`, `resume`, `speed` (`intervalMs`), `newgame`, `start`, `stop`. The looping demo can't be stopped, and a pause auto-resumes after 5 min |
| POST | `/api/matches` | **admin**. Create a match `{id,teamA,teamB,maxOvers}`, then `simulate {action:"start"}` |

**Predicting:** fans predict the **next** over only: the first over with no delivery yet. In
practice that's `{innings: ball.innings, over: ball.over + 1}` from the latest ball, or over 0 of
the next innings during an innings' last over. `GET /predictions/open` returns it, and every
prediction error includes it as `open`. `over` is 0-based, like `ball.over` (`ball.label` "3.2" is over 3,
ball 2). `innings` is the global `ball.innings` counter of the looping demo (game 1 is innings 1 and 2,
game 2 is 3 and 4, and so on). `1` or `2` is also accepted and means that innings of the current game.
Numeric strings are accepted.

### WebSocket

`/ws?matchId=<id>&since=<seq>`. The server sends every stored ball after `since` in order, then
`{type:"replay_done"}`, then live messages. Leave out `since` to receive live balls only.
**Only `ball` messages carry `seq`**; filter on `type === "ball"`.

| `type` | payload |
|---|---|
| `hello` | `{ latestSeq, oldestSeq, since, resync }`. `resync: true` means your `since` was ahead of the server (e.g. after a reset), so reload the snapshot |
| `gap` | `{ from, to }`: balls in this range were pruned from history (the demo keeps about 20 games) |
| `error` | e.g. `{ error: "invalid_since" }` |
| `ball` | the full ball: `seq`, `innings`, `over`, `label`, `batter`, `bowler`, `runsBat`, `extras`, `extraType`, `isLegal`, `isWicket`, `score{runs,wickets,overs,runRate,target,required}`, `commentary` |
| `commentary` | `{ ballSeq, text, source: "ai" }`: an AI line that replaces the template line for that ball |
| `over_complete` | `{ innings, over, runs, bucket }`: predictions for that over are scored |
| `leaderboard` | `{ leaderboard }` |
| `chat` | `{ message }` |
| `innings_summary` | `{ text, highlights[3], score }` |

## Deploying (stays up without you)

The app is a single Docker service: API, WebSocket hub, simulator, and the built client.

1. **Postgres that can run 24/7.** The simulator writes a ball every 2 s, so the database never
   idles. Neon's free tier caps compute hours, and at this load it is suspended after roughly
   400 hours, before 31 January. Render's free Postgres expires after 30 days. Use one of these:
   Supabase's free tier (it pauses only after a week with no activity), Railway Postgres, a paid
   Neon plan, or Postgres on the same VM.
2. On Render, create a **Web Service** from this repo (runtime Docker, or use `render.yaml`).
   Set `DATABASE_URL`, `JWT_SECRET` (the blueprint generates one), `ADMIN_PASSWORD`,
   `LLM_PROVIDER` and `LLM_API_KEY`.
3. Use a plan that doesn't sleep (Starter), because the demo simulator must keep running. The
   simulator resumes from the last stored ball after any restart.
4. **LLM quota.** Commentary makes one call per ball (up to 30 a minute), and only while at least
   one fan is connected. On a free tier, give it a separate key or provider
   (`LLM_COMMENTARY_PROVIDER`, `LLM_COMMENTARY_API_KEY`) or lower `LLM_COMMENTARY_RPM`. Moderation,
   Ask and summaries each have their own budget and circuit breaker, so a commentary 429 can't
   switch them off. Check `/api/health/details` as admin.
5. Check the live link: `npm run load -- https://<your-url> 50 10`, and add your URL at the top of
   this README.

Any Docker host works the same way (Railway, Fly.io, a VM). WebSockets need no extra setup.

## Project layout

```
server/            API, WebSocket hub, simulator, domain logic, AI
  cricket.js       pure scorecard reducer (also bundled into the client)
  simulator.js     ball generator + per-match timers
  hub.js           WebSocket fan-out and replay
  store.js         every SQL query
  ai/              llm client, grounding guard, commentary, ask, summary
client/            React + Vite PWA
test/unit          pure-logic tests
test/contract      end-to-end API, WebSocket and scale-out tests
scripts/           load test, icon generator
deploy/            nginx config for the two-instance setup
```

## What I'd do next

- Make the WebSocket hub a separate tier and fan out through Redis Streams or NATS, so a reconnect
  storm is served from an in-memory ring buffer instead of Postgres.
- Add per-match "hot" caches at the edge (CDN) for the scorecard and leaderboard.
- Replay real ball-by-ball data feeds, and add a richer player model to the simulator.
