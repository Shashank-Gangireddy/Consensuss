'use strict';
// formats.js is the single source of truth for which video formats can
// carry a crowd top_recommendation. These tests pin it to the PART 2 prompt
// the model actually receives, and check that background.js (Reddit gate)
// and popup.js (Reddit CTA / crowd-pick box) both consume it.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadBackground } = require('../helpers/load-background');
const { loadPopup } = require('../helpers/load-popup');

const SETTINGS = { settings: { provider: 'openai', apiKey: 'sk-test-not-real', model: 'gpt-4o-mini' } };

// Every "- video_format = ..." rule line in PART 2 of the real prompt,
// mapped to the formats it names and whether it says "not applicable".
function promptFormatRules(context) {
  const { system } = context.buildPrompt('Some title', [{ text: 'a substantive comment here', likes: '1' }], 10, {});
  const part2 = system.slice(system.indexOf('PART 2'), system.indexOf('General rules:'));
  const rules = [];
  for (const line of part2.split('\n')) {
    const m = line.match(/^- video_format = (.*?): rating_dimension/);
    if (!m) continue;
    const formats = [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    rules.push({ formats, notApplicable: line.includes('top_recommendation = null (not applicable)') });
  }
  return rules;
}

test('format-rules: NO_RECOMMENDATION matches exactly the formats the prompt marks "not applicable"', () => {
  const { context } = loadBackground();
  const rules = promptFormatRules(context);
  assert.ok(rules.length >= 8, `expected to parse the per-format rule lines, got ${rules.length}`);
  const NO_REC = context.CONSENSUS_FORMATS.NO_RECOMMENDATION;
  const allFormats = [];
  for (const { formats, notApplicable } of rules) {
    for (const f of formats) {
      allFormats.push(f);
      assert.equal(NO_REC.has(f), notApplicable, `${f}: prompt says not-applicable=${notApplicable}, formats.js disagrees`);
    }
  }
  for (const f of NO_REC) assert.ok(allFormats.includes(f), `${f} is in NO_RECOMMENDATION but not a prompt format`);
  for (const f of context.CONSENSUS_FORMATS.RECOMMENDATION_EXPECTED) {
    assert.ok(allFormats.includes(f), `${f} is in RECOMMENDATION_EXPECTED but not a prompt format`);
    assert.ok(!NO_REC.has(f), `${f} cannot be both expected and not-applicable`);
  }
});

test('format-rules: hasUsableRecommendation allows News/Commentary, rejects not-applicable formats and blank picks', () => {
  const { context } = loadBackground();
  const has = context.hasUsableRecommendation;
  assert.equal(has({ video_format: 'News/Commentary', top_recommendation: 'X' }), true);
  assert.equal(has({ video_format: 'Entertainment/Vlog', top_recommendation: 'X' }), true);
  assert.equal(has({ video_format: 'Other', top_recommendation: 'X' }), true);
  assert.equal(has({ video_format: 'Review', top_recommendation: 'X' }), true);
  assert.equal(has({ video_format: 'Explainer/Concept', top_recommendation: 'X' }), false);
  assert.equal(has({ video_format: 'Outcome/Result Claim', top_recommendation: 'X' }), false);
  assert.equal(has({ video_format: 'Review', top_recommendation: '' }), false);
  assert.equal(has({ video_format: 'Review', top_recommendation: '   ' }), false);
  assert.equal(has({ video_format: 'Review', top_recommendation: null }), false);
  assert.equal(has(null), false);
});

test('format-rules: validateWithReddit lets a News/Commentary pick past the gate (query-builder call is made)', async () => {
  const { context, storageLocal, setFetch } = loadBackground();
  await storageLocal.set({ ...SETTINGS, analysisCache: { abcdefghijk: { ts: 1, result: { video_format: 'News/Commentary', top_recommendation: 'Read the primary source', rating: 6, verdict: 'Mixed', summary: 's' } } } });
  const calls = [];
  setFetch(async (url) => {
    calls.push(String(url));
    throw new Error('stop after recording');
  });
  await assert.rejects(
    () => context.validateWithReddit({
      title: 'Big news today', videoId: 'abcdefghijk',
    }),
    /Reddit search query/,
  );
  assert.ok(calls.some((u) => u.includes('api.openai.com')), `expected the query-builder LLM call, got ${JSON.stringify(calls)}`);
});

test('format-rules: validateWithReddit still rejects an Explainer pick before any network call', async () => {
  const { context, storageLocal, setFetch } = loadBackground();
  await storageLocal.set({ ...SETTINGS, analysisCache: { abcdefghijk: { ts: 1, result: { video_format: 'Explainer/Concept', top_recommendation: 'X' } } } });
  let called = false;
  setFetch(async () => { called = true; throw new Error('should not fetch'); });
  await assert.rejects(
    () => context.validateWithReddit({
      title: 't', videoId: 'abcdefghijk',
    }),
    /No crowd pick/,
  );
  assert.equal(called, false);
});

function doneState(result) {
  return { status: 'done', videoId: 'abcdefghijk', title: 't', comments: [], result };
}

test('format-rules: popup loads formats.js before popup.js and shows the Reddit CTA for a News/Commentary pick', async () => {
  const { window, document, scriptSrcs } = await loadPopup();
  assert.ok(scriptSrcs.indexOf('formats.js') !== -1 && scriptSrcs.indexOf('formats.js') < scriptSrcs.indexOf('popup.js'));
  window.renderState(doneState({ video_format: 'News/Commentary', top_recommendation: 'Read the primary source', rating: 6, verdict: 'Mixed', summary: 's' }));
  assert.equal(document.getElementById('redditBtn').classList.contains('hidden'), false);
  window.renderState(doneState({ video_format: 'Explainer/Concept', top_recommendation: 'X', rating: 6, verdict: 'Mixed', summary: 's' }));
  assert.equal(document.getElementById('redditBtn').classList.contains('hidden'), true);
});

test('format-rules: popup shows "no clear single pick" only for formats that expect one', async () => {
  const { window, document } = await loadPopup();
  window.renderState(doneState({ video_format: 'Review', top_recommendation: null, rating: 6, verdict: 'Mixed', summary: 's' }));
  assert.equal(document.getElementById('recommendationBox').classList.contains('hidden'), false);
  assert.match(document.getElementById('recommendationText').textContent, /No clear single pick/);
  window.renderState(doneState({ video_format: 'News/Commentary', top_recommendation: null, rating: 6, verdict: 'Mixed', summary: 's' }));
  assert.equal(document.getElementById('recommendationBox').classList.contains('hidden'), true);
});
