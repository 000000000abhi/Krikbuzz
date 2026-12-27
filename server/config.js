import crypto from 'node:crypto';

const int = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));
const bool = (v, d) => (v === undefined || v === '' ? d : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));

const LLM_PRESETS = {
  // First model is the default; the rest are automatic fallbacks if a model is retired.
  groq: { baseUrl: 'https://api.groq.com/openai/v1', model: 'qwen/qwen3.8-27b', fallbacks: ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'llama-3.3-70b-versatile', 'llama-3.1-8b-instant'] },
  gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash', fallbacks: ['gemini-2.0-flash'] },
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-oss-20b', fallbacks: ['meta-llama/llama-3.3-70b-instruct'] },
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', fallbacks: [] },
};

// Values that appear in this public repo and therefore must never protect a real deployment.
export const PUBLIC_JWT_SECRETS = new Set(['dev-only-secret-change-me', 'change-me', 'change-me-in-production', 'secret']);
export const PUBLIC_ADMIN_PASSWORDS = new Set(['admin12345', 'change-me', 'password', 'admin']);
export const MAX_BALL_INTERVAL_MS = 2500; // the brief requires a ball at least every 3 s; leave headroom for I/O

export function loadConfig(overrides = {}, { log = console, production = process.env.NODE_ENV === 'production' } = {}) {
  const env = process.env; // read on every call, never cached at import time
  const provider = (overrides.llmProvider ?? env.LLM_PROVIDER ?? '').toLowerCase();
  const preset = LLM_PRESETS[provider] || {};
  const cfg = {
    production,
    port: int(env.PORT, 8080),
    instanceId: env.INSTANCE_ID || `api-${crypto.randomBytes(3).toString('hex')}`,
    databaseUrl: env.DATABASE_URL || '',
    dbPoolMax: int(env.DB_POOL_MAX, 5),
    // Free hosts (Render free) sleep after ~15 min without inbound traffic, which would stop the
    // always-live demo. Pinging our own public URL keeps it awake. Render sets RENDER_EXTERNAL_URL.
    keepAliveUrl: env.KEEP_ALIVE_URL || env.RENDER_EXTERNAL_URL || '',
    keepAliveMs: int(env.KEEP_ALIVE_MS, 10 * 60_000),
    pgliteDir: env.PGLITE_DIR || './.data/pglite',
    redisUrl: env.REDIS_URL || '',
    jwtSecret: env.JWT_SECRET || 'dev-only-secret-change-me',
    jwtTtl: env.JWT_TTL || '7d',
    adminEmail: env.ADMIN_EMAIL || 'admin@krikbuzz.live',
    adminPassword: env.ADMIN_PASSWORD || 'admin12345',
    runSimulator: bool(env.RUN_SIMULATOR, true),
    ballIntervalMs: Math.min(MAX_BALL_INTERVAL_MS, Math.max(200, int(env.BALL_INTERVAL_MS, 2000))),
    demoOvers: int(env.DEMO_OVERS, 5),
    keepGames: int(env.KEEP_GAMES, 20),
    demoMaxPauseMs: int(env.DEMO_MAX_PAUSE_MS, 5 * 60_000),
    trustProxy: env.TRUST_PROXY === undefined || env.TRUST_PROXY === '' ? 1 : /^\d+$/.test(env.TRUST_PROXY) ? Number(env.TRUST_PROXY) : env.TRUST_PROXY,
    chatLimit: int(env.CHAT_LIMIT, 5),
    chatWindowMs: int(env.CHAT_WINDOW_MS, 10_000),
    llm: {
      provider: provider || (env.LLM_BASE_URL ? 'custom' : 'none'),
      baseUrl: env.LLM_BASE_URL || preset.baseUrl || '',
      apiKey: env.LLM_API_KEY || '',
      model: env.LLM_MODEL || preset.model || '',
      fallbackModels: preset.fallbacks || [],
      timeoutMs: int(env.LLM_TIMEOUT_MS, 4000),
      commentaryMode: ['ball', 'over', 'auto'].includes(env.LLM_COMMENTARY_MODE) ? env.LLM_COMMENTARY_MODE : 'auto',
      // Commentary may use only the part of a model's daily allowance above this fraction;
      // the rest is kept for moderation and Ask. 0 when commentary has its own key (below).
      commentaryReserve: env.LLM_COMMENTARY_RESERVE ? Number(env.LLM_COMMENTARY_RESERVE) : null,
      // Set below after we know whether commentary has its own key.
      maxCommentaryPerMinute: env.LLM_COMMENTARY_RPM ? int(env.LLM_COMMENTARY_RPM, 20) : null,
    },
    vapidSubject: env.VAPID_SUBJECT || 'mailto:admin@krikbuzz.live',
    clientDist: env.CLIENT_DIST || './client/dist',
    ...overrides,
  };
  cfg.llm.enabled = Boolean(cfg.llm.baseUrl && cfg.llm.apiKey && cfg.llm.model);
  // Commentary is by far the heaviest LLM user (one call per ball), so it can use its own
  // provider/key and never eats the quota that chat moderation and Ask depend on.
  const cProvider = (env.LLM_COMMENTARY_PROVIDER || '').toLowerCase();
  const cPreset = LLM_PRESETS[cProvider] || {};
  cfg.llmCommentary = cfg.llmCommentary || {
    ...cfg.llm,
    provider: cProvider || cfg.llm.provider,
    baseUrl: env.LLM_COMMENTARY_BASE_URL || cPreset.baseUrl || cfg.llm.baseUrl,
    apiKey: env.LLM_COMMENTARY_API_KEY || cfg.llm.apiKey,
    model: env.LLM_COMMENTARY_MODEL || cPreset.model || cfg.llm.model,
    fallbackModels: cPreset.fallbacks || cfg.llm.fallbackModels || [],
  };
  cfg.llmCommentary.enabled = Boolean(cfg.llmCommentary.baseUrl && cfg.llmCommentary.apiKey && cfg.llmCommentary.model);
  if (cfg.llm.maxCommentaryPerMinute == null) {
    // With its own key commentary can cover every ball (30/min at 2 s). Sharing one key, it is
    // held to 20/min so moderation and Ask keep headroom on a typical 30 req/min free tier.
    const ownKey = cfg.llmCommentary.apiKey && cfg.llmCommentary.apiKey !== cfg.llm.apiKey;
    cfg.llm.maxCommentaryPerMinute = ownKey ? 30 : 20;
  }
  if (cfg.llm.commentaryReserve == null) {
    const ownKey = cfg.llmCommentary.apiKey && cfg.llmCommentary.apiKey !== cfg.llm.apiKey;
    cfg.llm.commentaryReserve = ownKey ? 0 : 0.5;
  }
  cfg.ballIntervalMs = Math.min(MAX_BALL_INTERVAL_MS, Math.max(50, cfg.ballIntervalMs));

  if (cfg.production) {
    if (PUBLIC_JWT_SECRETS.has(cfg.jwtSecret) || cfg.jwtSecret.length < 16) {
      // Anyone could forge an admin token with a secret published in this repo.
      throw new Error('JWT_SECRET must be set to a private value of at least 16 characters in production');
    }
    if (PUBLIC_ADMIN_PASSWORDS.has(cfg.adminPassword) || cfg.adminPassword.length < 10) {
      // Never run production with the README's password or a trivially weak one. A random one
      // keeps the site up; auth.ensureAdmin prints it (only when no admin exists yet).
      cfg.adminPassword = crypto.randomBytes(12).toString('base64url');
      cfg.adminPasswordGenerated = true;
    }
    if (!cfg.databaseUrl) {
      log.warn('[config] DATABASE_URL is not set: using embedded PGlite on local disk. Data is lost if this host has an ephemeral filesystem.');
    }
  }
  return cfg;
}
