import crypto from 'node:crypto';

const env = process.env;
const int = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));
const bool = (v, d) => (v === undefined || v === '' ? d : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));

const LLM_PRESETS = {
  groq: { baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.1-8b-instant' },
  gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.0-flash' },
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1', model: 'meta-llama/llama-3.1-8b-instruct' },
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
};

export function loadConfig(overrides = {}) {
  const provider = (overrides.llmProvider ?? env.LLM_PROVIDER ?? '').toLowerCase();
  const preset = LLM_PRESETS[provider] || {};
  const cfg = {
    port: int(env.PORT, 8080),
    instanceId: env.INSTANCE_ID || `api-${crypto.randomBytes(3).toString('hex')}`,
    databaseUrl: env.DATABASE_URL || '',
    pgliteDir: env.PGLITE_DIR || './.data/pglite',
    redisUrl: env.REDIS_URL || '',
    jwtSecret: env.JWT_SECRET || 'dev-only-secret-change-me',
    jwtTtl: env.JWT_TTL || '7d',
    adminEmail: env.ADMIN_EMAIL || 'admin@krikbuzz.live',
    adminPassword: env.ADMIN_PASSWORD || 'admin12345',
    runSimulator: bool(env.RUN_SIMULATOR, true),
    ballIntervalMs: Math.min(3000, Math.max(200, int(env.BALL_INTERVAL_MS, 2000))),
    demoOvers: int(env.DEMO_OVERS, 5),
    keepGames: int(env.KEEP_GAMES, 20),
    chatLimit: int(env.CHAT_LIMIT, 5),
    chatWindowMs: int(env.CHAT_WINDOW_MS, 10_000),
    llm: {
      provider: provider || (env.LLM_BASE_URL ? 'custom' : 'none'),
      baseUrl: env.LLM_BASE_URL || preset.baseUrl || '',
      apiKey: env.LLM_API_KEY || '',
      model: env.LLM_MODEL || preset.model || '',
      timeoutMs: int(env.LLM_TIMEOUT_MS, 4000),
      maxCommentaryPerMinute: int(env.LLM_COMMENTARY_RPM, 25),
    },
    vapidSubject: env.VAPID_SUBJECT || 'mailto:admin@krikbuzz.live',
    clientDist: env.CLIENT_DIST || './client/dist',
    ...overrides,
  };
  cfg.llm.enabled = Boolean(cfg.llm.baseUrl && cfg.llm.apiKey && cfg.llm.model);
  if (process.env.NODE_ENV === 'production' && cfg.jwtSecret === 'dev-only-secret-change-me') {
    console.warn('[config] JWT_SECRET is not set; using an insecure development secret');
  }
  return cfg;
}
