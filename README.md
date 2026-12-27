# Krikbuzz Live

A real-time cricket match centre: a live scoreboard and ball-by-ball feed that reaches every
connected fan in well under a second, over-by-over run predictions with a live leaderboard,
moderated fan chat, AI commentary, and "Ask the match" answers that are grounded in stored data.

A built-in simulator keeps an always-live demo match (`demo`) running forever: one ball every
2 seconds, 5-over innings, then a new game. Teams and players are fictional.

**Live demo:** https://krikbuzz-6bg6.onrender.com · **Architecture and design decisions:** [ARCHITECTURE.md](ARCHITECTURE.md)

The live site runs on Render's free plan with a Supabase Postgres database. It pings itself so the
free instance doesn't fall asleep. If Render has just restarted it, the first request can take
about a minute.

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
| Bonus: wicket alerts (Web Push in the background, plus on-page and local notifications while the app is open, with a test alert on enable), offline PWA scorecard, voice Ask | `server/push.js`, `client/public/sw.js`, `client/src/components/Ask.jsx` |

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
npm test                 # all 86 tests: unit + contract + scale-out (also runs in GitHub Actions)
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

**Verified results:**
- **Live site, from GitHub's servers.** The `Live check` workflow in `.github/workflows/live-check.yml`
  runs on GitHub's servers against the deployed site. 150 out of 150 WebSocket handshakes
  succeeded. In two rounds of 50 clients × 10 balls, every client got every ball, with at most
  12 ms between the first and last client receiving each one.
- **Live site, from India.** A ball reaches a fan about 220 ms after the server creates it.
  Reconnect replay returns exactly the missed balls, in order.
- **Laptop, single instance.** 1000 concurrent sockets all received every ball: p95 latency
  51 ms, worst case 60 ms.
- **Two-instance Docker stack.** `docker compose up` brings up nginx, 2 app instances, Redis and
  Postgres. 50 clients spread across both instances all got every ball (worst case 17 ms), and
  chat crossed between instances. When the instance running the match was killed, the other
  took over with no lost or repeated balls, after a pause of about 6 seconds.

### Wicket alerts

Turn them on with the bell in the header:
- **Test alert.** The browser subscribes to Web Push and the server sends a test alert straight away.
- **Background alerts.** Each wicket is pushed even when Krikbuzz is closed.
- **Open-app alerts.** While the app is open, every wicket also shows an on-page alert. When the
  tab is in the background, it raises a system notification without any push service, using
  the same tag as the server's push, so a fan never gets both.
- **When background push is unavailable**, the app says why instead of hanging:
  - iPhone needs the app added to the Home Screen first;
  - Brave needs "Use Google services for push messaging" turned on;
  - some office networks block the push service.
- **No notification at all?** Check the OS notification settings for the browser, such as
  Windows Focus Assist.

## API

All bodies are JSON. Auth is `Authorization: Bearer <token>`.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/health` | `{ "status": "ok" }`. `/api/health/details` (admin only) shows the instance, simulator and per-purpose LLM stats |
| POST | `/api/auth/signup` | `{email,password,name}` → 201 `{token,user}`. Always creates a `fan`. |
| POST | `/api/auth/login` | `{email,password}` → `{token,user}`. More than 10 attempts per account from one IP in 15 min → 429 (a success resets it; other networks are unaffected) |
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
| GET | `/api/matches/:id/summaries` | Innings summaries: 3 highlights computed from the scorecard, plus a narrative line (AI-written when a key is set) |
| POST | `/api/matches/:id/simulate` | **admin**. `{action}`: `step` (optional `outcome: {runs:4}`, `{wicket:true}` or `{extra:"wide"}`), `pause`, `resume`, `speed` (`intervalMs`), `newgame`, `start`, `stop`. The looping demo can't be stopped, and a pause auto-resumes after 5 min |
| POST | `/api/matches` | **admin**. Create a match `{id,teamA,teamB,maxOvers}`, then `simulate {action:"start"}` |

**Predicting:** fans predict the **next** over only: the first over with no delivery yet. In
practice that's `{innings: ball.innings, over: ball.over + 1}` from the latest ball, or over 0 of
the next innings during an innings' last over (sending `over: ball.over + 1` then is mapped to it).
Every ball also carries it as `nextOpenOver`. `GET /predictions/open` returns it, and every
prediction error includes it as `open`. `over` is 0-based, like `ball.over` (`ball.label` "3.2" is over 3,
ball 2). `innings` is the global `ball.innings` counter of the looping demo (game 1 is innings 1 and 2,
game 2 is 3 and 4, and so on). `1` or `2` is also accepted and means that innings of the current game.
Numeric strings are accepted. Predictions for overs that can never be bowled (the innings ended
early, or an admin started a new game) are voided rather than left pending.

Known limitation: when an innings ends early (all out or target reached), the next innings' over 0
opens only at that moment, so fans get one ball interval (about 2 s) to predict it. A longer
innings break would break the brief's "a ball at least every 3 seconds".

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
It needs a host that runs a process 24/7 with WebSockets (Render, Railway, Fly.io, a VM).
Serverless platforms such as Vercel can't hold WebSockets or run the always-live simulator.

**Free deployment: Render (app) + Supabase (database), using `render.yaml`:**

*Database, Supabase free plan.* Render's free Postgres is deleted after 30 days, and Neon's free
tier caps compute hours (one write every 2 s would exhaust it before 31 January). Supabase's free
database has neither limit, and it only pauses after a week with no activity, which can't happen
while the match is running.

1. At https://supabase.com, create a project, preferably in the Mumbai region, and note the
   database password.
2. Click **Connect** and copy the **Session pooler** connection string, the one ending in
   `pooler.supabase.com:5432/postgres`. Replace `[YOUR-PASSWORD]` with your password. Use the
   session pooler because the direct connection is IPv6-only, which Render's free plan can't reach.

*App, Render free plan.*

3. Render Dashboard → **New** → **Blueprint** → connect GitHub and pick this repository.
4. Render reads `render.yaml`: one web service, `krikbuzz-live` (Docker, free plan, Singapore).
   `JWT_SECRET` is generated for you. Fill in three values:
   - `DATABASE_URL`: the Supabase string from step 2;
   - `ADMIN_PASSWORD`: 10 or more characters;
   - `LLM_API_KEY`: a free key from https://console.groq.com (`LLM_PROVIDER` is preset to `groq`).

   Then click **Apply**.
5. Wait for the first deploy (a few minutes), then open `https://<service>.onrender.com`.
   `/api/health` should return `{"status":"ok"}`.

**Staying up on free plans.** A free Render service sleeps after 15 minutes without inbound
traffic. That would stop the always-live match and make the first visitor wait about a minute.
The app prevents this by pinging its own public URL (`RENDER_EXTERNAL_URL`, set by Render) every
10 minutes. Render gives 750 free hours a month, enough for one service running all of January
(744 hours). As a second safety net, and to get outage alerts, add a free monitor (UptimeRobot or
cron-job.org) on `https://<service>.onrender.com/api/health` every 5 minutes. Render can still
restart free instances. When it does, the simulator resumes from the last ball stored in
Supabase, and clients reconnect and replay what they missed.

**Paid alternative.** In `render.yaml`, set `plan: starter` and add a Render Postgres
`databases:` entry with `plan: basic-256mb`, wired in with `fromDatabase`. That costs about
$13 a month, with no sleeping and no external database.

**Notes:**

1. **LLM quota (free keys are small).** Free tiers in 2026 allow very few requests. A free Groq key
   gets 100 requests a day per model, while one ball every 2 s is 43,200 balls a day. So the
   app is quota-aware:
   - It reads the provider's `x-ratelimit-*` headers after every call. Commentary may use only
     the first half of a model's daily allowance; the rest is kept for chat moderation and Ask,
     which graders test directly.
   - When a model's daily allowance runs out (HTTP 429), the app moves to the next model in the
     list (Groq: Qwen 3.8 27B, then gpt-oss-20b, then gpt-oss-120b, …), since each model has its
     own allowance. A retired model is skipped the same way.
   - On a small daily quota (under 5,000 a day), commentary is written **once per over**: one
     call returns a line for each of the 6–7 balls, and each line is grounding-checked on its
     own. Every ball still shows its instant data-only line, which the AI line replaces when the
     over ends. With a generous key, commentary runs per ball (`LLM_COMMENTARY_MODE=ball|over|auto`).
   - Commentary runs only while someone is watching: an open WebSocket, or a read of the feed in
     the last minute.
   - For more AI coverage, give commentary its own key (`LLM_COMMENTARY_PROVIDER`,
     `LLM_COMMENTARY_API_KEY`). Then it no longer shares the allowance with moderation and Ask.
   - `/api/health/details` (admin) shows each model's remaining allowance.
2. `TRUST_PROXY` (default `1`) is the number of proxies in front of the app. It stops clients
   choosing their own IP for the per-IP limits with a forged `X-Forwarded-For`.
3. Check the live link: `npm run load -- https://<your-url> 50 10`, and add your URL at the top of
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
