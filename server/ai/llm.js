// Minimal OpenAI-compatible chat client. Works with Groq, Gemini (OpenAI endpoint),
// OpenRouter, OpenAI, or any compatible gateway. Every call has a hard timeout and a
// circuit breaker, so a slow or failing provider can never stall the live feed.
//
// Free tiers are small (e.g. Groq: 100 requests/day per model), so the client is quota-aware:
//  - it reads the provider's x-ratelimit-* headers after every call and shares what it learns
//    with every other client using the same key (commentary, Ask, moderation, summaries);
//  - a client can be given a `reserve` (0..1): it won't spend the last part of a model's
//    daily allowance, which is kept for the clients with no reserve (moderation and Ask);
//  - when a model's allowance runs out (HTTP 429), it moves to the next model in the list,
//    because free tiers usually count each model separately;
//  - when a model is retired (404 / model_not_found), it moves on as well.

/** Per-model request tweaks for reasoning models, whose "thinking" eats the token budget. */
export function modelTweaks(model, maxTokens) {
  if (/gpt-oss/i.test(model)) return { reasoning_effort: 'low', max_tokens: Math.max(maxTokens, 400) };
  if (/qwen3/i.test(model)) return { reasoning_effort: 'none', max_tokens: maxTokens };
  return { max_tokens: maxTokens };
}

const isMissingModel = (status, text) => status === 404 || (status === 400 && /model_not_found|decommission|does not exist|not supported|no longer/i.test(text));

/** "2m59.56s", "1h2m3s", "7.66s", "120ms" or plain seconds -> milliseconds. */
export function parseDuration(v) {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
  let ms = 0;
  let matched = false;
  for (const [, n, unit] of s.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) {
    matched = true;
    ms += Number(n) * { h: 3_600_000, m: 60_000, s: 1000, ms: 1 }[unit];
  }
  return matched ? Math.round(ms) : null;
}

// Shared per (provider + key + model) quota state, so all clients on one key see one budget.
const QUOTAS = new Map();
export function quotaFor(cfg, model) {
  const key = `${cfg.baseUrl}|${cfg.apiKey}|${model}`;
  if (!QUOTAS.has(key)) QUOTAS.set(key, { model, limit: null, remaining: null, resetAt: 0, blockedUntil: 0 });
  return QUOTAS.get(key);
}
export function resetQuotas() {
  QUOTAS.clear();
}

function readHeaders(q, res, now) {
  const h = (k) => (typeof res.headers?.get === 'function' ? res.headers.get(k) : null);
  const limit = Number(h('x-ratelimit-limit-requests'));
  const remaining = Number(h('x-ratelimit-remaining-requests'));
  if (Number.isFinite(limit) && limit > 0) q.limit = limit;
  if (h('x-ratelimit-remaining-requests') !== null && Number.isFinite(remaining)) q.remaining = remaining;
  const reset = parseDuration(h('x-ratelimit-reset-requests'));
  if (reset !== null) q.resetAt = now + reset;
}

export function createLLM(cfg, { fetchImpl = globalThis.fetch, log = console, reserve = 0, now = () => Date.now() } = {}) {
  let failures = 0;
  let openUntil = 0;
  const models = [cfg.model, ...(cfg.fallbackModels || [])].filter((m, i, a) => m && a.indexOf(m) === i);
  const retired = new Set();
  const stats = { calls: 0, ok: 0, failed: 0, skipped: 0, budgetSkipped: 0, rateLimited: 0 };
  const client = { enabled: cfg.enabled, model: models[0], provider: cfg.provider, stats, reserve };

  /** True if this client may spend a request on `model` right now. */
  function affordable(model) {
    const q = quotaFor(cfg, model);
    const t = now();
    if (q.resetAt && t >= q.resetAt) { q.remaining = q.limit; q.resetAt = 0; } // window rolled over
    if (q.blockedUntil > t) return false;
    if (q.remaining === null || q.limit === null) return true; // provider doesn't report: allow
    return q.remaining - 1 >= Math.ceil(q.limit * reserve);
  }

  function pickModel() {
    return models.find((m) => !retired.has(m) && affordable(m)) || null;
  }

  async function request(messages, { json, maxTokens, temperature, signal }, tried = new Set()) {
    const model = pickModel();
    if (!model || tried.has(model)) return { skipped: true };
    tried.add(model);
    client.model = model;
    const body = { model, messages, temperature, ...modelTweaks(model, maxTokens) };
    if (json) body.response_format = { type: 'json_object' };
    const q = quotaFor(cfg, model);
    const res = await fetchImpl(`${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify(body),
      signal,
    });
    readHeaders(q, res, now());
    if (!res.ok) {
      const text = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
      if (isMissingModel(res.status, text)) {
        retired.add(model);
        log.warn?.(`[llm] model "${model}" unavailable (HTTP ${res.status}); trying the next one`);
        return request(messages, { json, maxTokens, temperature, signal }, tried);
      }
      if (res.status === 429) {
        stats.rateLimited += 1;
        const retry = parseDuration(res.headers?.get?.('retry-after')) ?? parseDuration(res.headers?.get?.('x-ratelimit-reset-requests'));
        const daily = q.remaining === 0 || /per day|RPD|daily/i.test(text);
        q.blockedUntil = now() + (retry ?? (daily ? 3_600_000 : 20_000));
        if (daily) q.remaining = 0;
        log.warn?.(`[llm] "${model}" rate-limited (${daily ? 'daily allowance used up' : 'per-minute'}); trying the next model`);
        return request(messages, { json, maxTokens, temperature, signal }, tried);
      }
      throw new Error(`LLM HTTP ${res.status}`);
    }
    if (q.remaining !== null && q.remaining > 0 && !res.headers?.get?.('x-ratelimit-remaining-requests')) q.remaining -= 1;
    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content;
    if (typeof text !== 'string' || !text.trim()) throw new Error('LLM returned no content');
    return { text: text.trim() };
  }

  async function chat(messages, { json = false, maxTokens = 200, temperature = 0.4, timeoutMs = cfg.timeoutMs } = {}) {
    if (!cfg.enabled) return null;
    if (now() < openUntil) {
      stats.skipped += 1;
      return null;
    }
    if (!pickModel()) {
      stats.budgetSkipped += 1; // keep the remaining allowance for higher-priority clients
      return null;
    }
    stats.calls += 1;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const out = await request(messages, { json, maxTokens, temperature, signal: ctrl.signal });
      if (out.skipped) {
        stats.budgetSkipped += 1;
        return null;
      }
      failures = 0;
      stats.ok += 1;
      return out.text;
    } catch (err) {
      stats.failed += 1;
      failures += 1;
      if (failures >= 3) {
        openUntil = now() + 30_000;
        failures = 0;
        log.warn?.(`[llm] circuit open for 30s after repeated failures: ${err.message}`);
      }
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function chatJson(messages, opts = {}) {
    const text = await chat(messages, { ...opts, json: true });
    if (!text) return null;
    try {
      return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ''));
    } catch {
      return null;
    }
  }

  /** Snapshot for /api/health/details. */
  function quota() {
    return models.map((m) => {
      const q = quotaFor(cfg, m);
      return { model: m, limit: q.limit, remaining: q.remaining, retired: retired.has(m), blockedForSec: q.blockedUntil > now() ? Math.round((q.blockedUntil - now()) / 1000) : 0 };
    });
  }

  return Object.assign(client, { chat, chatJson, quota });
}
