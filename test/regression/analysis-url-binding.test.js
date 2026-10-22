'use strict';
// A4 — the analysis payload's `url` (stored in history as the entry's
// videoUrl, used by the dashboard's redo and links) was location.href at
// send time. YouTube changes the URL before content.js hears about the
// navigation (event or 1s poll), so a URL read after an await can already
// be the NEXT video's while the analysis is still for this one. The url is
// now built from the video id the analysis is bound to.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadContent, vid } = require('../helpers/load-content');

const T30 = 'T'.repeat(30);

async function waitFor(h, cond, tries = 400) {
  for (let i = 0; i < tries && !cond(); i++) await h.tick(10);
  return cond();
}

test('analysis url names the analyzed video, not whatever the address bar shows at send time', { timeout: 20000 }, async (t) => {
  const videoB = vid('urlB1');
  const videoC = vid('urlC1');
  const h = await loadContent({
    t,
    videoId: videoB,
    title: 'B',
    // Freeze the 1s navigation poll so the window between YouTube's URL
    // change and content.js noticing it stays open deterministically.
    beforeLoad(window) { window.setInterval = () => 0; },
  });
  h.seedYtContext({ topToken: T30, newestToken: T30, playerVideoId: vid('urlA1'), title: 'Previous' });

  const run = h.sendRuntimeMessage({ type: 'ANALYZE' });
  assert.ok(await waitFor(h, () => h.pendingFetches.length === 1));
  h.resolveFetch(h.makeCommentsPage(5, 'TOP'));
  assert.ok(await waitFor(h, () => h.pendingFetches.length === 1));
  h.resolveFetch(h.makeCommentsPage(5, 'NEW'));
  await h.tick(20);

  // URL moves to C (no navigate event yet); B's player data lands.
  h.window.history.pushState({}, '', `/watch?v=${videoC}&t=12s`);
  const payload = JSON.parse(h.document.documentElement.dataset.ycrContext).payload;
  Object.assign(payload, { playerVideoId: videoB, title: 'Real B' });
  h.document.documentElement.dataset.ycrContext = JSON.stringify({ payload });

  assert.ok(await waitFor(h, () => h.countPending('ANALYZE_CLAIM') === 1, 600));
  const claim = h.pendingMessages.find((m) => m.type === 'ANALYZE_CLAIM').payload;
  assert.equal(claim.videoId, videoB);
  assert.equal(claim.url, `https://www.youtube.com/watch?v=${videoB}`);
  h.resolveMessage('ANALYZE_CLAIM', { ok: true, result: { rating: 6, verdict: 'Mixed', summary: 's' } });
  await run;
});
