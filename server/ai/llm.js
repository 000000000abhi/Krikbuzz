// Minimal OpenAI-compatible chat client. Works with Groq, Gemini (OpenAI endpoint),
// OpenRouter, OpenAI, or any compatible gateway. Every call has a hard timeout and a
// circuit breaker, so a slow or failing provider can never stall the live feed.
//
// Providers retire models (Groq removed llama-3.1-8b-instant), so a list of models can be
// given: if the current one is reported missing or decommissioned, the client moves to the
// next one and retries straight away instead of failing for the rest of the deployment.

/** Per-model request tweaks for reasoning models, whose "thinking" eats the token budget. */
export function modelTweaks(model, maxTokens) {
  if (/gpt-oss/i.test(model)) return { reasoning_effort: 'low', max_tokens: Math.max(maxTokens, 400) };
  if (/qwen3/i.test(model)) return { reasoning_effort: 'none', max_tokens: maxTokens };
  return { max_tokens: maxTokens };
}

const isMissingModel = (status, text) => status === 404 || (status === 400 && /model_not_found|decommission|does not exist|not supported|no longer/i.test(text));

export function createLLM(cfg, { fetchImpl = globalThis.fetch, log = console } = {}) {
  let failures = 0;
  let openUntil = 0;
  const models = [cfg.model, ...(cfg.fallbackModels || [])].filter((m, i, a) => m && a.indexOf(m) === i);
  let modelIndex = 0;
  const stats = { calls: 0, ok: 0, failed: 0, skipped: 0 };
  const client = { enabled: cfg.enabled, model: models[0], provider: cfg.provider, stats };

  async function request(messages, { json, maxTokens, temperature, signal }) {
    const model = models[modelIndex];
    const body = { model, messages, temperature, ...modelTweaks(model, maxTokens) };
    if (json) body.response_format = { type: 'json_object' };
    const res = await fetchImpl(`${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const text = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
      if (isMissingModel(res.status, text) && modelIndex < models.length - 1) {
        modelIndex += 1;
        client.model = models[modelIndex];
        log.warn?.(`[llm] model "${model}" unavailable (HTTP ${res.status}); switching to "${client.model}"`);
        return request(messages, { json, maxTokens, temperature, signal });
      }
      throw new Error(`LLM HTTP ${res.status}`);
    }
    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content;
    if (typeof text !== 'string' || !text.trim()) throw new Error('LLM returned no content');
    return text.trim();
  }

  async function chat(messages, { json = false, maxTokens = 200, temperature = 0.4, timeoutMs = cfg.timeoutMs } = {}) {
    if (!cfg.enabled) return null;
    if (Date.now() < openUntil) {
      stats.skipped += 1;
      return null;
    }
    stats.calls += 1;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const text = await request(messages, { json, maxTokens, temperature, signal: ctrl.signal });
      failures = 0;
      stats.ok += 1;
      return text;
    } catch (err) {
      stats.failed += 1;
      failures += 1;
      if (failures >= 3) {
        openUntil = Date.now() + 30_000;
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

  return Object.assign(client, { chat, chatJson });
}
