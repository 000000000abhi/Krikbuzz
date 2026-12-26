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

const LEADER_KEY = 'krikbuzz:simulator:leader';
const RENEW = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end";

/**
 * Boots one API + WebSocket instance. With Redis configured, several instances can run
 * behind a load balancer: they share Postgres, fan out over Redis pub/sub, and elect a
 * single simulator leader with a Redis lock.
 */
export async function startServer(overrides = {}, { llmFetch, log = console, db: sharedDb, RedisClass } = {}) {
  const config = loadConfig(overrides);
  const db = sharedDb || (await createDb(config));
  const store = createStore(db);
  const bus = await createBus(config, { RedisClass });
  const auth = createAuth({ store, config });
  await auth.ensureAdmin();
  await store.upsertMatch({ ...DEMO_MATCH, maxOvers: config.demoOvers, status: 'live' });
  await store.setMatchStatus(DEMO_MATCH.id, 'live'); // the demo match is always live

  const llm = createLLM(config.llm, { fetchImpl: llmFetch, log });
  const commentator = createCommentator({ llm, perMinute: config.llm.maxCommentaryPerMinute, log });
  const asker = createAsker({ llm, log });
  const summarizer = createSummarizer({ llm, log });
  const moderator = createModerator({ llm, log });
  const limiterOpts = { limit: config.chatLimit, windowMs: config.chatWindowMs };
  const chatLimiter = bus.redis ? createRedisLimiter({ redis: bus.redis, ...limiterOpts }) : createMemoryLimiter(limiterOpts);
  const askLimiter = createMemoryLimiter({ limit: 30, windowMs: 60_000 });
  const push = await createPush({ store, config, log }).catch((err) => {
    log.warn('[push] disabled:', err.message);
    return null;
  });

  const engine = createEngine({ store, bus, commentator, summarizer, push, log });
  const simulator = new Simulator({ store, bus, config, log, decorate: engine.decorate, onBall: engine.afterBall });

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
            const ok = await bus.redis.eval(RENEW, 1, LEADER_KEY, token, 10_000);
            if (!ok) loseLeadership();
          } else if (await bus.redis.set(LEADER_KEY, token, 'PX', 10_000, 'NX')) {
            await becomeLeader();
          }
        } catch (err) {
          log.error('[sim] leader election error', err.message);
        }
      };
      await tryLead();
      leaderTimer = setInterval(tryLead, 3000);
      leaderTimer.unref();
    } else {
      await becomeLeader();
    }
  }

  // Admin commands go to whichever instance currently runs the simulator.
  bus.onControl(async (cmd) => {
    if (!isLeader || cmd.origin === token) return;
    try { await simulator.command(cmd); } catch (err) { log.warn('[sim] control failed', err.message); }
  });
  async function simulate(cmd) {
    if (isLeader) return simulator.command(cmd);
    if (!bus.redis) throw Object.assign(new Error('simulator is not running on this instance'), { status: 503 });
    await bus.control({ ...cmd, origin: token });
    return { ok: true, routed: true, note: 'forwarded to the simulator leader instance' };
  }

  let hub;
  const health = async () => ({
    instance: config.instanceId,
    db: db.kind,
    bus: bus.kind,
    llm: { enabled: llm.enabled, provider: llm.provider, model: llm.model, ...llm.stats },
    simulatorLeader: isLeader,
    simulator: simulator.status(),
    ws: hub ? hub.stats() : null,
    uptimeSec: Math.round(process.uptime()),
  });

  const app = createApp({ config, store, bus, auth, simulate, asker, moderator, chatLimiter, askLimiter, push, health });
  const server = http.createServer(app);
  hub = createHub({ server, store, bus, log });

  await new Promise((resolve) => server.listen(config.port, resolve));
  const { port } = server.address();
  log.info(`[krikbuzz] ${config.instanceId} listening on :${port} (db=${db.kind}, bus=${bus.kind}, llm=${llm.enabled ? `${llm.provider}/${llm.model}` : 'off'})`);

  async function close() {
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
