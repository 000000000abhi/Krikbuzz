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

// ---------------- quota awareness ----------------
const { parseDuration, resetQuotas } = await import('../../server/ai/llm.js');
const { createCommentator } = await import('../../server/ai/commentary.js');
const { freshInnings, nextBall } = await import('../../server/simulator.js');

function headers(map) {
  return { get: (k) => (k in map ? String(map[k]) : null) };
}

test('parses provider reset durations', () => {
  assert.equal(parseDuration('2m59.56s'), 179_560);
  assert.equal(parseDuration('1h2m3s'), 3_723_000);
  assert.equal(parseDuration('120ms'), 120);
  assert.equal(parseDuration('7'), 7000);
  assert.equal(parseDuration(null), null);
});

test('commentary leaves the reserved share of a daily allowance to moderation and Ask', async () => {
  resetQuotas();
  let remaining = 100;
  const fetchImpl = async () => {
    remaining -= 1;
    return { ok: true, headers: headers({ 'x-ratelimit-limit-requests': 100, 'x-ratelimit-remaining-requests': remaining }), json: async () => ({ choices: [{ message: { content: 'ok' } }] }) };
  };
  const qcfg = { ...cfg, apiKey: 'quota-key', model: 'm1' };
  const commentary = createLLM(qcfg, { fetchImpl, log: quiet, reserve: 0.5 });
  const moderation = createLLM(qcfg, { fetchImpl, log: quiet });
  let made = 0;
  for (let i = 0; i < 100; i += 1) if (await commentary.chat([])) made += 1;
  assert.equal(made, 50, 'commentary stops at the reserve');
  assert.ok(commentary.stats.budgetSkipped > 0);
  assert.equal(await moderation.chat([]), 'ok', 'moderation can still use the reserved half');
});

test('a used-up daily allowance (429) moves to the next model, shared by every client on the key', async () => {
  resetQuotas();
  const seen = [];
  const fetchImpl = async (_u, init) => {
    const { model } = JSON.parse(init.body);
    seen.push(model);
    if (model === 'm1') return { ok: false, status: 429, headers: headers({ 'x-ratelimit-remaining-requests': 0, 'retry-after': 3600 }), text: async () => 'Rate limit reached for requests per day (RPD)' };
    return { ok: true, headers: headers({}), json: async () => ({ choices: [{ message: { content: 'from m2' } }] }) };
  };
  const qcfg = { ...cfg, apiKey: 'quota-key-2', model: 'm1', fallbackModels: ['m2'] };
  const a = createLLM(qcfg, { fetchImpl, log: quiet });
  const b = createLLM(qcfg, { fetchImpl, log: quiet });
  assert.equal(await a.chat([]), 'from m2');
  assert.equal(await b.chat([]), 'from m2');
  assert.deepEqual(seen, ['m1', 'm2', 'm2'], 'the second client skips the exhausted model without retrying it');
  assert.equal(a.stats.failed, 0);
});

test('on a small daily quota, commentary is written once per over, grounded line by line', async () => {
  const match = { id: 'demo', teamA: 'Mumbai Monsoons', teamB: 'Chennai Cyclones', maxOvers: 5 };
  const st = freshInnings(match, { game: 1, innings: 1, inningsOfGame: 1 });
  const balls = [0, 1, 4, 0, 6, 1].map((runs, i) => nextBall(st, i + 1, { forced: { kind: 'run', runs } }));
  let calls = 0;
  const llm = {
    enabled: true,
    quota: () => [{ model: 'm', limit: 100, retired: false }],
    chatJson: async (messages) => {
      calls += 1;
      const deliveries = JSON.parse(messages[1].content);
      return { lines: deliveries.map((d) => ({ seq: d.seq, text: d.seq === 3 ? `${d.batter} hits it 99 metres!` : `${d.bowler} to ${d.batter}, ${d.scoreAfterBall}.` })) };
    },
  };
  const c = createCommentator({ llm, mode: 'auto', log: quiet });
  assert.equal(c.mode(), 'over');
  const out = [];
  for (const b of balls) out.push(...(await c.handle(b)));
  assert.equal(calls, 1, 'one LLM call for the whole over');
  assert.deepEqual(out.map((o) => o.seq), [1, 2, 4, 5, 6], 'the invented "99 metres" line is dropped');
});
