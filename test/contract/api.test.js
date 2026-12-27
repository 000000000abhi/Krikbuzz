// Contract tests: boot the real server (embedded Postgres, fast simulator) and exercise the
// required API + WebSocket contract end to end.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { startServer } from '../../server/server.js';
import { pointsFor } from '../../server/cricket.js';

const quiet = { info() {}, warn() {}, error: console.error };
let app;
let base;
let wsBase;
let adminToken;

async function api(method, path, body, token) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

let userCounter = 0;
async function newFan(name = 'Fan') {
  userCounter += 1;
  const r = await api('POST', '/api/auth/signup', { email: `fan${userCounter}-${Date.now()}@test.dev`, password: 'secret123', name: `${name} ${userCounter}` });
  assert.equal(r.status, 201);
  return r.body;
}

function connect(query) {
  const ws = new WebSocket(`${wsBase}/ws?${query}`);
  const messages = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    msg._recvAt = Date.now();
    messages.push(msg);
    for (const w of [...waiters]) if (w.pred(messages)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(messages); }
  });
  const opened = new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const waitFor = (pred, ms = 8000) => new Promise((resolve, reject) => {
    if (pred(messages)) return resolve(messages);
    const w = { pred, resolve };
    waiters.push(w);
    setTimeout(() => reject(new Error(`timeout waiting on ws (${messages.length} msgs)`)), ms).unref();
    return null;
  });
  const balls = () => messages.filter((m) => m.type === 'ball');
  return { ws, messages, balls, opened, waitFor, close: () => ws.close() };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  app = await startServer({ port: 0, pgliteDir: 'memory', ballIntervalMs: 250, demoOvers: 5, adminEmail: 'admin@test.dev', adminPassword: 'adminpass1' }, { log: quiet });
  base = app.url;
  wsBase = base.replace('http', 'ws');
  const login = await api('POST', '/api/auth/login', { email: 'admin@test.dev', password: 'adminpass1' });
  adminToken = login.body.token;
  await sleep(1200); // let a few balls exist
});

after(async () => {
  await app.close();
});

describe('health and auth (M1)', () => {
  test('GET /api/health → { status: "ok" }', async () => {
    const r = await api('GET', '/api/health');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { status: 'ok' });
  });

  test('signup and login return a bearer token and user', async () => {
    const email = `alice-${Date.now()}@test.dev`;
    const s = await api('POST', '/api/auth/signup', { email, password: 'pa55word', name: 'Alice', role: 'admin' });
    assert.equal(s.status, 201);
    assert.ok(s.body.token);
    assert.equal(s.body.user.email, email);
    assert.equal(s.body.user.role, 'fan', 'role in the body is ignored');
    const l = await api('POST', '/api/auth/login', { email, password: 'pa55word' });
    assert.equal(l.status, 200);
    assert.ok(l.body.token);
    const me = await api('GET', '/api/auth/me', undefined, l.body.token);
    assert.equal(me.body.user.name, 'Alice');
  });

  test('bad credentials, duplicate email and bad input are rejected', async () => {
    const fan = await newFan();
    assert.equal((await api('POST', '/api/auth/login', { email: fan.user.email, password: 'wrong-pass' })).status, 401);
    assert.equal((await api('POST', '/api/auth/signup', { email: fan.user.email, password: 'secret123', name: 'Dup' })).status, 409);
    assert.equal((await api('POST', '/api/auth/signup', { email: 'not-an-email', password: 'secret123', name: 'X' })).status, 400);
    assert.equal((await api('GET', '/api/auth/me', undefined, 'garbage.token.here')).status, 401);
  });

  test('simulate is admin only (401 without token, 403 for a fan, 200 for admin)', async () => {
    const fan = await newFan();
    assert.equal((await api('POST', '/api/matches/demo/simulate', {})).status, 401);
    assert.equal((await api('POST', '/api/matches/demo/simulate', {}, fan.token)).status, 403);
    const ok = await api('POST', '/api/matches/demo/simulate', { action: 'speed', intervalMs: 250 }, adminToken);
    assert.equal(ok.status, 200);
  });
});

describe('matches and sequenced balls (M2)', () => {
  test('GET /api/matches lists the live demo match', async () => {
    const r = await api('GET', '/api/matches');
    assert.equal(r.status, 200);
    const demo = r.body.matches.find((m) => m.id === 'demo');
    assert.ok(demo);
    assert.equal(demo.status, 'live');
  });

  test('balls?since returns every ball after seq, in order, with gap-free seq', async () => {
    const all = await api('GET', '/api/matches/demo/balls?since=0');
    assert.equal(all.status, 200);
    const seqs = all.body.balls.map((b) => b.seq);
    assert.ok(seqs.length >= 3);
    seqs.forEach((s, i) => assert.equal(s, i + 1));
    for (const b of all.body.balls) assert.equal(b.type, 'ball');
    const mid = seqs[Math.floor(seqs.length / 2)];
    const after = await api('GET', `/api/matches/demo/balls?since=${mid}`);
    assert.ok(after.body.balls.every((b) => b.seq > mid));
    assert.equal(after.body.balls[0].seq, mid + 1);
  });

  test('scoreboard: overs from legal balls only, run rate correct', async () => {
    const board = (await api('GET', '/api/matches/demo/scoreboard')).body;
    const balls = (await api('GET', '/api/matches/demo/balls?since=0')).body.balls.filter((b) => b.innings === board.current.innings && b.seq <= board.lastSeq);
    const legal = balls.filter((b) => b.isLegal).length;
    const runs = balls.reduce((s, b) => s + b.runsBat + b.extras, 0);
    assert.equal(board.current.legalBalls, legal);
    assert.equal(board.current.runs, runs);
    assert.equal(board.current.overs, `${Math.floor(legal / 6)}.${legal % 6}`);
    assert.equal(board.current.runRate, legal ? Math.round((runs * 600) / legal) / 100 : 0);
  });

  test('unknown match → 404', async () => {
    assert.equal((await api('GET', '/api/matches/nope/balls?since=0')).status, 404);
  });
});

describe('realtime WebSocket (M3)', () => {
  test('live balls arrive with type "ball" and increasing seq', async () => {
    const c = connect('matchId=demo');
    await c.opened;
    await c.waitFor(() => c.balls().length >= 3);
    const seqs = c.balls().map((b) => b.seq);
    for (let i = 1; i < seqs.length; i += 1) assert.equal(seqs[i], seqs[i - 1] + 1);
    c.close();
  });

  test('reconnect with since=<seq> replays every missed ball in order, then live, no dupes', async () => {
    const first = connect('matchId=demo');
    await first.opened;
    await first.waitFor(() => first.balls().length >= 2);
    const lastSeen = first.balls().at(-1).seq;
    first.close();
    await sleep(1500); // ~6 balls missed while "offline"
    const again = connect(`matchId=demo&since=${lastSeen}`);
    await again.opened;
    await again.waitFor((m) => m.some((x) => x.type === 'replay_done'));
    await again.waitFor(() => again.balls().some((b) => b.seq > lastSeen + 8), 8000);
    const seqs = again.balls().map((b) => b.seq);
    assert.equal(seqs[0], lastSeen + 1, 'replay starts right after the last seen seq');
    for (let i = 1; i < seqs.length; i += 1) assert.equal(seqs[i], seqs[i - 1] + 1, 'no gaps, no duplicates');
    const replayDone = again.messages.find((m) => m.type === 'replay_done');
    assert.ok(replayDone.replayed >= 4);
    again.close();
  });

  test('50 clients each receive every ball within 1 second', async () => {
    const clients = Array.from({ length: 50 }, () => connect('matchId=demo'));
    await Promise.all(clients.map((c) => c.opened));
    await Promise.all(clients.map((c) => c.waitFor((m) => m.some((x) => x.type === 'replay_done'))));
    // Each live-only client receives every ball after its hello.latestSeq.
    const start = Math.max(...clients.map((c) => Math.max(c.messages.find((m) => m.type === 'hello').latestSeq, c.balls().at(-1)?.seq ?? 0)));
    await Promise.all(clients.map((c) => c.waitFor(() => c.balls().some((b) => b.seq >= start + 5), 10000)));
    for (const c of clients) {
      const window = c.balls().filter((b) => b.seq > start && b.seq <= start + 5);
      assert.equal(window.length, 5, 'every client got every ball');
      for (const b of window) assert.ok(b._recvAt - b.ts < 1000, `latency ${b._recvAt - b.ts}ms`);
    }
    clients.forEach((c) => c.close());
  });

  test('unknown match id closes the socket', async () => {
    const c = connect('matchId=nope');
    const code = await new Promise((resolve) => c.ws.on('close', (cd) => resolve(cd)));
    assert.equal(code, 4404);
  });
});

describe('predictions and leaderboard (M4)', () => {
  test('lock on over start, one per fan per over, scoring 10/3, live leaderboard', async () => {
    const pause = await api('POST', '/api/matches/demo/simulate', { action: 'pause' }, adminToken);
    assert.equal(pause.status, 200);
    try {
      const watcher = connect('matchId=demo');
      await watcher.opened;
      const fans = await Promise.all([newFan('Exact'), newFan('Low'), newFan('High')]);
      const open = (await api('GET', '/api/matches/demo/predictions/open')).body;
      const { innings, over } = open;

      const buckets = ['6-10', '0-5', '11+'];
      for (let i = 0; i < 3; i += 1) {
        const r = await api('POST', '/api/matches/demo/predictions', { innings, over, bucket: buckets[i] }, fans[i].token);
        assert.equal(r.status, 201, JSON.stringify(r.body));
      }
      const dup = await api('POST', '/api/matches/demo/predictions', { innings, over, bucket: '0-5' }, fans[0].token);
      assert.equal(dup.status, 409);
      assert.equal(dup.body.error, 'already_predicted');
      assert.equal((await api('POST', '/api/matches/demo/predictions', { innings, over, bucket: '7' }, fans[0].token)).status, 400);
      assert.equal((await api('POST', '/api/matches/demo/predictions', { innings, over, bucket: '0-5' })).status, 401);

      // Advance with dots until the predicted over starts, then score 6 singles in it.
      let started = false;
      let finalBall = null;
      for (let i = 0; i < 80 && !finalBall; i += 1) {
        const inOver = (b) => b && b.innings === innings && b.over === over;
        const r = await api('POST', '/api/matches/demo/simulate', { action: 'step', outcome: { runs: started ? 1 : 0 } }, adminToken);
        assert.equal(r.status, 200);
        const b = r.body.ball;
        if (inOver(b) && !started) {
          started = true;
          const late = await newFan('Late');
          const locked = await api('POST', '/api/matches/demo/predictions', { innings, over, bucket: '0-5' }, late.token);
          assert.equal(locked.status, 409, 'over is locked once its first ball is bowled');
          assert.equal(locked.body.error, 'over_locked');
        }
        if (inOver(b) && b.overComplete) finalBall = b;
      }
      assert.ok(finalBall, 'predicted over completed');
      const done = await watcher.waitFor((m) => m.some((x) => x.type === 'over_complete' && x.innings === innings && x.over === over));
      const oc = done.find((x) => x.type === 'over_complete' && x.innings === innings && x.over === over);
      await watcher.waitFor((m) => m.some((x) => x.type === 'leaderboard'));

      for (let i = 0; i < 3; i += 1) {
        const mine = await api('GET', '/api/matches/demo/predictions/me', undefined, fans[i].token);
        const p = mine.body.predictions.find((x) => x.innings === innings && x.over === over);
        assert.equal(p.points, pointsFor(buckets[i], oc.runs), `${buckets[i]} vs ${oc.runs} runs`);
      }
      const lb = await api('GET', '/api/matches/demo/leaderboard');
      assert.equal(lb.status, 200);
      const exact = lb.body.leaderboard.find((r) => r.userId === fans[0].user.id);
      assert.equal(exact.points, pointsFor('6-10', oc.runs));
      watcher.close();
    } finally {
      await api('POST', '/api/matches/demo/simulate', { action: 'resume' }, adminToken);
    }
  });
});

describe('fan chat (M5)', () => {
  test('chat is realtime, rate limited to 5 per 10s, and abuse gets 422', async () => {
    const fan = await newFan('Chatty');
    const c = connect('matchId=demo');
    await c.opened;
    const ok = await api('POST', '/api/matches/demo/chat', { text: 'What a match!' }, fan.token);
    assert.equal(ok.status, 201);
    await c.waitFor((m) => m.some((x) => x.type === 'chat' && x.message.text === 'What a match!'));
    const bad = await api('POST', '/api/matches/demo/chat', { text: 'you are a f*cking idiot' }, fan.token);
    assert.equal(bad.status, 422);
    assert.equal(bad.body.error, 'message_blocked');
    // Blocked abuse doesn't use up the quota: 4 more accepted messages make 5 in the window.
    for (let i = 0; i < 4; i += 1) assert.equal((await api('POST', '/api/matches/demo/chat', { text: `msg ${i}` }, fan.token)).status, 201);
    const limited = await api('POST', '/api/matches/demo/chat', { text: 'one too many' }, fan.token);
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    const abuseWhileLimited = await api('POST', '/api/matches/demo/chat', { text: 'you are a f*cking idiot' }, fan.token);
    assert.equal(abuseWhileLimited.status, 422, 'abuse is always 422, even when rate limited');
    assert.equal((await api('POST', '/api/matches/demo/chat', { text: 'hi' })).status, 401);
    const history = await api('GET', '/api/matches/demo/chat');
    assert.ok(history.body.messages.some((m) => m.text === 'What a match!'));
    assert.ok(!history.body.messages.some((m) => /idiot/.test(m.text)), 'blocked messages are not stored');
    c.close();
  });
});

describe('ask the match (M6b)', () => {
  test('answers from data and refuses what it cannot know', async () => {
    const top = await api('POST', '/api/matches/demo/ask', { question: 'who is the top scorer?' });
    assert.equal(top.status, 200);
    assert.equal(typeof top.body.answer, 'string');
    assert.match(top.body.answer, /top scorer|Nobody has scored/i);
    const board = (await api('GET', '/api/matches/demo/scorecard')).body;
    const best = board.innings.flatMap((i) => i.batting).sort((a, b) => b.runs - a.runs)[0];
    if (best && best.runs > 0) assert.match(top.body.answer, new RegExp(String(best.runs)));
    const future = await api('POST', '/api/matches/demo/ask', { question: 'who will win?' });
    assert.equal(future.body.source, 'refusal');
    const offTopic = await api('POST', '/api/matches/demo/ask', { question: 'what is the weather like?' });
    assert.equal(offTopic.body.source, 'refusal');
    assert.equal((await api('POST', '/api/matches/demo/ask', {})).status, 400);
  });

  test('every ball carries a commentary line', async () => {
    const r = await api('GET', '/api/matches/demo/balls?since=0');
    assert.ok(r.body.balls.every((b) => typeof b.commentary === 'string' && b.commentary.length > 5));
  });
});
