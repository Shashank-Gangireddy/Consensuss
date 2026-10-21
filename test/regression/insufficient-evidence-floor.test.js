'use strict';
// "Insufficient Evidence" means no rating, decided in one place
// (background.js analyzeClaim). Below MIN_COMMENTS_FOR_CLAIM_VERDICT the
// provider is never called: the result carries a rotating quirky summary,
// rating null, zero token/cost. Above the floor, a model-returned
// Insufficient Evidence verdict also nulls the rating and skips guidance
// penalties. The UI (badge, popup, dashboard) renders no "N/10" for it.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadBackground } = require('../helpers/load-background');
const { loadPopup } = require('../helpers/load-popup');
const { loadDashboard } = require('../helpers/load-dashboard');
const { loadContent, vid } = require('../helpers/load-content');

const SETTINGS = { provider: 'openai', apiKey: 'sk-test-not-real', model: 'gpt-4o-mini' };

const EXPECTED_QUIPS = [
  "Gang, atp just watch it through lmfao",
  "Comment section's a ghost town. You're the focus group now.",
  "Nobody's said anything yet. Go in blind and report back.",
  "Not enough tea in the comments to spill. Watch it yourself.",
  "The jury's still in the parking lot. Your call on this one.",
  "We'd rate it, but the comments said basically nothing. Literally.",
  "Too quiet in here. Watch it and drop the first real take.",
  "Comments emptier than a group chat on a Monday morning.",
  "No crowd, no verdict. Trust your gut on this one, chief.",
  "Zero lore in the comments. You're going in raw.",
];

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

async function setup(extra = {}) {
  const bg = loadBackground();
  await bg.storageLocal.set({ settings: SETTINGS, ...extra });
  let fetchCalls = 0;
  bg.setFetch(async () => { fetchCalls++; throw new Error('provider must not be called below the floor'); });
  return { ...bg, fetchCalls: () => fetchCalls };
}

test('insufficient-floor: quip list is exactly the 10 user-approved messages', () => {
  const { context } = loadBackground();
  assert.deepEqual([...vm.runInContext('QUIRKY_LOW_COMMENT_MESSAGES', context)], EXPECTED_QUIPS);
});

test('insufficient-floor: 5 usable comments -> no provider call, rating null, quip summary, zero cost, logged and cached', async () => {
  const { context, storageLocal, fetchCalls } = await setup();
  const result = await context.analyzeClaim('Some Video', DISTINCT_COMMENTS.slice(0, 5), { videoId: 'abcdefghijk' });

  assert.equal(fetchCalls(), 0, 'no paid LLM call below the floor');
  assert.equal(result.verdict, 'Insufficient Evidence');
  assert.equal(result.rating, null);
  assert.equal(result.summary, EXPECTED_QUIPS[0]);
  assert.equal(result.low_comment_count, 5);
  assert.equal(result.supporting_points.length, 0);
  assert.equal(result.contradicting_points.length, 0);
  assert.equal(result.top_recommendation, null);
  assert.equal(result.guidance_enforcement, null);
  assert.equal(result.estCostUSD, 0);
  assert.deepEqual({ ...result.tokenUsage }, { promptTokens: 0, completionTokens: 0, totalTokens: 0 });
  assert.equal(result.commentsAnalyzed, 5);
  assert.ok(result.logId);

  const { history, analysisCache, quirkIndex } = storageLocal._dump();
  assert.equal(history.length, 1);
  const entry = history[0];
  assert.equal(entry.id, result.logId);
  assert.equal(entry.rating, null);
  assert.equal(entry.verdict, 'Insufficient Evidence');
  assert.equal(entry.summary, EXPECTED_QUIPS[0]);
  assert.equal(entry.totalTokens, 0);
  assert.equal(entry.estCostUSD, 0);
  assert.equal(entry.commentsAnalyzed, 5);
  assert.equal(entry.lowCommentCount, 5);
  assert.equal(analysisCache.abcdefghijk.result.summary, EXPECTED_QUIPS[0]);
  assert.equal(quirkIndex, 1);
});

test('insufficient-floor: consecutive low-comment videos cycle through the quips and wrap around', async () => {
  const { context, storageLocal } = await setup({ quirkIndex: 8 });
  const ids = ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc'];
  const summaries = [];
  for (const id of ids) {
    summaries.push((await context.analyzeClaim('t', DISTINCT_COMMENTS.slice(0, 2), { videoId: id })).summary);
  }
  assert.deepEqual(summaries, [EXPECTED_QUIPS[8], EXPECTED_QUIPS[9], EXPECTED_QUIPS[0]]);
  assert.equal(storageLocal._dump().quirkIndex, 1);
});

test('insufficient-floor: concurrent quip picks are serialized (different messages, index advances by 2)', async () => {
  const { context, storageLocal } = await setup({ quirkIndex: 3 });
  const [a, b] = await Promise.all([context.nextQuirkyLowCommentMessage(), context.nextQuirkyLowCommentMessage()]);
  assert.notEqual(a, b);
  assert.deepEqual([a, b].sort(), [EXPECTED_QUIPS[3], EXPECTED_QUIPS[4]].sort());
  assert.equal(storageLocal._dump().quirkIndex, 5);
});

test('insufficient-floor: a failed quip storage read does not wedge later picks', async () => {
  const { context, chrome, storageLocal } = await setup({ quirkIndex: 0 });
  const realGet = chrome.storage.local.get;
  chrome.storage.local.get = async () => { throw new Error('storage down'); };
  await assert.rejects(context.nextQuirkyLowCommentMessage(), /storage down/);
  chrome.storage.local.get = realGet;
  assert.equal(await context.nextQuirkyLowCommentMessage(), EXPECTED_QUIPS[0]);
  assert.equal(storageLocal._dump().quirkIndex, 1);
});

// REDO_WITH_NOTE below the floor: the rating call is skipped, but the
// correction is not dropped. Guidance distillation only needs the title,
// the cached prior result and the note (not the model's analysis), so it
// still runs, as a paid call that goes through the rate limiter.
function distillFetch(bg, rule = 'Treat sponsored segments as undisclosed shilling only when commenters say so') {
  const calls = [];
  bg.setFetch(async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push(body);
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: JSON.stringify({ applicable: true, rule, scope: 'global', severity: 'normal' }) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    };
  });
  return calls;
}

test('insufficient-floor: a redo note below the floor is still distilled into guidance (one paid call, no rating call)', async () => {
  const bg = loadBackground();
  await bg.storageLocal.set({ settings: SETTINGS });
  const calls = distillFetch(bg);
  const result = await bg.context.analyzeClaim('t', DISTINCT_COMMENTS.slice(0, 3), { videoId: 'abcdefghijk', userNote: 'The creator was paid for this', redoOfId: 'x' });

  assert.equal(calls.length, 1, 'exactly one provider call: the distillation');
  assert.match(calls[0].messages[0].content, /GENERALIZED standing rule/, 'the one call is the distillation prompt');
  assert.match(calls[0].messages[1].content, /The creator was paid for this/);
  assert.equal(result.rating, null);
  assert.equal(result.verdict, 'Insufficient Evidence');
  assert.equal(result.low_comment_count, 3);
  assert.equal(result.note_not_applied, undefined);
  assert.ok(result.newGuidanceRule, 'a rule was learned from the note');
  const { learnedGuidance, history } = bg.storageLocal._dump();
  assert.equal(learnedGuidance.length, 1);
  assert.equal(learnedGuidance[0].sourceNote, 'The creator was paid for this');
  assert.equal(history[0].newGuidanceRuleId, result.newGuidanceRule.id);
  assert.equal(history[0].note, 'The creator was paid for this');
  const rate = bg.storageSession._dump().rateLimitState;
  assert.ok(rate.analysis.abcdefghijk, 'distillation consumed a rate-limit slot');
  assert.equal(rate.global.length, 1);
});

test('insufficient-floor: below-floor distillation is blocked by the rate limiter like any paid call', async () => {
  const bg = loadBackground();
  await bg.storageLocal.set({ settings: SETTINGS });
  const calls = distillFetch(bg);
  const meta = { videoId: 'abcdefghijk', userNote: 'note one', redoOfId: 'x' };
  await bg.context.analyzeClaim('t', DISTINCT_COMMENTS.slice(0, 3), meta);
  await assert.rejects(bg.context.analyzeClaim('t', DISTINCT_COMMENTS.slice(0, 3), { ...meta, userNote: 'note two' }), /wait|cooldown|too many|seconds/i);
  assert.equal(calls.length, 1, 'second distillation never reached the provider');
});

test('insufficient-floor: a whitespace-only note below the floor makes no paid call', async () => {
  const { context, fetchCalls } = await setup();
  const result = await context.analyzeClaim('t', DISTINCT_COMMENTS.slice(0, 3), { videoId: 'abcdefghijk', userNote: '   ' });
  assert.equal(fetchCalls(), 0);
  assert.equal(result.newGuidanceRule, null);
});

test('insufficient-floor: zero comments also short-circuits (no provider call)', async () => {
  const { context, fetchCalls } = await setup();
  const result = await context.analyzeClaim('t', [], { videoId: 'abcdefghijk' });
  assert.equal(fetchCalls(), 0);
  assert.equal(result.rating, null);
  assert.equal(result.low_comment_count, 0);
});

test('insufficient-floor: above the floor, a model "Insufficient Evidence" verdict nulls the rating and skips guidance penalties', async () => {
  const { context, storageLocal, setFetch } = loadBackground();
  await storageLocal.set({
    settings: SETTINGS,
    learnedGuidance: [{ id: 'r1', rule: 'Be skeptical of unverified sourcing claims', scope: 'global', severity: 'normal', active: true, createdAt: 1, timesApplied: 0 }],
  });
  setFetch(async () => ({
    ok: true,
    json: async () => ({
      choices: [{ message: { content: JSON.stringify({
        rating: 6, verdict: 'Insufficient Evidence', video_format: 'Review',
        summary: 'Comments broadly agree, though several flag unverified sourcing claims as a concern.',
      }) } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
  }));
  const result = await context.analyzeClaim('Some Video', DISTINCT_COMMENTS, { videoId: 'abcdefghijk' });
  assert.equal(result.rating, null);
  assert.equal(result.verdict, 'Insufficient Evidence');
  assert.equal(result.guidance_enforcement, null);
  assert.equal(result.low_comment_count, undefined, 'model-decided IE is not a low-comment short-circuit');
  assert.equal(storageLocal._dump().history[0].rating, null);
});

// --- UI ---

function doneState(result) {
  return { status: 'done', videoId: 'abcdefghijk', title: 't', comments: [], result };
}

test('insufficient-floor: popup shows the quip as the summary plus "Only N usable comments" and no N/10', async () => {
  const { window, document } = await loadPopup();
  window.renderState(doneState({ rating: null, verdict: 'Insufficient Evidence', summary: EXPECTED_QUIPS[3], low_comment_count: 4, supporting_points: [], contradicting_points: [] }));
  assert.equal(document.getElementById('summary').textContent, EXPECTED_QUIPS[3]);
  const line = document.getElementById('lowCommentLine');
  assert.equal(line.classList.contains('hidden'), false);
  assert.equal(line.textContent, 'Only 4 usable comments — too few to judge.');
  assert.equal(document.querySelector('#ratingHero .rating-num-group').classList.contains('hidden'), true);
  assert.equal(document.getElementById('ratingNum').textContent, '');
  assert.doesNotMatch(document.getElementById('ratingHero').textContent, /null/);
  // Rendered through the same tokenUsage path as real results, but no model was called.
  window.renderState(doneState({ rating: null, verdict: 'Insufficient Evidence', summary: EXPECTED_QUIPS[3], low_comment_count: 4, supporting_points: [], contradicting_points: [], tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, estCostUSD: 0, commentsAnalyzed: 4, commentsFetched: 9 }));
  assert.doesNotMatch(document.getElementById('usageLine').textContent, /sent to model/);
  assert.match(document.getElementById('usageLine').textContent, /no model call/);

  // A normal result afterwards hides the line again and shows the number.
  window.renderState(doneState({ rating: 7, verdict: 'Mostly Confirmed', summary: 's', supporting_points: [], contradicting_points: [] }));
  assert.equal(document.getElementById('lowCommentLine').classList.contains('hidden'), true);
  assert.equal(document.getElementById('ratingNum').textContent, '7');
});

test('insufficient-floor: popup does not claim "no model call ($0)" when a below-floor redo note was distilled', async () => {
  const { window, document } = await loadPopup();
  window.renderState(doneState({ rating: null, verdict: 'Insufficient Evidence', summary: EXPECTED_QUIPS[1], low_comment_count: 3, supporting_points: [], contradicting_points: [], tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, estCostUSD: 0.00012, commentsAnalyzed: 3, commentsFetched: 5, newGuidanceRule: { id: 'g' } }));
  const line = document.getElementById('usageLine').textContent;
  assert.doesNotMatch(line, /no model call/);
  assert.match(line, /3\/5 comments usable · no rating call · note distilled ~\$0\.00012/);
});

test('insufficient-floor: popup still hides the number for an old history entry that stored a rating with Insufficient Evidence', async () => {
  const { window, document } = await loadPopup();
  window.renderState(doneState({ rating: 5, verdict: 'Insufficient Evidence', summary: 's', supporting_points: [], contradicting_points: [] }));
  assert.equal(document.querySelector('#ratingHero .rating-num-group').classList.contains('hidden'), true);
  assert.equal(document.getElementById('lowCommentLine').classList.contains('hidden'), true);
});

test('insufficient-floor: dashboard renders no N/10 for null ratings, stats have no NaN, CSV rating cell is empty', async () => {
  const history = [
    { id: 'a', ts: 1, title: 'Low', videoId: 'aaaaaaaaaaa', rating: null, verdict: 'Insufficient Evidence', summary: EXPECTED_QUIPS[0], totalTokens: 0, estCostUSD: 0, lowCommentCount: 3 },
    { id: 'b', ts: 2, title: 'Old', videoId: 'bbbbbbbbbbb', rating: 5, verdict: 'Insufficient Evidence', summary: 's', totalTokens: 10, estCostUSD: 0.001 },
    { id: 'c', ts: 3, title: 'Real', videoId: 'ccccccccccc', rating: 8, verdict: 'Confirmed', summary: 's', totalTokens: 10, estCostUSD: 0.001 },
  ];
  const { window, document } = await loadDashboard({ history });
  assert.equal(window.resultCell(history[0]).includes('/10'), false);
  assert.equal(window.resultCell(history[1]).includes('/10'), false);
  assert.ok(window.resultCell(history[2]).includes('8/10'));
  assert.doesNotMatch(document.body.textContent, /null\/10|NaN|undefined\/10/);
  const csv = window.toCSV().split('\n');
  const cols = csv[0].split(',');
  const ratingIdx = cols.indexOf('rating');
  const lowRow = csv.find((l) => l.includes('Low'));
  assert.equal(lowRow.split(',')[ratingIdx], '');
});

test('insufficient-floor: CSV rating cell is empty for a legacy Insufficient Evidence entry that stored a number', async () => {
  const history = [
    { id: 'b', ts: 2, title: 'Old', videoId: 'bbbbbbbbbbb', rating: 5, verdict: 'Insufficient Evidence', summary: 's', totalTokens: 10, estCostUSD: 0.001 },
    { id: 'c', ts: 3, title: 'Real', videoId: 'ccccccccccc', rating: 8, verdict: 'Confirmed', summary: 's', totalTokens: 10, estCostUSD: 0.001 },
  ];
  const { window } = await loadDashboard({ history });
  const csv = window.toCSV().split('\n');
  const ratingIdx = csv[0].split(',').indexOf('rating');
  assert.equal(csv.find((l) => l.includes('Old')).split(',')[ratingIdx], '');
  assert.equal(csv.find((l) => l.includes('Real')).split(',')[ratingIdx], '8');
});

test('insufficient-floor: on-page badge shows "Insufficient Evidence" (no N/10) and the quip in its tooltip', async (t) => {
  const h = await loadContent({ t, videoId: vid('ie1'), title: 'Quiet video' });
  h.seedYtContext({ topToken: 'x'.repeat(30), newestToken: 'x'.repeat(30) });
  try {
    const scrapeP = h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS', target: 10 });
    await h.tick(10);
    h.resolveFetch(h.makeCommentsPage(2, 'x'));
    await h.tick(10);
    h.resolveFetch(h.makeCommentsPage(1, 'y'));
    await scrapeP;
    const analyzeP = h.sendRuntimeMessage({ type: 'ANALYZE' });
    await h.tick(10);
    h.resolveMessage('ANALYZE_CLAIM', { ok: true, result: { rating: null, verdict: 'Insufficient Evidence', summary: EXPECTED_QUIPS[2], low_comment_count: 3 } });
    await analyzeP;
    const badge = h.document.getElementById('ycr-badge');
    assert.equal(badge.textContent, 'Insufficient Evidence');
    assert.match(badge.title, new RegExp(EXPECTED_QUIPS[2].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(badge.title, /Only 3 usable comments/);
  } finally {
    await h.close();
  }
});
