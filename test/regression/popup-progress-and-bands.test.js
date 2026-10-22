'use strict';
// A5 — popup fixes:
//   1. While scraping, the popup's status read state.comments.length, which
//      content.js only fills at the END of a scrape (always 0 meanwhile).
//      The live count is state.progressCount.
//   2. The popup coloured 7/10 as "good"; the on-page badge and the
//      dashboard use 8. A rating now gets the same band on all three.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPopup } = require('../helpers/load-popup');
const { loadDashboard } = require('../helpers/load-dashboard');
const { loadContent, vid } = require('../helpers/load-content');

test('popup: the scraping status shows the live progress count, not the (still empty) comments array', async () => {
  const { window, document } = await loadPopup();
  window.renderState({ status: 'scraping', videoId: 'abcdefghijk', title: 't', comments: [], progressCount: 37, result: null });
  assert.match(document.getElementById('status').textContent, /\b37\b/);
});

function popupBand(window, document, rating) {
  window.renderState({ status: 'done', videoId: 'abcdefghijk', title: 't', comments: [], result: { rating, verdict: 'Mixed', summary: 's', supporting_points: [], contradicting_points: [] } });
  const cls = document.getElementById('ratingHero').classList;
  return cls.contains('state-good') ? 'good' : cls.contains('state-mid') ? 'mid' : cls.contains('state-bad') ? 'bad' : '?';
}

async function dashboardBands(ratings) {
  const history = ratings.map((rating, i) => ({ id: 'e' + i, ts: i + 1, title: 'T' + i, videoId: ('v' + i + 'xxxxxxxxxxx').slice(0, 11), rating, verdict: 'Mixed', summary: 's', totalTokens: 1, estCostUSD: 0 }));
  const { document } = await loadDashboard({ history });
  const out = {};
  for (let i = 0; i < ratings.length; i++) {
    const badge = document.querySelector(`tr[data-id="e${i}"] .rating-badge`);
    out[ratings[i]] = badge.classList.contains('rating-good') ? 'good' : badge.classList.contains('rating-mid') ? 'mid' : 'bad';
  }
  return out;
}

async function badgeBand(t, rating) {
  const h = await loadContent({ t, videoId: vid('band' + rating) });
  await h.tick(10);
  h.resolveMessage('GET_CACHED_ANALYSIS', { ok: true, cached: { result: { rating, verdict: 'Mixed', summary: 'x' }, ts: Date.now() } });
  await h.tick(20);
  const cls = h.document.getElementById('ycr-badge').classList;
  const band = cls.contains('ycr-good') ? 'good' : cls.contains('ycr-mid') ? 'mid' : 'bad';
  await h.close();
  return band;
}

test('rating bands: popup, dashboard and on-page badge agree for every rating (7 is mid, 8 is good)', { timeout: 30000 }, async (t) => {
  const ratings = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const { window, document } = await loadPopup();
  const popup = Object.fromEntries(ratings.map((r) => [r, popupBand(window, document, r)]));
  const dash = await dashboardBands(ratings);
  assert.equal(popup[7], 'mid');
  assert.equal(popup[8], 'good');
  assert.deepEqual(popup, dash, 'popup and dashboard must band every rating the same way');
  for (const r of [3, 4, 7, 8]) {
    assert.equal(await badgeBand(t, r), popup[r], `on-page badge band for ${r}/10 must match the popup`);
  }
});
