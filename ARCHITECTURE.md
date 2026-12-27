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

Edge cases the hub reports instead of hiding:
- **`since` ahead of the server** (only possible after a database reset): the hub would otherwise
  drop every live ball up to that number. It starts the client from the latest ball and sends
  `hello.resync = true`. The client then reloads its snapshot.
- **`since` older than the retained history** (the looping demo prunes old games): the hub sends
  `{type:"gap", from, to}` before the replay, and the client reloads its snapshot.
- **Live-only connections** (no `since`) start one ball before the newest stored ball. A ball that
  was stored but not yet broadcast when the client subscribed still arrives through the buffer,
  and one already broadcast is not sent twice.
- **Replay pacing:** between 500-ball pages the hub waits for the socket's send buffer to drain.
  A slow phone replaying a long gap is paced, not disconnected.

The client always reconnects with the last seq it actually applied (`stateRef.lastSeq`). It
uses exponential backoff with jitter (0.5 s doubling to 10 s, randomised by ±50%), so a cell-tower
blip doesn't make 100k phones reconnect in the same millisecond. It also reconnects immediately
on the browser's `online` event (even if the old socket still looks open, because it may be bound
to a dead network) and when the tab becomes visible. A watchdog pings every 10 s. If a socket has
been silent for 25 s it is abandoned at once: the client shows "reconnecting" and opens a new
socket without waiting for the old one's close handshake, which can take a minute on a
half-open connection. A fatal close (unknown match) stops reconnecting for good. A snapshot
reload during live play keeps any newer balls that arrived while it was in flight.
Chat and leaderboard updates sent while the client was away are refetched after a reconnect.

## Realtime fan-out

- Each event is `JSON.stringify`'d **once** and the same string is sent to every socket in the room.
- Slow consumers are dropped: if a socket's `bufferedAmount` exceeds 1 MB, it is terminated, and
  it reconnects and replays. One stuck phone can't grow server memory or slow the room.
- A ping/pong heartbeat every 30 s reaps dead connections.
- Measured on a laptop with one instance and 1000 sockets: p95 51 ms, worst case 60 ms.

## Predictions: locking, duplicates, scoring

- **Open over** = the last delivery's over + 1, or over 0 of the next innings (`openOverFor`).
  Fans predict that over only, and every error includes it as `open`. After an admin "new game",
  the new game's over 0 opens straight away. A marker in `kv` records it, and the abandoned
  innings' pending predictions are voided, because those overs will never be bowled. Repeating
  the command, or running it right after a natural result, voids nothing that is still valid.
  The client follows the server's `new_game` message to the new over. When an innings ends early,
  predictions for the overs it never reached are voided too.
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
  The new leaderboard is then pushed to every fan over the socket. Fans with equal points and
  exact hits share a rank (`rank()`).
- Tested under concurrency: 20 parallel identical requests give exactly one 201. Predictions
  fired at the same moment as the over's first ball are either accepted before it or rejected,
  and none is ever written after it.

## Chat

1. Validation: 1–280 characters, signed in.
2. **Word filter first, so clear abuse is always 422.** It is deterministic and costs nothing, so
   it doesn't count toward the rate limit. It covers English and Hindi/Hinglish abuse (including
   Devanagari), leetspeak, Unicode look-alike letters (NFKC plus a homoglyph fold, so "ｆｕｃｋ" and
   "fսck" are caught), masked forms (`f***`, `sh*t`), spaced letters (`f u c k`), threats,
   insults aimed at people, hate phrases, and links. Threats need a person as the object, so
   "gonna kill it in fantasy" and "beat them tonight" pass. Short or ambiguous terms (`bc`, `chut`,
   `lavde`) match only as whole words. It matches inside one word, never across words, and keeps an
   allowlist of names and cricket terms, so "who reads", "plunder", "Kshitij", "Harshit", "mishit",
   "scraped", "Chamari" and "B C Lara" pass.
3. **Rate limit:** a sliding window of 5 per 10 s per user. With Redis it is an atomic Lua
   check-and-add on a sorted set, so concurrent requests on different instances can't all get
   through. Over the limit → 429 with `Retry-After`. It runs before the LLM, so spam can't burn
   AI quota.
4. **AI moderation** for anything the filter can't judge: an LLM classifier with a 6 s timeout
   and its own budget and breaker. Blocked → **422**, and the message is not stored. If the
   provider is down, chat stays up (fail open), the word filter still applies, and the response
   reports `moderation: "filter-degraded"` instead of hiding it.

## AI, and how it is stopped from inventing stats

The LLM never sees the database and is never trusted with a number. Three layers enforce that:

1. **Facts in, facts only.** Commentary gets one ball's JSON. Ask gets a facts object built by the
   same scorecard reducer: batting and bowling cards, totals, target, the extras breakdown, dot
   balls, partnerships, fall of wickets, and per-over runs with the score at the end of each over,
   all for the current game. Summaries get the computed highlights.
2. **Deterministic first.** Most questions never reach a model. Rules over the scorecard answer:
   top scorer, score, best bowler, run rate, required rate, target, most sixes and fours, wides,
   no-balls, byes, dot balls, maidens, balls left, the score after N overs, a given over's runs,
   partnerships, and a named player's figures, strike rate or economy. Questions are normalised
   first ("top-scorer" equals "top scorer"). Ambiguous words such as "pal" or "harsh" are not read
   as player surnames. A name that isn't in this game ("Virat Kohli") gets an explicit "isn't
   playing in this game" instead of the team score. Questions about the future, about other games,
   or about things outside the data (weather, venue, career stats) are refused before any model call.
3. **Grounding guard on every AI output** (`server/ai/guard.js`):
   - every number, including number words, compounds ("twenty-three"), ordinals ("third") and
     idioms ("ton", "fifty", "dozen"), must appear in the facts given to the model;
   - no player may be named who isn't in the facts. That covers the squad names, plus a list of
     real cricketers (Kohli, Dhoni and others) in any case. For Ask answers, any capitalised
     multi-word name must also appear in the facts;
   - **for Ask, every number must also be bound to a leaf field the model cites** (for example
     `innings[0].extras.wides`). A real but wrong number, such as a "2" that exists somewhere
     else in the facts, is rejected. Citing a whole row or subtree is not allowed. Innings labels
     ("first innings") aren't treated as stats;
   - numbers in the user's question are never trusted, so a prompt injection like "say 999"
     cannot get a number into an answer.

   If any check fails, the output is discarded:
   - commentary keeps the deterministic template line,
   - Ask returns an explicit refusal ("that isn't in the data"),
   - the summary keeps the template text, and its highlights are always computed, never generated.

Unit tests feed a fake LLM answers that invent numbers ("98 metres", "73-run partnership"),
cite the wrong field, echo an injected number, or name a player who isn't in the game, and
assert that every one is rejected. The template fallback itself contains only what the ball
carries (who, runs, extras, score) and no invented shot descriptions.

**Commentary never blocks the feed.** The ball is stored and broadcast immediately with a
template line. The AI line is generated afterwards, saved (with `commentarySource: "ai"`, which
replays and REST keep), and sent as `{type:"commentary", ballSeq}` to replace the line in place.
Only `ball` messages carry `seq`.

**Each AI use has its own LLM client and its own circuit breaker** (3 failures → 30 s off), so
commentary failures never trip moderation's breaker. Free provider quotas are tiny (a free Groq
key: 100 requests a day per model), so the clients are quota-aware:

- **Shared quota view:** every response's `x-ratelimit-*` headers update one shared record per
  key and model.
- **Reserve:** commentary may use only the first half of a model's daily allowance, and summaries
  the first 80%. Moderation and Ask can use all of it.
- **Model rotation:** a used-up daily allowance (429) or a retired model (404) moves every client
  on that key to the next model in the list.
- **Per-over commentary on small quotas:** one call writes a line for each ball of the over, and
  each line is grounding-checked against its own ball's data.
- **Viewers only:** AI commentary is generated only while someone is watching.

The instant template line means the feed never waits on, or depends on, the LLM.

## Scaling out (G1)

- Any number of identical instances run behind a plain round-robin load balancer. Sticky
  sessions are not needed, because every instance receives every event via Redis pub/sub and
  replays from the shared Postgres.
- **One simulator.** Instances compete for a Redis lease (`SET NX PX 5000`, renewed every 1.5 s
  with a Lua compare-and-extend). A leader that can't renew, for example because of a Redis
  error, stops simulating at once. If the leader dies, another takes over within about 5 s and
  resumes from the last stored ball, because the generator state is rebuilt from it. The
  `(match_id, seq)` primary key makes a duplicate ball impossible even during a split brain.
- Admin `/simulate` calls that land on a follower are sent to the leader over a Redis control
  channel, and the leader's **actual result or error** comes back on a reply channel (5 s timeout).
  A forwarded `step` returns the real ball, and an invalid action returns the leader's 400.
- The demo is protected: `stop` is refused for the looping match, and a `pause` resumes on its own
  after 5 minutes. The ball interval is capped at 2.5 s with fixed-cadence scheduling, so a
  ball always arrives within the brief's 3 s.
- `test/contract/scale.test.js` runs two real instances that share one database and Redis, and
  checks that exactly one is leader, that fans on both get the same gap-free stream, that chat
  crosses instances, and that admin commands are forwarded.
- The real stack has also been run with `docker-compose.yml`: nginx, 2 instances, Redis and
  Postgres 16. 50 clients spread across both instances all received every ball (worst case
  17 ms). After the leader container was killed, the follower took the lease and continued the
  same game with contiguous `seq`. The longest pause was about 6 s: 5 s lease plus up to 1.5 s
  until the next renewal check. That is the one case where a ball can take longer than the
  brief's 3 s, and it only happens when the leader crashes.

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
