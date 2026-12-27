// Event bus between the producer (simulator / API) and every WebSocket hub instance.
// Single instance: in-process EventEmitter. Scaled out: Redis pub/sub, so a ball produced
// on instance A reaches fans connected to instance B.
// A second pair of channels carries admin commands to the simulator leader and its replies.
import { EventEmitter } from 'node:events';

const CHANNEL = 'krikbuzz:events';
const CONTROL = 'krikbuzz:control';
const REPLY = 'krikbuzz:control:reply';

export async function createBus(config, { RedisClass } = {}) {
  if (!config.redisUrl) return createLocalBus();
  const Redis = RedisClass || (await import('ioredis')).default;
  const pub = new Redis(config.redisUrl, { maxRetriesPerRequest: 2 });
  const sub = new Redis(config.redisUrl, { maxRetriesPerRequest: 2 });
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  await sub.subscribe(CHANNEL, CONTROL, REPLY);
  sub.on('message', (channel, raw) => {
    try {
      const msg = JSON.parse(raw);
      emitter.emit(channel === CONTROL ? 'control' : channel === REPLY ? 'reply' : 'event', msg);
    } catch (err) {
      console.error('[bus] bad message', err.message);
    }
  });
  return {
    kind: 'redis',
    redis: pub,
    publish: (matchId, payload) => pub.publish(CHANNEL, JSON.stringify({ matchId, payload })),
    onEvent: (fn) => emitter.on('event', fn),
    control: (cmd) => pub.publish(CONTROL, JSON.stringify(cmd)),
    onControl: (fn) => emitter.on('control', fn),
    reply: (msg) => pub.publish(REPLY, JSON.stringify(msg)),
    onReply: (fn) => emitter.on('reply', fn),
    async close() {
      sub.disconnect();
      pub.disconnect();
    },
  };
}

export function createLocalBus() {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  return {
    kind: 'local',
    redis: null,
    publish: async (matchId, payload) => emitter.emit('event', { matchId, payload }),
    onEvent: (fn) => emitter.on('event', fn),
    control: async (cmd) => emitter.emit('control', cmd),
    onControl: (fn) => emitter.on('control', fn),
    reply: async (msg) => emitter.emit('reply', msg),
    onReply: (fn) => emitter.on('reply', fn),
    async close() {},
  };
}
