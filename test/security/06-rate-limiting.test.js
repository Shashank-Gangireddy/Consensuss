'use strict';
// Priority group 5 — API abuse / rate limiting.
// Exercises the REAL rate-limit functions from background.js. Every check
// (global window, per-video cooldown, Reddit query-failure cooldown, video
// id shape) runs read-only first; a slot is recorded only once all of them
// pass, and only on paths that actually make a paid provider call. State
// lives in chrome.storage.session so an MV3 worker restart doesn't reset it.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadBackground } = require('../helpers/load-background');

const EXT_ID = 'realextensionid00000000000000000';
const SETTINGS = { settings: { provider: 'openai', apiKey: 'sk-test-key', model: 'gpt-4o-mini' } };
const id = (i) => `video${String(i).padStart(6, '0')}`;

const DISTINCT_COMMENTS = [
  'The battery life on this thing is incredible honestly',
  'Screen quality left me pretty disappointed after a week',
  'Customer support answered my ticket within an hour',
  'Price feels way too high for what you actually get',
  'Setup process was smoother than I expected going in',
  'Camera performance in low light is genuinely impressive',
  'Software updates have been buggy since launch day',
  'Build quality feels premium compared to last generation',
  'Shipping took much longer than the estimate promised',
  'Overall I would recommend this to a close friend',
].map((text) => ({ text, likes: '1' }));

test('rate-limit-enforced-per-video: a second analysis call on the SAME video within the cooldown window is rejected', async () => {
  const { context } = loadBackground();
  await context.checkAnalysisCooldown('abcdefghijk');
  await assert.rejects(() => context.checkAnalysisCooldown('abcdefghijk'), /wait a few seconds/i);
});

test('rate-limit-enforced-per-video: two DIFFERENT videoIds are each allowed through independently', async () => {
  const { context } = loadBackground();
  await context.checkAnalysisCooldown('videoAAAAAA');
  await context.checkAnalysisCooldown('videoBBBBBB');
});

test('rate-limit-bypass-via-forged-id: rapid distinct videoIds still hit the GLOBAL sliding-window cap', async () => {
  const { context } = loadBackground();
  for (let i = 0; i < 12; i++) await context.checkAnalysisCooldown(id(i));
  await assert.rejects(() => context.checkAnalysisCooldown(id(12)), /too many analyses/i);
});

test('rate-limit-ordering: a call rejected by the per-video cooldown does NOT use up a global slot', async () => {
  const { context } = loadBackground();
  for (let i = 0; i < 11; i++) await context.checkAnalysisCooldown(id(i));
  await assert.rejects(() => context.checkAnalysisCooldown(id(0)), /wait a few seconds/i);
  await context.checkAnalysisCooldown(id(11)); // 12th real slot still free
  await assert.rejects(() => context.checkAnalysisCooldown(id(12)), /too many analyses/i);
});

test('rate-limit-ordering: a Reddit call rejected by the query-failure cooldown consumes neither a global slot nor the Reddit per-video cooldown', async () => {
  const { context } = loadBackground();
  for (let i = 0; i < 11; i++) await context.checkAnalysisCooldown(id(i));
  await context.recordRedditQueryFailure('sharedvid01');
  await assert.rejects(() => context.checkRedditCooldown('sharedvid01'), /search-query lookup failed/i);
  await context.clearRedditQueryFailure('sharedvid01');
  await context.checkRedditCooldown('sharedvid01'); // not blocked by the rejected attempt; takes the 12th slot
  await assert.rejects(() => context.checkAnalysisCooldown(id(20)), /too many analyses/i);
});

test('rate-limit-reddit-cooldown: reddit validation has its own cooldown namespace, independent of the analysis cooldown', async () => {
  const { context } = loadBackground();
  await context.checkAnalysisCooldown('sharedvid01');
  await context.checkRedditCooldown('sharedvid01');
  await assert.rejects(() => context.checkRedditCooldown('sharedvid01'), /wait a few seconds/i);
});

test('rate-limit-invalid-id: a missing or malformed videoId is rejected (not let through past the per-video guard) and consumes no slot', async () => {
  const { context } = loadBackground();
  for (const bad of [undefined, null, '', 'short', '__proto__', 'x'.repeat(12)]) {
    await assert.rejects(() => context.checkAnalysisCooldown(bad), /invalid video id/i, `videoId ${JSON.stringify(bad)}`);
    await assert.rejects(() => context.checkRedditCooldown(bad), /invalid video id/i, `videoId ${JSON.stringify(bad)}`);
  }
  for (let i = 0; i < 12; i++) await context.checkAnalysisCooldown(id(i));
});

test('rate-limit-persistence: the global window and per-video cooldown survive a service-worker restart', async () => {
  const first = loadBackground();
  for (let i = 0; i < 12; i++) await first.context.checkAnalysisCooldown(id(i));
  const restarted = loadBackground({ storageSession: first.storageSession });
  await assert.rejects(() => restarted.context.checkAnalysisCooldown(id(50)), /too many analyses/i);

  const a = loadBackground();
  await a.context.checkAnalysisCooldown('abcdefghijk');
  const b = loadBackground({ storageSession: a.storageSession });
  await assert.rejects(() => b.context.checkAnalysisCooldown('abcdefghijk'), /wait a few seconds/i);
});

test('rate-limit-concurrency: simultaneous calls cannot both pass the check before either records', async () => {
  const { context } = loadBackground();
  const same = await Promise.allSettled([context.checkAnalysisCooldown('abcdefghijk'), context.checkAnalysisCooldown('abcdefghijk')]);
  assert.equal(same.filter((r) => r.status === 'fulfilled').length, 1);

  const fresh = loadBackground();
  const many = await Promise.allSettled(Array.from({ length: 15 }, (_, i) => fresh.context.checkAnalysisCooldown(id(i))));
  assert.equal(many.filter((r) => r.status === 'fulfilled').length, 12);
});

test('rate-limit-below-floor: a low-comment analysis makes no LLM call and consumes no global slot or per-video cooldown', async () => {
  const bg = loadBackground({ extensionId: EXT_ID });
  await bg.storageLocal.set(SETTINGS);
  let fetched = false;
  bg.setFetch(async () => { fetched = true; throw new Error('no network expected'); });
  const msg = { type: 'ANALYZE_CLAIM', payload: { title: 'x', videoId: 'belowfloor1', comments: [] } };
  const r1 = await bg.sendMessage(msg, { id: EXT_ID });
  const r2 = await bg.sendMessage(msg, { id: EXT_ID });
  assert.equal(r1.ok, true, r1.error);
  assert.equal(r2.ok, true, 'a repeat below-floor analysis is free and must not hit the per-video cooldown');
  assert.equal(fetched, false);
  await bg.context.checkAnalysisCooldown('belowfloor1');
  for (let i = 0; i < 11; i++) await bg.context.checkAnalysisCooldown(id(i));
});

test('rate-limit-analyze-claim-end-to-end: two rapid paid ANALYZE_CLAIM messages for the same video — the second is rejected', async () => {
  const bg = loadBackground({ extensionId: EXT_ID });
  await bg.storageLocal.set(SETTINGS);
  let calls = 0;
  bg.setFetch(async () => { calls++; throw new Error('provider down'); });
  const msg = { type: 'ANALYZE_CLAIM', payload: { title: 'x', videoId: 'endtoendvi1', comments: DISTINCT_COMMENTS } };
  const [first, second] = await Promise.all([bg.sendMessage(msg, { id: EXT_ID }), bg.sendMessage(msg, { id: EXT_ID })]);
  const errors = [first.error, second.error];
  assert.equal(errors.filter((e) => /wait a few seconds/i.test(e)).length, 1, JSON.stringify(errors));
  assert.equal(errors.filter((e) => /provider down/i.test(e)).length, 1, JSON.stringify(errors));
  assert.equal(calls, 1, 'exactly one paid provider call');
});
