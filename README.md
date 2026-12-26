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
(Groq, Gemini, OpenRouter or any OpenAI-compatible endpoint). Without a key every feature still works:
commentary uses a data-only template, and Ask answers rule-matched questions and refuses the rest.

The default admin is `admin@krikbuzz.live` / `admin12345`. Override it with `ADMIN_EMAIL` and
`ADMIN_PASSWORD`. Signing in as admin shows simulator controls in the UI.

### Running two instances (G1)

```bash
docker compose up --build   # nginx :8080 → api1 + api2, Postgres, Redis
```

## Tests

```bash
npm test                 # all 41 tests: unit + contract + scale-out
npm run test:unit        # cricket rules, scoring, AI guardrails, moderation, rate limiter
npm run test:contract    # boots the real server and exercises the HTTP + WebSocket contract
npm run load -- http://localhost:8080 1000 5   # N WebSocket clients, reports delivery and latency
```

The contract tests cover health; signup and login (the role in the request body is ignored); 401
and 403 on `/simulate`; `balls?since` ordering; scoreboard arithmetic; reconnect replay with no
gaps or duplicates; 50 clients each receiving every ball within 1 s; prediction locking,
duplicates and 10/3 scoring; chat 201, 422 and 429; and Ask answers and refusals. The scale test
runs two instances that share one database and Redis.

Measured on a laptop, single instance: 1000 concurrent sockets all received every ball, with
p95 latency of 51 ms and a worst case of 60 ms.

## API

All bodies are JSON. Auth is `Authorization: Bearer <token>`.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/health` | `{ "status": "ok" }` |
| POST | `/api/auth/signup` | `{email,password,name}` → 201 `{token,user}`. Always creates a `fan`. |
| POST | `/api/auth/login` | `{email,password}` → `{token,user}` |
| GET | `/api/auth/me` | current user |
| GET | `/api/matches` | `{ matches: [...] }` with live scoreboard per match |
| GET | `/api/matches/:id/balls?since=<seq>` | `{ balls: [...] }`: every ball with `seq > since`, ascending |
| GET | `/api/matches/:id/scoreboard` · `/scorecard` · `/live` | derived from stored balls |
| POST | `/api/matches/:id/predictions` | `{innings, over, bucket}`, bucket `0-5` / `6-10` / `11+`. 201, or 409 `already_predicted` / `over_locked` |
| GET | `/api/matches/:id/predictions/open` | the over currently open for predictions, plus the share of fans per bucket |
| GET | `/api/matches/:id/predictions/me` | your predictions and points |
| GET | `/api/matches/:id/leaderboard` | `{ leaderboard: [{rank,name,points,exact}] }` |
| POST | `/api/matches/:id/chat` | `{text}` → 201. 429 if rate limited (with `Retry-After`), 422 if blocked by moderation |
| GET | `/api/matches/:id/chat` | last 50 messages |
| POST | `/api/matches/:id/ask` | `{question}` → `{ answer, source: data, ai or refusal }` |
| GET | `/api/matches/:id/summaries` | AI innings summaries (3 highlights each) |
| POST | `/api/matches/:id/simulate` | **admin**. `{action}`: `step` (optional `outcome: {runs:4}`, `{wicket:true}` or `{extra:"wide"}`), `pause`, `resume`, `speed` (`intervalMs`), `newgame`, `start`, `stop` |
| POST | `/api/matches` | **admin**. Create a match `{id,teamA,teamB,maxOvers}`, then `simulate {action:"start"}` |

**Over numbering:** `over` is 0-based, the same as `ball.over` (`ball.label` "3.2" means over 3, ball 2).
`innings` is a global counter on the looping demo match (game 1 is innings 1 and 2, game 2 is
innings 3 and 4, and so on), so every over that is ever predicted is unique.
`GET /predictions/open` returns the `{innings, over}` that is currently open.

### WebSocket

`/ws?matchId=<id>&since=<seq>`. The server sends every stored ball after `since` in order, then
`{type:"replay_done"}`, then live messages. Leave out `since` to receive live balls only.

| `type` | payload |
|---|---|
| `hello` | `{ latestSeq, since }` |
| `ball` | the full ball: `seq`, `innings`, `over`, `label`, `batter`, `bowler`, `runsBat`, `extras`, `extraType`, `isLegal`, `isWicket`, `score{runs,wickets,overs,runRate,target,required}`, `commentary` |
| `commentary` | `{ seq, text, source: "ai" }`: an AI line that replaces the template line for that ball |
| `over_complete` | `{ innings, over, runs, bucket }`: predictions for that over are scored |
| `leaderboard` | `{ leaderboard }` |
| `chat` | `{ message }` |
| `innings_summary` | `{ text, highlights[3], score }` |

## Deploying (stays up without you)

The app is a single Docker service: API, WebSocket hub, simulator, and the built client.

1. Create a free Postgres on [Neon](https://neon.tech) and copy its connection string.
   Render's free Postgres expires after 30 days, so don't use it for a deadline in late January.
2. On Render, create a **Web Service** from this repo (runtime Docker, or use `render.yaml`).
   Set `DATABASE_URL`, `JWT_SECRET`, `ADMIN_PASSWORD`, `LLM_PROVIDER=groq` and `LLM_API_KEY`.
3. Use a plan that doesn't sleep (Starter), because the demo simulator must keep running. On the
   free plan, add an external uptime check against `/api/health` every 5 minutes to stop it
   sleeping. The simulator resumes from the last stored ball after any restart.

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
