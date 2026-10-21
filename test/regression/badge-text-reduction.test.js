'use strict';
// Regression coverage for "reduce the badge text to score and outcome
// only" — the on-page badge next to the video title used to cram in
// video_format, rating_dimension, evidence_volume, and a cached-ness tag
// alongside the rating/verdict (e.g. "7/10 (Claim Credibility) — Mostly
// Confirmed [Review] · High evidence · cached"). That's now moved to the
// badge's title tooltip (hover); the visible text is just "score —
// outcome" (or the vibes-path equivalent).

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadContent, vid } = require('../helpers/load-content');

const T30 = 'x'.repeat(30);

async function runFullAnalysis(h, resultOverrides = {}) {
  const scrapeP = h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS', target: 10 });
  await h.tick(10);
  h.resolveFetch(h.makeCommentsPage(4, 'x'));
  await h.tick(10);
  h.resolveFetch(h.makeCommentsPage(4, 'y'));
  await scrapeP;

  const analyzeP = h.sendRuntimeMessage({ type: 'ANALYZE' });
  await h.tick(10);
  h.resolveMessage('ANALYZE_CLAIM', {
    ok: true,
    result: {
      rating: 8,
      verdict: 'Mostly Confirmed',
      video_format: 'Review',
      rating_dimension: 'Claim Credibility',
      evidence_volume: 'High',
      summary: 'x',
      ...resultOverrides,
    },
  });
  await analyzeP;
}

test('badge-text-reduction: a consensus-path result shows ONLY "score/10 — verdict" as visible text, with everything else moved to the tooltip', async (t) => {
  const h = await loadContent({ t, videoId: vid('bt1'), title: 'Badge text test' });
  h.seedYtContext({ topToken: T30, newestToken: T30 });
  await runFullAnalysis(h);

  const badge = h.document.getElementById('ycr-badge');
  assert.equal(badge.textContent, '8/10 — Mostly Confirmed', 'visible badge text must be exactly "score/10 — verdict", nothing more');
  assert.doesNotMatch(badge.textContent, /Claim Credibility/, 'rating_dimension must not appear in the visible text');
  assert.doesNotMatch(badge.textContent, /Review/, 'video_format must not appear in the visible text');
  assert.doesNotMatch(badge.textContent, /evidence/i, 'evidence_volume must not appear in the visible text');
  // The detail must still be SOMEWHERE (the tooltip), not just deleted —
  // reducing on-page clutter should not destroy information.
  assert.match(badge.title, /Claim Credibility/, 'rating_dimension must still be available via the tooltip');
  assert.match(badge.title, /Review/, 'video_format must still be available via the tooltip');
  assert.match(badge.title, /High evidence/, 'evidence_volume must still be available via the tooltip');
  await h.close();
});

test('badge-text-reduction: a cached result also keeps visible text minimal, with the cache note moved to the tooltip', async (t) => {
  const h = await loadContent({ t, videoId: vid('bt2'), title: 'Cached badge test' });
  await h.tick(10);
  h.resolveMessage('GET_CACHED_ANALYSIS', {
    ok: true,
    cached: {
      result: { rating: 6, verdict: 'Mixed', video_format: 'Comparison', rating_dimension: 'Comparison Fairness', evidence_volume: 'Moderate', summary: 'x' },
      ts: Date.now(),
    },
  });
  await h.tick(20);

  const badge = h.document.getElementById('ycr-badge');
  assert.equal(badge.textContent, '6/10 — Mixed', 'a cached result must render the same minimal text as a fresh one');
  assert.doesNotMatch(badge.textContent, /cached/i, '"cached" must not appear in the visible badge text');
  assert.match(badge.title, /cached/i, '"cached" must still be surfaced via the tooltip');
  await h.close();
});

test('badge-text-reduction: Insufficient Evidence shows ONLY "Insufficient Evidence" as visible text (no numeric rating, no extra detail)', async (t) => {
  const h = await loadContent({ t, videoId: vid('bt3'), title: 'Insufficient evidence test' });
  h.seedYtContext({ topToken: T30, newestToken: T30 });
  await runFullAnalysis(h, { verdict: 'Insufficient Evidence', rating: 4 });

  const badge = h.document.getElementById('ycr-badge');
  assert.equal(badge.textContent, 'Insufficient Evidence', 'visible text must be exactly "Insufficient Evidence", no rating number and no extra detail');
  await h.close();
});

test('badge-text-reduction: a vibes-path result shows only the lean/authenticity label as visible text', async (t) => {
  const h = await loadContent({ t, videoId: vid('bt4'), title: 'Vibes badge test' });
  h.seedYtContext({ topToken: T30, newestToken: T30 });
  const scrapeP = h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS', target: 10 });
  await h.tick(10);
  h.resolveFetch(h.makeCommentsPage(4, 'x'));
  await h.tick(10);
  h.resolveFetch(h.makeCommentsPage(4, 'y'));
  await scrapeP;

  const analyzeP = h.sendRuntimeMessage({ type: 'ANALYZE' });
  await h.tick(10);
  h.resolveMessage('ANALYZE_CLAIM', {
    ok: true,
    result: { path: 'vibes', consensus_type: 'Quality', consensus_lean: 'Positive', agreement_strength: 'Strong', summary: 'x' },
  });
  await analyzeP;

  const badge = h.document.getElementById('ycr-badge');
  assert.equal(badge.textContent, 'Positive · Strong', 'vibes-path visible text must be just the lean/strength label, matching vibesBadgeText() output with no extra suffix');
  await h.close();
});
