# Architecture

## Components

```mermaid
flowchart LR
  subgraph Client["Web client (React PWA)"]
    UI[Scoreboard / Feed / Predict / Chat / Ask]
    WSC[useMatchSocket<br/>tracks lastSeq]
    SW[Service worker<br/>offline scorecard, push]
  end
  subgraph Instance["Node instance (x N)"]
    API[Express API]
    HUB[WebSocket hub]
    SIM[Simulator<br/>leader only]
    ENG[After-ball engine<br/>scoring, AI, push]
  end
  PG[(Postgres<br/>users, balls, predictions,<br/>chat, summaries)]
  R[(Redis<br/>pub/sub, leader lock,<br/>chat rate limit)]
  LLM[[LLM<br/>Groq / Gemini / OpenRouter]]

  UI -- REST --> API
  WSC -- /ws?matchId&since --> HUB
  SIM -- 1. INSERT ball --> PG
  SIM -- 2. PUBLISH ball --> R
  R -- every instance --> HUB
  HUB -- replay since seq --> PG
  ENG --> LLM
  ENG -- commentary / over_complete / summary --> R
  API --> PG
```

With one instance, Redis is replaced by an in-process EventEmitter, and Postgres can be the
embedded PGlite. The code path is identical, and only the adapters in `bus.js` and `db.js` change.

## Data model

| Table | Key | Notes |
|---|---|---|
| `users` | `id`, unique `email` | bcrypt hash, `role` in (`fan`,`admin`) |
| `matches` | `id` | teams, `max_overs`, `looping`, `status` |
| `balls` | **(`match_id`, `seq`)** | `seq` is a strictly increasing integer per match. `innings`, `over_no` are indexed. `data` JSONB holds the full ball including the post-ball score snapshot. `commentary` is updated asynchronously by the AI |
| `predictions` | unique (`match_id`,`user_id`,`innings`,`over_no`) | `points` is NULL until the over is scored |
| `chat_messages` | `id` | only messages that passed moderation are stored |
| `innings_summaries` | (`match_id`,`innings`) | text plus exactly 3 highlights |
| `push_subscriptions`, `kv` | | Web Push endpoints, VAPID keys |

The scoreboard is never stored. It is **derived** from the balls by one pure reducer
(`server/cricket.js`), and the client bundles that same file. So the API, the Ask feature, the
summaries and the browser all agree on the score by construction. Overs count legal deliveries only:
wides and no-balls add runs and stay in the same over. Run rate is `runs × 6 / legalBalls`.

The demo match loops forever: after a result, the next ball starts game N+1 and `seq` keeps
increasing. Old games are pruned (`KEEP_GAMES`, default 20), so `balls?since=0` stays bounded.

## How a reconnecting fan gets missed balls

The rule: **a ball is written to Postgres before it is published.**

When a socket connects with `since=S`, the hub does three things in order:

1. **Subscribe first.** The socket joins the match room in `replaying` mode. Live balls arriving
   now are **buffered**, not sent.
2. **Replay from the database.** It reads `seq > S` in pages of 500 and sends each ball in order,
   tracking `lastSeq`.
3. **Flush and go live.** It sends the buffered balls, skipping any with `seq <= lastSeq` (those
   were already in the replay), then sends `replay_done` and switches to live sending.

Every ball is therefore either in the database read or in the buffer, and the dedupe on `seq`
removes the overlap. That gives no gaps, no duplicates, and strict order. The contract test
disconnects a client, lets about 6 balls pass, reconnects with the last seen seq, and asserts
that the seqs are exactly `S+1, S+2, …` with no gaps.

The client always reconnects with the last seq it actually applied (`stateRef.lastSeq`). It
uses exponential backoff with jitter (0.5 s doubling to 10 s, randomised by ±50%), so a cell-tower
blip doesn't make 100k phones reconnect in the same millisecond. It also reconnects immediately
on the browser's `online` event and when the tab becomes visible.

## Realtime fan-out

- Each event is `JSON.stringify`'d **once** and the same string is sent to every socket in the room.
- Slow consumers are dropped: if a socket's `bufferedAmount` exceeds 1 MB, it is terminated, and
  it reconnects and replays. One stuck phone can't grow server memory or slow the room.
- A ping/pong heartbeat every 30 s reaps dead connections.
- Measured on a laptop with one instance and 1000 sockets: p95 51 ms, worst case 60 ms.

## Predictions: locking, duplicates, scoring

- **Open over** = the last delivery's over + 1, or over 0 of the next innings (`openOverFor`).
- **Lock is atomic in SQL.** The insert is
  `INSERT … SELECT … WHERE NOT EXISTS (a ball in this over or any later over/innings)`.
  Once the first delivery of an over is committed, no prediction for it can be written. This holds
  even if the request raced the ball and even across instances. The API also pre-checks so it can
  return a clear 409 `over_locked`.
- **One per fan per over** is a UNIQUE constraint with `ON CONFLICT DO NOTHING` → 409 `already_predicted`.
  It doesn't depend on application locks.
- **Scoring** runs when an over completes (6th legal ball, or the innings ends early). One `UPDATE`
  computes the over's runs from the stored balls and sets 10 points for the exact bucket and 3 for
  an adjacent bucket (`0-5` and `11+` are not adjacent). `WHERE points IS NULL` makes it idempotent.
  The new leaderboard is then pushed to every fan over the socket.

## Chat

1. Validation: 1–280 characters, signed in.
2. **Rate limit:** a sliding window of 5 per 10 s per user, in memory or in a Redis sorted set
   when scaled out, so the limit holds across instances. Over the limit → 429 with `Retry-After`.
   Blocked attempts count too, so abusers can't probe the filter for free.
3. **Moderation, two stages.** First a fast deterministic filter: English and Hindi/Hinglish abuse,
   leetspeak, stretched letters, `f u c k` spacing, threats and links. It matches inside a word,
   never across words, so "who reads" and "plunder" pass. Then an LLM classifier with a 2.5 s
   timeout. Blocked → **422**, and the message is not stored. If the LLM is down, chat stays up
   (fail open) and the deterministic filter still applies.

## AI, and how it is stopped from inventing stats

The LLM never sees the database and is never trusted with a number. Three layers enforce that:

1. **Facts in, facts only.** Commentary gets one ball's JSON. Ask gets a facts object built by the
   same scorecard reducer: batting and bowling cards, totals, target, fall of wickets, and
   per-over runs for the current game. Summaries get the computed highlights.
2. **Deterministic first.** "Top scorer", "score", "best bowler", "run rate", "required",
   "most sixes", a named player's figures, and so on are answered by rules over the scorecard,
   with no LLM involved. Questions about the future ("who will win") or about things outside the
   data (weather, venue, career stats, other matches) are refused before any model call.
3. **Grounding guard on every AI output** (`server/ai/guard.js`). Every number in the text,
   including number words like "fifty" or "six", must appear in the facts given to the model, and
   every player named must be in those facts. If either check fails, the output is discarded:
   - commentary keeps the deterministic template line,
   - Ask returns an explicit refusal ("that isn't in the data"),
   - the summary keeps the template text, and its highlights are always computed, never generated.

Unit tests feed a fake LLM answers that invent numbers ("98 metres", "73-run partnership") and
assert that those answers are rejected.

**Commentary never blocks the feed.** The ball is stored and broadcast immediately with a
template line. The AI line is generated afterwards, saved, and sent as a `commentary` event that
replaces the line in place. Calls have a 3.5 s timeout, a circuit breaker (3 failures → 30 s off),
and a token bucket (25 calls per minute by default, with wickets and boundaries prioritised), so
a free-tier provider limit only means more template lines.

## Scaling out (G1)

- Any number of identical instances run behind a plain round-robin load balancer. Sticky
  sessions are not needed, because every instance receives every event via Redis pub/sub and
  replays from the shared Postgres.
- **One simulator.** Instances compete for a Redis lock (`SET NX PX 10000`, renewed every 3 s
  with a Lua compare-and-extend). If the leader dies, another takes over within 10 s and resumes
  from the last stored ball, because the generator state is rebuilt from it. The
  `(match_id, seq)` primary key makes a duplicate ball impossible even during a split brain.
- Admin `/simulate` calls that land on a follower are forwarded to the leader over a Redis control
  channel (202).
- `test/contract/scale.test.js` runs two real instances that share one database and Redis, and
  checks that exactly one is leader, that fans on both get the same gap-free stream, that chat
  crosses instances, and that admin commands are forwarded.

## What breaks first at 100,000 fans

Rough order, with the fix for each:

1. **Reconnect storms hitting Postgres.** A mobile network drop reconnects tens of thousands of
   sockets at once, and each runs `SELECT … WHERE seq > S`. Jittered client backoff spreads this
   out, but the real fix is to serve replay from an in-memory **ring buffer of the last few
   hundred balls per match** in each hub (or Redis Streams `XRANGE`), and fall back to Postgres
   only for long gaps.
2. **Per-instance socket and CPU limits.** One Node process handles tens of thousands of idle
   sockets, but the send loop and TLS cost grow with fans × messages. At 100k you'd run about
   5–10 hub instances (or a dedicated hub tier separate from the API) and terminate TLS at the
   load balancer. Chat is the noisiest stream: batch it (for example, flush every 250 ms) and
   sample it for very large rooms.
3. **Redis pub/sub as a single channel.** Every instance receives every match's events. Shard the
   channels per match, and move to Redis Cluster sharded pub/sub or NATS.
4. **Chat write and moderation load.** LLM moderation for thousands of messages per second is
   slow and expensive. Keep the deterministic filter inline and moderate the rest asynchronously
   (publish, then retract), or use a small local classifier.
5. **Leaderboard query.** It's an aggregate over all predictions per over. Maintain a Redis sorted
   set incremented on scoring instead.
6. **REST hot paths** (`/live`, `/scoreboard`) are already cached per seq in memory. Put them
   behind a CDN with a 1 s TTL.

## Failure modes

| Failure | Behaviour |
|---|---|
| LLM slow or down | Template commentary, rule-based Ask, local-filter-only moderation. Circuit breaker stops hammering it. |
| Instance restart | Simulator resumes from the last stored ball (`restoreState`). Clients reconnect with `since` and replay. |
| DB insert fails | The ball is not published. The simulator resyncs its seq from the database. |
| Client offline | Service worker serves the last scorecard snapshot with an "offline" banner. On `online` the socket replays what was missed. |
| Slow client | Dropped at 1 MB buffered, then reconnects and replays. |
