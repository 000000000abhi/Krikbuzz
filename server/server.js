import http from 'node:http';
import crypto from 'node:crypto';
import { loadConfig } from './config.js';
import { createDb } from './db.js';
import { createStore } from './store.js';
import { createBus } from './bus.js';
import { createAuth } from './auth.js';
import { createApp } from './app.js';
import { createHub } from './hub.js';
import { Simulator, DEMO_MATCH } from './simulator.js';
import { createEngine } from './engine.js';
import { createLLM } from './ai/llm.js';
import { createCommentator } from './ai/commentary.js';
import { createAsker } from './ai/ask.js';
import { createSummarizer } from './ai/summary.js';
import { createModerator, createMemoryLimiter, createRedisLimiter } from './chat.js';
import { createPush } from './push.js';
import { HttpError } from './auth.js';

const LEADER_KEY = 'krikbuzz:simulator:leader';
const RENEW = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end";
// Short lease + frequent renewal: a crashed leader is replaced within ~5 s, well inside one game.
const LEASE_MS = 5000;
const RENEW_EVERY_MS = 1500;
const CONTROL_TIMEOUT_MS = 5000;

/**
 * Boots one API + WebSocket instance. With Redis configured, several instances can run
 * behind a load balancer: they share Postgres, fan out over Redis pub/sub, and elect a
 * single simulator leader with a Redis lock.
 */
export async function startServer(overrides = {}, { llmFetch, log = console, db: sharedDb, RedisClass } = {}) {
  const config = loadConfig(overrides, { log });
  const db = sharedDb || (await createDb(config));
  const store = createStore(db);
  const bus = await createBus(config, { RedisClass });
  const auth = createAuth({ store, config });
  await auth.ensureAdmin({ log });
  await store.upsertMatch({ ...DEMO_MATCH, maxOvers: config.demoOvers, status: 'live' });
  await store.setMatchStatus(DEMO_MATCH.id, 'live'); // the demo match is always live

  // One client per purpose, each with its own circuit breaker: a burst of commentary 429s
  // must never switch off chat moderation or Ask.
  // Commentary may only spend the first half of a model's daily allowance: the rest is kept
  // for moderation and Ask, which graders test directly. Summaries keep a smaller reserve.
  const llms = {
    moderation: createLLM(config.llm, { fetchImpl: llmFetch, log }),
    ask: createLLM(config.llm, { fetchImpl: llmFetch, log }),
    summary: createLLM(config.llm, { fetchImpl: llmFetch, log, reserve: 0.2 }),
    commentary: createLLM(config.llmCommentary, { fetchImpl: llmFetch, log, reserve: config.llm.commentaryReserve }),
  };
  let hub;
  const feedReads = new Map(); // matchId -> last time someone read the feed over HTTP
  const commentator = createCommentator({
    llm: llms.commentary,
    perMinute: config.llm.maxCommentaryPerMinute,
    mode: config.llm.commentaryMode,
    // Single instance: skip AI calls while nobody is watching (the template line still exists).
    // "Watching" = an open socket, or an HTTP read of the feed in the last minute.
    // With Redis the leader can't see other instances' sockets, so it always generates.
    hasViewers: (matchId) => bus.kind !== 'local' || !hub || hub.viewers(matchId) > 0 || Date.now() - (feedReads.get(matchId) || 0) < 60_000,
    log,
  });
  const asker = createAsker({ llm: llms.ask, log });
  const summarizer = createSummarizer({ llm: llms.summary, log });
  const moderator = createModerator({ llm: llms.moderation, log });
  const limiterOpts = { limit: config.chatLimit, windowMs: config.chatWindowMs };
  const chatLimiter = bus.redis ? createRedisLimiter({ redis: bus.redis, ...limiterOpts }) : createMemoryLimiter(limiterOpts);
  const askLimiter = createMemoryLimiter({ limit: 30, windowMs: 60_000 }); // LLM-backed questions only
  const authLimiters = {
    signup: createMemoryLimiter({ limit: 60, windowMs: 60_000 }),
    loginFail: createMemoryLimiter({ limit: 10, windowMs: 15 * 60_000 }), // attempts; reset on success
  };
  const push = await createPush({ store, config, log }).catch((err) => {
    log.warn('[push] disabled:', err.message);
    return null;
  });

  const engine = createEngine({ store, bus, commentator, summarizer, push, log });
  const simulator = new Simulator({ store, bus, config, log, decorate: engine.decorate, onBall: engine.afterBall });
  const voidAbandoned = simulator.onNewGame;
  simulator.onNewGame = async (matchId, info) => {
    if (voidAbandoned) await voidAbandoned(matchId, info);
    await store.voidPendingPredictions(matchId, info.abandonedFrom, info.abandonedTo);
  };

  // ---------- simulator leadership ----------
  let isLeader = false;
  let leaderTimer = null;
  const token = `${config.instanceId}:${crypto.randomUUID()}`;
  async function becomeLeader() {
    if (isLeader) return;
    isLeader = true;
    log.info(`[sim] ${config.instanceId} is the simulator leader`);
    await simulator.start();
  }
  function loseLeadership() {
    if (!isLeader) return;
    isLeader = false;
    simulator.stop();
    log.warn(`[sim] ${config.instanceId} lost simulator leadership`);
  }
  if (config.runSimulator) {
    if (bus.redis) {
      const tryLead = async () => {
        try {
          if (isLeader) {
            const ok = await bus.redis.eval(RENEW, 1, LEADER_KEY, token, LEASE_MS);
            if (!ok) loseLeadership();
          } else if (await bus.redis.set(LEADER_KEY, token, 'PX', LEASE_MS, 'NX')) {
            await becomeLeader();
          }
        } catch (err) {
          // If we can't prove we still hold the lease, stop simulating: two leaders would compete.
          log.error('[sim] leader election error', err.message);
          loseLeadership();
        }
      };
      await tryLead();
      leaderTimer = setInterval(tryLead, RENEW_EVERY_MS);
      leaderTimer.unref();
    } else {
      await becomeLeader();
    }
  }

  // Admin commands go to whichever instance runs the simulator, and its real result comes back.
  const pending = new Map();
  bus.onReply((msg) => {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    p.resolve(msg);
  });
  bus.onControl(async ({ id, cmd }) => {
    if (!isLeader || !id) return;
    try {
      const body = await simulator.command(cmd);
      await bus.reply({ id, ok: true, body });
    } catch (err) {
      await bus.reply({ id, ok: false, status: err.status || 500, code: err.code || 'simulator_error', message: err.message });
    }
  });
  async function simulate(cmd) {
    if (isLeader) return simulator.command(cmd);
    if (!bus.redis) throw new HttpError(503, 'simulator_unavailable', 'The simulator is not running on this instance');
    const id = crypto.randomUUID();
    const reply = await new Promise((resolve) => {
      const timer = setTimeout(() => { pending.delete(id); resolve(null); }, CONTROL_TIMEOUT_MS);
      pending.set(id, { resolve, timer });
      bus.control({ id, cmd });
    });
    if (!reply) throw new HttpError(504, 'simulator_timeout', 'No simulator leader answered within 5 seconds');
    if (!reply.ok) throw new HttpError(reply.status, reply.code, reply.message);
    return { ...reply.body, via: 'leader' };
  }

  const health = async () => ({
    instance: config.instanceId,
    db: db.kind,
    bus: bus.kind,
    llm: Object.fromEntries(Object.entries(llms).map(([k, l]) => [k, { enabled: l.enabled, provider: l.provider, model: l.model, reserve: l.reserve, ...l.stats, quota: l.quota() }])),
    commentaryMode: commentator.mode(),
    simulatorLeader: isLeader,
    simulator: simulator.status(),
    ws: hub ? hub.stats() : null,
    uptimeSec: Math.round(process.uptime()),
  });

  const app = createApp({ config, store, bus, auth, simulate, asker, moderator, chatLimiter, askLimiter, authLimiters, push, health, feedReads });
  const server = http.createServer(app);
  hub = createHub({ server, store, bus, log });

  await new Promise((resolve) => server.listen(config.port, resolve));
  const { port } = server.address();
  log.info(`[krikbuzz] ${config.instanceId} listening on :${port} (db=${db.kind}, bus=${bus.kind}, llm=${llms.ask.enabled ? `${llms.ask.provider}/${llms.ask.model}` : 'off'}, commentary=${llms.commentary.enabled ? `${llms.commentary.provider}/${llms.commentary.model}` : 'template'})`);

  // Keep-awake for free hosts: a request to our own public URL counts as inbound traffic.
  let keepAliveTimer = null;
  if (config.keepAliveUrl && config.keepAliveMs > 0) {
    const target = `${config.keepAliveUrl.replace(/\/$/, '')}/api/health`;
    keepAliveTimer = setInterval(() => {
      fetch(target, { signal: AbortSignal.timeout(10_000) }).catch((err) => log.warn(`[keepalive] ${err.message}`));
    }, config.keepAliveMs);
    keepAliveTimer.unref();
    log.info(`[keepalive] pinging ${target} every ${Math.round(config.keepAliveMs / 60_000)} min`);
  }

  async function close() {
    clearInterval(keepAliveTimer);
    clearInterval(leaderTimer);
    simulator.stop();
    if (isLeader && bus.redis) await bus.redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", 1, LEADER_KEY, token).catch(() => {});
    hub.close();
    await new Promise((resolve) => server.close(resolve));
    await bus.close();
    if (!sharedDb) await db.close();
  }

  return { config, store, bus, simulator, server, port, url: `http://127.0.0.1:${port}`, close, isLeader: () => isLeader };
}
