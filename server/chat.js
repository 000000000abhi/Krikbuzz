// Fan chat: sliding-window rate limit + two-stage moderation (fast local filter, then LLM).

// Matched inside a word ("fuuuck", "chutiyapa"), never across word boundaries.
const STRONG = [
  'fuck', 'fuk', 'fck', 'shit', 'bitch', 'bastard', 'asshole', 'cunt', 'slut', 'whore', 'retard', 'faggot', 'nigger', 'nigga',
  'dickhead', 'chutiya', 'chutia', 'chootiya', 'madarchod', 'maderchod', 'behenchod', 'bhenchod', 'benchod', 'bhosdike',
  'bhosdi', 'bhosda', 'gandu', 'harami', 'jhatu', 'kamina', 'kutiya', 'tatti',
];
// Matched only as whole words, because they occur inside innocent words ("plunder", "grandiose").
const SHORT_TOKENS = ['mc', 'bc', 'bsdk', 'mf', 'stfu', 'kys', 'gtfo', 'dick', 'lund', 'randi', 'lodu', 'kutta', 'kutte'];
const PHRASES = [/kill\s+(your|ur)\s*self/, /i\s*(will|'ll|ll)\s*kill/, /go\s+die/, /teri\s+maa/, /(hope|wish)\s+(you|u)\s+die/, /rape/];

const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', '@': 'a', $: 's', '!': 'i', '*': '' };

export function normalizeForModeration(text) {
  const lower = String(text).toLowerCase().replace(/[0134578@$!*]/g, (c) => LEET[c] ?? c);
  let spaced = lower.replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
  // "f u c k" -> "fuck": glue runs of single letters back together.
  spaced = spaced.replace(/\b([a-z])(?: ([a-z])\b)+/g, (m) => m.replace(/ /g, ''));
  const words = spaced.split(' ').filter(Boolean);
  const dedupWords = words.map((w) => w.replace(/(.)\1+/g, '$1'));
  return { spaced, words, dedupWords };
}

const dedup = (w) => w.replace(/(.)\1+/g, '$1');
const STRONG_DEDUP = STRONG.map(dedup);

/** Fast, deterministic first pass. Returns a reason string if the text must be blocked. */
export function localModeration(text) {
  const { spaced, words, dedupWords } = normalizeForModeration(text);
  for (let i = 0; i < words.length; i += 1) {
    if (STRONG.some((w) => words[i].includes(w)) || STRONG_DEDUP.some((w) => dedupWords[i].includes(w))) return 'abusive language';
  }
  const tokens = new Set([...words, ...dedupWords]);
  for (const w of SHORT_TOKENS) if (tokens.has(w)) return 'abusive language';
  for (const p of PHRASES) if (p.test(spaced)) return 'threat or harassment';
  if (/https?:\/\/|www\.|\.com\b|t\.me\//i.test(text)) return 'links are not allowed in chat';
  return null;
}

const MOD_SYSTEM = [
  'You are a content moderator for a family-friendly live cricket fan chat (English, Hindi, Hinglish).',
  'Block: abuse or slurs (any language or spelling), harassment, hate, threats, sexual content, doxxing, spam/scams.',
  'Allow: banter, criticism of players or teams, excitement, mild sarcasm.',
  'Respond as JSON: {"allowed": true|false, "category": "ok|abuse|hate|harassment|threat|sexual|spam"}',
].join(' ');

export function createModerator({ llm, log = console }) {
  return {
    async check(text) {
      const local = localModeration(text);
      if (local) return { allowed: false, reason: local, stage: 'filter' };
      if (!llm.enabled) return { allowed: true, stage: 'filter' };
      const res = await llm.chatJson(
        [
          { role: 'system', content: MOD_SYSTEM },
          { role: 'user', content: String(text).slice(0, 500) },
        ],
        { maxTokens: 40, temperature: 0, timeoutMs: 2500 },
      );
      // Fail open on provider errors: the local filter already removed the clear-cut abuse,
      // and a provider outage must not take chat down with it.
      if (!res) return { allowed: true, stage: 'filter', degraded: true };
      if (res.allowed === false) {
        log.info?.(`[moderation] blocked (${res.category})`);
        return { allowed: false, reason: res.category && res.category !== 'ok' ? res.category : 'community guidelines', stage: 'ai' };
      }
      return { allowed: true, stage: 'ai' };
    },
  };
}

/** Sliding-window limiter: at most `limit` actions per `windowMs` per key. */
export function createMemoryLimiter({ limit, windowMs, now = () => Date.now() }) {
  const hits = new Map();
  return {
    async hit(key) {
      const t = now();
      const arr = (hits.get(key) || []).filter((x) => t - x < windowMs);
      if (arr.length >= limit) {
        hits.set(key, arr);
        return { allowed: false, retryAfterMs: windowMs - (t - arr[0]) };
      }
      arr.push(t);
      hits.set(key, arr);
      if (hits.size > 50_000) for (const [k, v] of hits) if (!v.length || t - v[v.length - 1] > windowMs) hits.delete(k);
      return { allowed: true, remaining: limit - arr.length };
    },
  };
}

/** Same semantics backed by a Redis sorted set, so the limit holds across instances. */
export function createRedisLimiter({ redis, limit, windowMs, prefix = 'krikbuzz:rl:' }) {
  return {
    async hit(key) {
      const k = prefix + key;
      const t = Date.now();
      const res = await redis
        .multi()
        .zremrangebyscore(k, 0, t - windowMs)
        .zcard(k)
        .zrange(k, 0, 0)
        .exec();
      const count = res[1][1];
      if (count >= limit) {
        const oldest = Number(String(res[2][1][0] || t).split(':')[0]);
        return { allowed: false, retryAfterMs: Math.max(0, windowMs - (t - oldest)) };
      }
      await redis.multi().zadd(k, t, `${t}:${Math.random()}`).pexpire(k, windowMs).exec();
      return { allowed: true, remaining: limit - count - 1 };
    },
  };
}
