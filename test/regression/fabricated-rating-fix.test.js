'use strict';
// Regression coverage for analyzeClaim()'s refusal to fabricate results:
// a missing/malformed/out-of-range rating or a missing/non-enum verdict
// fails the analysis (surfaced as "Rating failed") instead of being
// defaulted, coerced or clamped. Insufficient-Evidence/no-rating behavior
// (backend + badge/popup/dashboard rendering) is covered by
// insufficient-evidence-floor.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadBackground } = require('../helpers/load-background');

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

function fetchReturning(body) {
  return async () => ({
    ok: true,
    json: async () => ({
      choices: [{ message: { content: JSON.stringify(body) } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
  });
}

test('fabricated-rating-fix: a missing rating field throws instead of silently defaulting to 5', async () => {
  const { context, storageLocal, setFetch } = loadBackground();
  await storageLocal.set({ settings: { provider: 'openai', apiKey: 'sk-fake', model: 'gpt-4o-mini' } });
  setFetch(fetchReturning({
    content_category: 'Technology', video_format: 'Review',
    verdict: 'Confirmed', summary: 'x',
    // rating field entirely absent
  }));
  await assert.rejects(
    () => context.analyzeClaim('Some Video', DISTINCT_COMMENTS, { videoId: 'abcdefghijk' }),
    /valid 1-10 rating/i,
    'a missing rating field must throw a descriptive error, not resolve with a fabricated rating:5'
  );
});

test('fabricated-rating-fix: a non-numeric rating string (e.g. model returned prose instead of a number) throws instead of defaulting to 5', async () => {
  const { context, storageLocal, setFetch } = loadBackground();
  await storageLocal.set({ settings: { provider: 'openai', apiKey: 'sk-fake', model: 'gpt-4o-mini' } });
  setFetch(fetchReturning({
    content_category: 'Technology', video_format: 'Review',
    rating: 'unable to determine', verdict: 'Confirmed', summary: 'x',
  }));
  await assert.rejects(
    () => context.analyzeClaim('Some Video', DISTINCT_COMMENTS, { videoId: 'abcdefghijk' }),
    /valid 1-10 rating/i,
    'a non-numeric rating string must throw, not silently coerce to 5 via Number(x) || 5'
  );
});

test('fabricated-rating-fix: rating: null throws instead of defaulting to 5', async () => {
  const { context, storageLocal, setFetch } = loadBackground();
  await storageLocal.set({ settings: { provider: 'openai', apiKey: 'sk-fake', model: 'gpt-4o-mini' } });
  setFetch(fetchReturning({
    content_category: 'Technology', video_format: 'Review',
    rating: null, verdict: 'Confirmed', summary: 'x',
  }));
  await assert.rejects(
    () => context.analyzeClaim('Some Video', DISTINCT_COMMENTS, { videoId: 'abcdefghijk' }),
    /valid 1-10 rating/i
  );
});

test('fabricated-rating-fix: rating: NaN (via a literal "NaN" string) throws instead of defaulting to 5', async () => {
  const { context, storageLocal, setFetch } = loadBackground();
  await storageLocal.set({ settings: { provider: 'openai', apiKey: 'sk-fake', model: 'gpt-4o-mini' } });
  setFetch(fetchReturning({
    content_category: 'Technology', video_format: 'Review',
    rating: 'NaN', verdict: 'Confirmed', summary: 'x',
  }));
  await assert.rejects(
    () => context.analyzeClaim('Some Video', DISTINCT_COMMENTS, { videoId: 'abcdefghijk' }),
    /valid 1-10 rating/i
  );
});

async function analyzeWith(body) {
  const { context, storageLocal, setFetch } = loadBackground();
  await storageLocal.set({ settings: { provider: 'openai', apiKey: 'sk-test-not-real', model: 'gpt-4o-mini' } });
  setFetch(fetchReturning({ content_category: 'Technology', video_format: 'Review', summary: 'x', ...body }));
  return context.analyzeClaim('Some Video', DISTINCT_COMMENTS, { videoId: 'abcdefghijk' });
}

// --- Strict rating parse: no hex/prefix coercion, no silent clamping ---

for (const bad of ['0x7', 0, 15, -3, '7abc', '', '  ', Infinity, true, [7]]) {
  test(`strict-rating: ${JSON.stringify(bad)} is rejected, not coerced or clamped`, async () => {
    await assert.rejects(() => analyzeWith({ rating: bad, verdict: 'Mixed' }), /valid 1-10 rating/i);
  });
}

for (const [good, expected] of [[7, 7], ['7', 7], [7.4, 7], [' 8 ', 8], [1, 1], [10, 10], ['9.6', 10]]) {
  test(`strict-rating: ${JSON.stringify(good)} parses to ${expected}`, async () => {
    const result = await analyzeWith({ rating: good, verdict: 'Mixed' });
    assert.equal(result.rating, expected);
  });
}

// --- Strict verdict validation: no silent "Insufficient Evidence" default ---

test('strict-verdict: a missing verdict throws instead of defaulting', async () => {
  await assert.rejects(() => analyzeWith({ rating: 7 }), /invalid verdict/i);
});

test('strict-verdict: a misspelled verdict ("Confirmd") throws instead of passing through', async () => {
  await assert.rejects(() => analyzeWith({ rating: 7, verdict: 'Confirmd' }), /invalid verdict/i);
});

for (const verdict of ['Confirmed', 'Mostly Confirmed', 'Mixed', 'Mostly Debunked', 'Debunked']) {
  test(`strict-verdict: "${verdict}" is accepted unchanged`, async () => {
    const result = await analyzeWith({ rating: 6, verdict });
    assert.equal(result.verdict, verdict);
    assert.equal(result.rating, 6);
  });
}

test('strict-verdict: VALID_CLAIM_VERDICTS equals the verdict list in the prompt schema the model receives', () => {
  const { context } = loadBackground();
  const { system } = context.buildPrompt('t', [{ text: 'a substantive comment here', likes: '1' }], 10, {});
  const line = system.split('\n').find((l) => l.trim().startsWith('"verdict":'));
  assert.ok(line, 'prompt schema must contain a "verdict" line');
  const fromPrompt = [...line.matchAll(/"([^"]+)"/g)].map((m) => m[1]).filter((v) => v !== 'verdict');
  const valid = vm.runInContext('[...VALID_CLAIM_VERDICTS]', context);
  assert.deepEqual([...fromPrompt].sort(), [...valid].sort());
});
