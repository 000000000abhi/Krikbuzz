// G1: two instances share one database and one Redis. Exactly one becomes simulator leader;
// a fan on EITHER instance receives every ball; chat posted on one instance reaches fans on
// the other; admin commands sent to the follower are forwarded to the leader.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import RedisMock from 'ioredis-mock';
import { startServer } from '../../server/server.js';
import { createDb } from '../../server/db.js';

const quiet = { info() {}, warn() {}, error: console.error };
let db;
let a;
let b;

before(async () => {
  db = await createDb({ pgliteDir: 'memory' });
  const common = { port: 0, redisUrl: 'redis://mock:6379', ballIntervalMs: 250, adminEmail: 'admin@scale.dev', adminPassword: 'adminpass1' };
  a = await startServer({ ...common, instanceId: 'A' }, { db, RedisClass: RedisMock, log: quiet });
  b = await startServer({ ...common, instanceId: 'B' }, { db, RedisClass: RedisMock, log: quiet });
});

after(async () => {
  await a.close();
  await b.close();
  await db.close();
});

function collect(url) {
  const ws = new WebSocket(`${url.replace('http', 'ws')}/ws?matchId=demo`);
  const msgs = [];
  ws.on('message', (raw) => msgs.push(JSON.parse(String(raw))));
  return { ws, msgs, opened: new Promise((r) => ws.once('open', r)) };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const post = (url, path, body, token) => fetch(url + path, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
});

test('exactly one simulator leader across instances', () => {
  assert.equal([a.isLeader(), b.isLeader()].filter(Boolean).length, 1);
});

test('fans on both instances receive the same gap-free ball stream', async () => {
  const ca = collect(a.url);
  const cb = collect(b.url);
  await Promise.all([ca.opened, cb.opened]);
  await sleep(2000);
  const seqA = ca.msgs.filter((m) => m.type === 'ball').map((m) => m.seq);
  const seqB = cb.msgs.filter((m) => m.type === 'ball').map((m) => m.seq);
  assert.ok(seqA.length >= 4, `instance A got ${seqA.length} balls`);
  const common = seqA.filter((s) => seqB.includes(s));
  assert.ok(common.length >= seqA.length - 1, 'both instances deliver the same balls');
  for (let i = 1; i < seqB.length; i += 1) assert.equal(seqB[i], seqB[i - 1] + 1);
  ca.ws.close();
  cb.ws.close();
});

test('chat posted on one instance reaches fans connected to the other', async () => {
  const signup = await post(a.url, '/api/auth/signup', { email: `x${Date.now()}@scale.dev`, password: 'secret123', name: 'Scaler' }).then((r) => r.json());
  const cb = collect(b.url);
  await cb.opened;
  const res = await post(a.url, '/api/matches/demo/chat', { text: 'hello from A' }, signup.token);
  assert.equal(res.status, 201);
  await sleep(300);
  assert.ok(cb.msgs.some((m) => m.type === 'chat' && m.message.text === 'hello from A'));
  cb.ws.close();
});

test('admin command sent to the follower is forwarded to the leader', async () => {
  const follower = a.isLeader() ? b : a;
  const leader = a.isLeader() ? a : b;
  const { token } = await post(follower.url, '/api/auth/login', { email: 'admin@scale.dev', password: 'adminpass1' }).then((r) => r.json());
  const res = await post(follower.url, '/api/matches/demo/simulate', { action: 'pause' }, token);
  assert.equal(res.status, 200, 'the follower returns the leader\'s real result');
  assert.equal((await res.json()).paused, true);
  assert.equal(leader.simulator.status()[0].paused, true);
  const step = await post(follower.url, '/api/matches/demo/simulate', { action: 'step', outcome: { runs: 4 } }, token).then((r) => r.json());
  assert.equal(step.ball.runsBat, 4, 'a forwarded step returns the ball the leader produced');
  const bad = await post(follower.url, '/api/matches/demo/simulate', { action: 'explode' }, token);
  assert.equal(bad.status, 400, 'leader errors come back through the follower');
  assert.equal((await bad.json()).error, 'unknown_action');
  await post(follower.url, '/api/matches/demo/simulate', { action: 'resume' }, token);
});
