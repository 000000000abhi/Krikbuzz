import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localModeration, createMemoryLimiter, createModerator } from '../../server/chat.js';

test('local filter blocks abuse in English, Hindi, leetspeak and spaced letters', () => {
  for (const t of ['you are a fucking idiot', 'F U C K this bowler', 'sh1t batting', 'chutiya umpire', 'bhenchod kya khel raha', 'teri maa ki', 'go kill yourself', 'abe bsdk', 'what a b!tch']) {
    assert.ok(localModeration(t), `should block: ${t}`);
  }
});

test('local filter does not block normal banter', () => {
  for (const t of ['What a shot! Six over long on', 'Who reads the pitch better?', 'They plunder runs in the death overs', 'Grandiose cover drive', 'bowler ko chod do yaar', 'Dhoni-style finish please', 'This bowler is useless lol']) {
    assert.equal(localModeration(t), null, `should allow: ${t}`);
  }
});

test('links are blocked as spam', () => {
  assert.ok(localModeration('free tickets at https://scam.example'));
});

test('AI moderator blocks what the model flags and fails open on provider errors', async () => {
  const blocking = createModerator({ llm: { enabled: true, chatJson: async () => ({ allowed: false, category: 'harassment' }) }, log: { info() {} } });
  assert.deepEqual(await blocking.check('you should be ashamed, everyone hates you'), { allowed: false, reason: 'harassment', stage: 'ai' });
  const down = createModerator({ llm: { enabled: true, chatJson: async () => null }, log: { info() {} } });
  assert.equal((await down.check('great over')).allowed, true);
  assert.equal((await down.check('fuck off')).allowed, false, 'local filter still applies when the LLM is down');
});

test('rate limiter allows 5 per 10 seconds per user (sliding window)', async () => {
  let now = 0;
  const rl = createMemoryLimiter({ limit: 5, windowMs: 10_000, now: () => now });
  for (let i = 0; i < 5; i += 1) assert.equal((await rl.hit('u1')).allowed, true);
  const blocked = await rl.hit('u1');
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterMs, 10_000);
  assert.equal((await rl.hit('u2')).allowed, true, 'limits are per user');
  now = 9_999;
  assert.equal((await rl.hit('u1')).allowed, false);
  now = 10_000;
  assert.equal((await rl.hit('u1')).allowed, true);
});
