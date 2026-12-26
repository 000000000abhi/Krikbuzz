// Minimal OpenAI-compatible chat client. Works with Groq, Gemini (OpenAI endpoint),
// OpenRouter, OpenAI, or any compatible gateway. Every call has a hard timeout and a
// circuit breaker, so a slow or failing provider can never stall the live feed.

export function createLLM(cfg, { fetchImpl = globalThis.fetch, log = console } = {}) {
  let failures = 0;
  let openUntil = 0;
  const stats = { calls: 0, ok: 0, failed: 0, skipped: 0 };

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
      const body = { model: cfg.model, messages, max_tokens: maxTokens, temperature };
      if (json) body.response_format = { type: 'json_object' };
      const res = await fetchImpl(`${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
      const data = await res.json();
      const text = data?.choices?.[0]?.message?.content;
      if (typeof text !== 'string') throw new Error('LLM returned no content');
      failures = 0;
      stats.ok += 1;
      return text.trim();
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

  return { enabled: cfg.enabled, model: cfg.model, provider: cfg.provider, chat, chatJson, stats };
}
