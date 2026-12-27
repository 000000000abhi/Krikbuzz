// End-to-end tests for the gaps found by the requirements audit. Uses a stub LLM so the
// AI commentary / moderation paths run without a real provider.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { startServer } from '../../server/server.js';

const quiet = { info() {}, warn() {}, error: console.error };
let app;
let base;
let admin;

// Stub provider: commentary echoes grounded facts; moderation allows; Ask declines.
async function stubFetch(_url, init) {
  const body = JSON.parse(init.body);
  const user = body.messages.at(-1).content;
  let content;
  if (body.response_format) content = /moderator/.test(body.messages[0].content) ? '{"allowed": true, "category": "ok"}' : '{"answerable": false, "answer": ""}';
  else {
    const f = JSON.parse(user);
    content = f.bowler ? `${f.bowler} to ${f.batter}, ${f.battingTeam} now ${f.scoreAfterBall}.` : 'Summary.';
  }
  return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
}

async function api(method, path, body, token) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
let n = 0;
const fan = async (name = 'Fan') => (await api('POST', '/api/auth/signup', { email: `af${(n += 1)}-${Date.now()}@t.dev`, password: 'secret123', name: `${name}${n}` })).body;
const sim = (body) => api('POST', '/api/matches/demo/simulate', body, admin);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(query) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?${query}`);
  const msgs = [];
  ws.on('message', (raw) => msgs.push(JSON.parse(String(raw))));
  const opened = new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
  const until = async (pred, ms = 6000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (pred(msgs)) return msgs; await sleep(25); }
    throw new Error(`timeout; got ${msgs.map((m) => m.type).join(',')}`);
  };
  return { ws, msgs, opened, until };
}

before(async () => {
  app = await startServer({
    port: 0, pgliteDir: 'memory', ballIntervalMs: 250, adminEmail: 'admin@fix.dev', adminPassword: 'adminpass1',
    llm: { provider: 'stub', baseUrl: 'https://stub.invalid/v1', apiKey: 'k', model: 'm', timeoutMs: 2000, maxCommentaryPerMinute: 1000 },
  }, { log: quiet, llmFetch: stubFetch });
  base = app.url;
  admin = (await api('POST', '/api/auth/login', { email: 'admin@fix.dev', password: 'adminpass1' })).body.token;
  await sleep(800);
});
after(() => app.close());

test('20 parallel identical predictions from one fan: exactly one is accepted', async () => {
  await sim({ action: 'pause' });
  try {
    const f = await fan();
    const open = (await api('GET', '/api/matches/demo/predictions/open')).body;
    const results = await Promise.all(Array.from({ length: 20 }, () => api('POST', '/api/matches/demo/predictions', { innings: open.innings, over: open.over, bucket: '6-10' }, f.token)));
    assert.equal(results.filter((r) => r.status === 201).length, 1);
    assert.ok(results.filter((r) => r.status !== 201).every((r) => r.status === 409 && r.body.error === 'already_predicted'));
  } finally {
    await sim({ action: 'resume' });
  }
});

test('predictions racing the first ball of the over: nothing is accepted after it', async () => {
  await sim({ action: 'pause' });
  try {
    // Move to an over boundary so the next step starts the open over.
    let open = (await api('GET', '/api/matches/demo/predictions/open')).body;
    for (let i = 0; i < 10; i += 1) {
      const b = (await sim({ action: 'step', outcome: { runs: 0 } })).body.ball;
      if (b.overComplete) break;
    }
    open = (await api('GET', '/api/matches/demo/predictions/open')).body;
    const fans = await Promise.all(Array.from({ length: 15 }, () => fan('Racer')));
    const preds = fans.map((f) => api('POST', '/api/matches/demo/predictions', { innings: open.innings, over: open.over, bucket: '0-5' }, f.token));
    const step = sim({ action: 'step', outcome: { runs: 1 } });
    const results = await Promise.all(preds);
    await step;
    const { rows } = await app.store.db.query(
      `SELECT p.created_at AS p_at, b.created_at AS b_at FROM predictions p
       JOIN balls b ON b.match_id = p.match_id AND b.innings = p.innings AND b.over_no = p.over_no
       WHERE p.match_id = 'demo' AND p.innings = $1 AND p.over_no = $2 ORDER BY b.seq LIMIT 200`,
      [open.innings, open.over],
    );
    for (const r of results) assert.ok(r.status === 201 || (r.status === 409 && r.body.error === 'over_locked'), JSON.stringify(r.body));
    for (const r of rows) assert.ok(new Date(r.p_at) <= new Date(r.b_at), 'no prediction was written after the over started');
  } finally {
    await sim({ action: 'resume' });
  }
});

test('only the next over is open; numeric strings are accepted; errors include "open"', async () => {
  await sim({ action: 'pause' });
  try {
    const f = await fan();
    const open = (await api('GET', '/api/matches/demo/predictions/open')).body;
    const ahead = await api('POST', '/api/matches/demo/predictions', { innings: open.innings, over: Math.min(open.over + 1, 4), bucket: '0-5' }, f.token);
    if (open.over < 4) assert.equal(ahead.body.error, 'over_not_open');
    const bad = await api('POST', '/api/matches/demo/predictions', { innings: open.innings, over: 5, bucket: '0-5' }, f.token);
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.body.open, { innings: open.innings, over: open.over });
    const str = await api('POST', '/api/matches/demo/predictions', { innings: String(open.innings), over: String(open.over), bucket: '11+' }, f.token);
    assert.equal(str.status, 201, JSON.stringify(str.body));
  } finally {
    await sim({ action: 'resume' });
  }
});

test('admin new game: over 0 opens at once, innings 1 maps to the current game, stale predictions are voided', async () => {
  await sim({ action: 'pause' });
  try {
    const f = await fan();
    const before = (await api('GET', '/api/matches/demo/predictions/open')).body;
    assert.equal((await api('POST', '/api/matches/demo/predictions', { innings: before.innings, over: before.over, bucket: '0-5' }, f.token)).status, 201);
    const ng = (await sim({ action: 'newgame' })).body;
    const open = (await api('GET', '/api/matches/demo/predictions/open')).body;
    assert.deepEqual({ innings: open.innings, over: open.over }, { innings: ng.innings, over: 0 });
    const mapped = await api('POST', '/api/matches/demo/predictions', { innings: 1, over: 0, bucket: '6-10' }, f.token);
    assert.equal(mapped.status, 201, JSON.stringify(mapped.body));
    assert.equal(mapped.body.prediction.innings, ng.innings, 'innings 1 = first innings of the current game');
    const mine = (await api('GET', '/api/matches/demo/predictions/me', undefined, f.token)).body.predictions;
    assert.ok(!mine.some((p) => p.innings === before.innings && p.over === before.over), 'abandoned prediction voided');
    const first = (await sim({ action: 'step', outcome: { runs: 1 } })).body.ball;
    assert.equal(first.innings, ng.innings);
    assert.equal(first.over, 0);
  } finally {
    await sim({ action: 'resume' });
  }
});

test('the demo cannot be stopped, unknown actions get a specific error code', async () => {
  const stop = await sim({ action: 'stop' });
  assert.equal(stop.status, 409);
  assert.equal(stop.body.error, 'demo_always_live');
  const bad = await sim({ action: 'explode' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, 'unknown_action');
});

test('health details are admin only; failed logins are throttled per account', async () => {
  const f = await fan();
  assert.equal((await api('GET', '/api/health/details')).status, 401);
  assert.equal((await api('GET', '/api/health/details', undefined, f.token)).status, 403);
  const details = await api('GET', '/api/health/details', undefined, admin);
  assert.equal(details.status, 200);
  assert.ok(details.body.llm.commentary && details.body.llm.moderation, 'separate LLM budgets reported');
  for (let i = 0; i < 10; i += 1) assert.equal((await api('POST', '/api/auth/login', { email: f.user.email, password: 'wrong' })).status, 401);
  assert.equal((await api('POST', '/api/auth/login', { email: f.user.email, password: 'secret123' })).status, 429);
});

test('AI commentary arrives as {type:"commentary", ballSeq} and survives a reload', async () => {
  const c = connect('matchId=demo');
  await c.opened;
  const msgs = await c.until((m) => m.some((x) => x.type === 'commentary'));
  const cm = msgs.find((x) => x.type === 'commentary');
  assert.equal(cm.seq, undefined, 'only balls carry seq');
  assert.ok(Number.isInteger(cm.ballSeq));
  await sleep(100);
  const ball = (await api('GET', `/api/matches/demo/balls?since=${cm.ballSeq - 1}&limit=1`)).body.balls[0];
  assert.equal(ball.commentarySource, 'ai');
  assert.equal(ball.commentary, cm.text);
  c.ws.close();
});

test('a since ahead of the server resyncs instead of freezing; pruned history is signalled', async () => {
  const ahead = connect('matchId=demo&since=999999');
  await ahead.opened;
  const msgs = await ahead.until((m) => m.some((x) => x.type === 'ball'));
  const hello = msgs.find((x) => x.type === 'hello');
  assert.equal(hello.resync, true);
  ahead.ws.close();

  await app.store.db.query("DELETE FROM balls WHERE match_id = 'demo' AND seq <= 3");
  const bal = (await api('GET', '/api/matches/demo/balls?since=0')).body;
  assert.equal(bal.oldestSeq, 4);
  assert.ok(bal.latestSeq >= bal.lastSeq);
  const old = connect('matchId=demo&since=0');
  await old.opened;
  const m2 = await old.until((m) => m.some((x) => x.type === 'replay_done'));
  const gap = m2.find((x) => x.type === 'gap');
  assert.deepEqual({ from: gap.from, to: gap.to }, { from: 1, to: 3 });
  old.ws.close();
  const bad = connect('matchId=demo&since=abc');
  await bad.opened;
  await bad.until((m) => m.some((x) => x.type === 'error' && x.error === 'invalid_since'));
  bad.ws.close();
});

test('leaderboard: tied fans share a rank; pending-only fans are not listed', async () => {
  const lb = (await api('GET', '/api/matches/demo/leaderboard')).body.leaderboard;
  for (let i = 1; i < lb.length; i += 1) {
    if (lb[i].points === lb[i - 1].points && lb[i].exact === lb[i - 1].exact) assert.equal(lb[i].rank, lb[i - 1].rank);
  }
  assert.ok(lb.every((r) => r.predictions > 0));
});

test('push subscribe rejects non-push-service endpoints', async () => {
  const keys = { p256dh: Buffer.alloc(65, 4).toString('base64url'), auth: Buffer.alloc(16, 1).toString('base64url') };
  assert.equal((await api('POST', '/api/matches/demo/push', { subscription: { endpoint: 'https://127.0.0.1:9/x', keys } })).status, 400);
  assert.equal((await api('POST', '/api/matches/demo/push', { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys } })).status, 201);
});
