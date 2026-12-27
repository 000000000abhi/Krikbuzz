import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLLM } from '../../server/ai/llm.js';

const cfg = { enabled: true, baseUrl: 'https://llm.example/v1/', apiKey: 'k', model: 'm', timeoutMs: 50, provider: 'test' };
const quiet = { warn() {} };
const okResponse = (content) => ({ ok: true, json: async () => ({ choices: [{ message: { content } }] }) });

test('sends an OpenAI-compatible request and parses JSON replies', async () => {
  let seen;
  const llm = createLLM(cfg, {
    log: quiet,
    fetchImpl: async (url, init) => { seen = { url, body: JSON.parse(init.body), auth: init.headers.authorization }; return okResponse('```json\n{"allowed": false}\n```'); },
  });
  const res = await llm.chatJson([{ role: 'user', content: 'hi' }]);
  assert.deepEqual(res, { allowed: false });
  assert.equal(seen.url, 'https://llm.example/v1/chat/completions');
  assert.equal(seen.auth, 'Bearer k');
  assert.equal(seen.body.model, 'm');
  assert.deepEqual(seen.body.response_format, { type: 'json_object' });
});

test('times out slow providers and opens the circuit after 3 failures', async () => {
  let calls = 0;
  const llm = createLLM(cfg, {
    log: quiet,
    fetchImpl: (_url, init) => {
      calls += 1;
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
    },
  });
  for (let i = 0; i < 3; i += 1) assert.equal(await llm.chat([{ role: 'user', content: 'x' }]), null);
  assert.equal(calls, 3);
  assert.equal(await llm.chat([{ role: 'user', content: 'x' }]), null);
  assert.equal(calls, 3, 'circuit is open: no 4th network call');
  assert.equal(llm.stats.skipped, 1);
});

test('disabled LLM never calls the network', async () => {
  const llm = createLLM({ ...cfg, enabled: false }, { fetchImpl: () => { throw new Error('should not be called'); } });
  assert.equal(await llm.chat([]), null);
});

test('a retired model is skipped: the client moves to the next one and retries at once', async () => {
  const seen = [];
  const llm = createLLM({ ...cfg, model: 'old-model', fallbackModels: ['new-model'] }, {
    log: quiet,
    fetchImpl: async (_url, init) => {
      const { model } = JSON.parse(init.body);
      seen.push(model);
      if (model === 'old-model') return { ok: false, status: 404, text: async () => '{"error":{"code":"model_not_found"}}' };
      return okResponse('fresh line');
    },
  });
  assert.equal(await llm.chat([{ role: 'user', content: 'x' }]), 'fresh line');
  assert.equal(await llm.chat([{ role: 'user', content: 'y' }]), 'fresh line');
  assert.deepEqual(seen, ['old-model', 'new-model', 'new-model'], 'switches once and stays on the working model');
  assert.equal(llm.model, 'new-model');
  assert.equal(llm.stats.failed, 0);
});

test('reasoning models get room to think; others keep the tight token budget', async () => {
  const { modelTweaks } = await import('../../server/ai/llm.js');
  assert.deepEqual(modelTweaks('openai/gpt-oss-20b', 60), { reasoning_effort: 'low', max_tokens: 400 });
  assert.deepEqual(modelTweaks('qwen/qwen3.8-27b', 60), { reasoning_effort: 'none', max_tokens: 60 });
  assert.deepEqual(modelTweaks('gpt-4o-mini', 60), { max_tokens: 60 });
});
