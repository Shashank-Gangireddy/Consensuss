'use strict';
// Regression coverage for two related bugs in analyzeClaim()'s rating
// post-processing:
//
//   1. A missing/non-numeric model rating used to silently default to a
//      fake "neutral" 5 (Math.round(Number(result.rating) || 5)) — a
//      plausible-looking but entirely made-up score. Now it must throw
//      instead, surfacing as an explicit "Rating failed" error state
//      rather than a fabricated result the user has no way to distinguish
//      from a real one.
//   2. Even when the deterministic MIN_COMMENTS_FOR_CLAIM_VERDICT floor
//      correctly forces verdict to "Insufficient Evidence", the numeric
//      rating was left in place — the UI (content.js/popup.js/dashboard.js)
//      could show "5/10 — Insufficient Evidence", which reads as a real
//      score even though there isn't one. That UI-layer suppression is
//      covered by the source-level checks below (background.js's own
//      contract is unchanged: it still returns a clamped numeric rating —
//      see the prompt-injection test suite for that guarantee — the fix is
//      entirely in what the UI displays for it).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loadBackground } = require('../helpers/load-background');

const ROOT = path.join(__dirname, '..', '..');
function readSource(file) {
  return fs.readFileSync(path.join(ROOT, file), 'utf8');
}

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

test('insufficient-evidence-rating-suppression: content.js badge rendering omits the numeric "N/10" prefix when verdict is Insufficient Evidence', () => {
  const src = readSource('content.js');
  const block = src.match(/\} else if \(state\.status === 'done' && state\.result\) \{[\s\S]*?\n    \} else if \(state\.status === 'error'\)/);
  assert.ok(block, 'the done-with-result badge rendering branch must exist');
  assert.match(block[0], /isInsufficient/, 'the badge renderer must special-case Insufficient Evidence');
  assert.match(block[0], /verdict === 'Insufficient Evidence'/, 'the special-case must be gated on verdict, not some other field');
});

test('insufficient-evidence-rating-suppression: popup.js hero rendering hides the numeric rating when verdict is Insufficient Evidence', () => {
  const src = readSource('popup.js');
  assert.match(src, /isInsufficient\s*=\s*r\.verdict\s*===\s*'Insufficient Evidence'/, 'popup.js must gate the rating-number display on verdict === Insufficient Evidence');
});

test('insufficient-evidence-rating-suppression: dashboard.js result-cell rendering omits the "N/10" badge when verdict is Insufficient Evidence', () => {
  const src = readSource('dashboard.js');
  assert.match(src, /isInsufficient\s*=\s*entry\.verdict\s*===\s*'Insufficient Evidence'/, 'dashboard.js must gate the rating badge on verdict === Insufficient Evidence');
});
