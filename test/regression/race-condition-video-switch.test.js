'use strict';
// Regression coverage for the cross-video state-contamination race
// condition: "video 1's comments got used when analyzing video 2".
//
// Root cause (see content.js's stateGeneration/StaleAbortError comment
// block): `state` was reassigned wholesale on every SPA video change, but
// scrapeComments()/runAnalysis() are async and mutate `state` by closure
// reference across multiple `await` points. A call left in flight when the
// user navigated away kept writing into whatever `state` object existed
// when it finally resolved — the new video's, if navigation had already
// happened.
//
// Fix under test: every state reset bumps `stateGeneration`; every async
// mutator captures its generation up front and checks it via assertFresh()
// before every write, throwing StaleAbortError to abandon a stale run
// instead of contaminating the new video's state.
//
// These tests exercise the REAL functions in content.js (via its actual
// onMessage listener, the same path popup.js/dashboard.js use) with a
// fully controllable fetch/sendMessage mock (see test/helpers/load-content)
// so the race is deterministic, not timing-dependent.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadContent, vid } = require('../helpers/load-content');

const T30 = 'x'.repeat(30); // dummy continuation tokens (must be >20 chars to pass content.js's own length gate)

test('race: navigating to video B mid-scrape of video A must not attach A\'s comments to B', async (t) => {
  const videoA = vid('a1');
  const videoB = vid('b1');
  const h = await loadContent({ t, videoId: videoA, title: 'Video A Title' });
  h.seedYtContext({ topToken: T30, newestToken: T30 });

  // Kick off a scrape for video A via the real message path.
  const scrapePromise = h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS', target: 10 });
  await h.tick(20);
  assert.equal(h.pendingFetches.length, 1, 'the top-pool fetch for video A must be in flight');

  // User navigates to video B WHILE video A's fetch is still pending.
  h.navigateTo(videoB, 'Video B Title');
  await h.tick(20);

  // NOW let video A's fetch resolve, well after the navigation.
  h.resolveFetch(h.makeCommentsPage(5, 'VIDEO_A_TOP'));
  await h.tick(20);
  // A second pending fetch (newest pool) may or may not have been queued
  // depending on ordering — resolve it too if present so the stale chain
  // fully unwinds rather than hanging the test.
  if (h.pendingFetches.length) h.resolveFetch(h.makeCommentsPage(5, 'VIDEO_A_NEWEST'));

  const scrapeResult = await scrapePromise;
  // The original SCRAPE_COMMENTS call must report failure (abandoned),
  // not silently succeed with video A's comments.
  assert.equal(scrapeResult.ok, false, 'a scrape abandoned by navigation must report ok:false, not silently succeed');

  await h.tick(10);
  // The critical assertion: video B's live state must NOT contain any of
  // video A's comments, regardless of how the abandoned call resolved.
  const stateResp = await h.sendRuntimeMessage({ type: 'GET_STATE' });
  assert.equal(stateResp.state.videoId, videoB, 'live state must be video B after navigation');
  assert.equal(stateResp.state.comments.length, 0, 'video A\'s comments must never have been written into video B\'s state');
  const contaminated = stateResp.state.comments.some((c) => /VIDEO_A/.test(c.text));
  assert.equal(contaminated, false, 'no video-A-tagged comment text may appear anywhere in video B\'s state');
  await h.close();
});

test('race: navigating to video B mid-analysis (LLM call) of video A must not attach A\'s comments/result to B', async (t) => {
  const videoA = vid('a2');
  const videoB = vid('b2');
  const h = await loadContent({ t, videoId: videoA, title: 'Video A Title' });
  h.seedYtContext({ topToken: T30, newestToken: T30 });

  // Scrape completes cleanly for video A first (no race here).
  const scrapePromise = h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS', target: 10 });
  await h.tick(10);
  h.resolveFetch(h.makeCommentsPage(5, 'VIDEO_A_TOP'));
  await h.tick(10);
  h.resolveFetch(h.makeCommentsPage(5, 'VIDEO_A_NEWEST'));
  await scrapePromise;

  // Now start ANALYZE for video A — this sends ANALYZE_CLAIM to
  // background.js (mocked here) and awaits its response.
  const analyzePromise = h.sendRuntimeMessage({ type: 'ANALYZE' });
  await h.tick(10);
  assert.equal(h.countPending('ANALYZE_CLAIM'), 1, 'ANALYZE_CLAIM must be in flight for video A');

  // Navigate to video B WHILE the LLM call for video A is still pending.
  h.navigateTo(videoB, 'Video B Title');
  await h.tick(20);

  // Now the LLM call for video A finally resolves.
  h.resolveMessage('ANALYZE_CLAIM', { ok: true, result: { rating: 9, verdict: 'Confirmed', summary: 'VIDEO_A result leaking in' } });

  const analyzeResult = await analyzePromise;
  assert.equal(analyzeResult.ok, false, 'an ANALYZE call abandoned by navigation must report ok:false');

  await h.tick(10);
  const stateResp = await h.sendRuntimeMessage({ type: 'GET_STATE' });
  assert.equal(stateResp.state.videoId, videoB);
  assert.equal(stateResp.state.result, null, 'video A\'s LLM result must never be written into video B\'s state');
  assert.equal(stateResp.state.status, 'idle', 'video B\'s fresh state must not be left showing a stale analyzing/done status from video A\'s abandoned run');
  await h.close();
});

test('race: navigating away and back to the SAME video id mid-scrape must not resurrect the first run\'s comments', async (t) => {
  // This is the edge case a naive `state.videoId === vid` check misses:
  // videoId is IDENTICAL across the revisit, but state itself was fully
  // reset in between (stateGeneration is what actually changed).
  const videoA = vid('same1');
  const videoOther = vid('other1');
  const h = await loadContent({ t, videoId: videoA, title: 'Video A Title' });
  h.seedYtContext({ topToken: T30, newestToken: T30 });

  const scrapePromise = h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS', target: 10 });
  await h.tick(10);
  assert.equal(h.pendingFetches.length, 1);

  // Navigate away to a different video, then immediately back to A.
  h.navigateTo(videoOther, 'Other Video');
  await h.tick(10);
  h.navigateTo(videoA, 'Video A Title');
  await h.tick(10);

  // The original in-flight fetch (from the FIRST visit to A) resolves now.
  h.resolveFetch(h.makeCommentsPage(5, 'FIRST_VISIT_TOP'));
  await h.tick(10);
  if (h.pendingFetches.length) h.resolveFetch(h.makeCommentsPage(5, 'FIRST_VISIT_NEWEST'));

  const scrapeResult = await scrapePromise;
  assert.equal(scrapeResult.ok, false, 'a scrape abandoned by away-and-back navigation must report ok:false, even though the videoId is the same on return');

  await h.tick(10);
  const stateResp = await h.sendRuntimeMessage({ type: 'GET_STATE' });
  assert.equal(stateResp.state.videoId, videoA);
  assert.equal(stateResp.state.comments.length, 0, 'the first visit\'s abandoned comments must not populate the second visit\'s fresh state');
  await h.close();
});

test('race: rapid A -> B -> C navigation — a stale A-generation callback resolving after C is active must not write anywhere', async (t) => {
  const videoA = vid('rapa');
  const videoB = vid('rapb');
  const videoC = vid('rapc');
  const h = await loadContent({ t, videoId: videoA, title: 'Video A' });
  h.seedYtContext({ topToken: T30, newestToken: T30 });

  const scrapePromise = h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS', target: 10 });
  await h.tick(10);

  h.navigateTo(videoB, 'Video B');
  await h.tick(5);
  h.navigateTo(videoC, 'Video C');
  await h.tick(10);

  h.resolveFetch(h.makeCommentsPage(5, 'VIDEO_A_STALE'));
  await h.tick(10);
  if (h.pendingFetches.length) h.resolveFetch(h.makeCommentsPage(5, 'VIDEO_A_STALE_2'));

  const scrapeResult = await scrapePromise;
  assert.equal(scrapeResult.ok, false);

  await h.tick(10);
  const stateResp = await h.sendRuntimeMessage({ type: 'GET_STATE' });
  assert.equal(stateResp.state.videoId, videoC, 'final active video must be C');
  assert.equal(stateResp.state.comments.length, 0, 'video A\'s stale comments must not land on video C (or anywhere) after a rapid A->B->C sequence');
  await h.close();
});

test('sanity: a scrape that completes BEFORE any navigation succeeds normally and populates the right video\'s state', async (t) => {
  const videoA = vid('sane1');
  const h = await loadContent({ t, videoId: videoA, title: 'Video A' });
  h.seedYtContext({ topToken: T30, newestToken: T30 });

  const scrapePromise = h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS', target: 10 });
  await h.tick(10);
  h.resolveFetch(h.makeCommentsPage(4, 'GOOD_TOP'));
  await h.tick(10);
  h.resolveFetch(h.makeCommentsPage(3, 'GOOD_NEWEST'));

  const scrapeResult = await scrapePromise;
  assert.equal(scrapeResult.ok, true, 'a non-raced scrape must still succeed normally');
  assert.equal(scrapeResult.state.comments.length, 7, 'and must contain all fetched comments (regression guard: the fix must not break the non-race path)');
  await h.close();
});

test('single-flight: a second trigger (e.g. popup ANALYZE) arriving while a scrape/analysis for the SAME video is already in flight is rejected, not run concurrently', async (t) => {
  // This is a DIFFERENT race than the cross-video one above: same video,
  // same stateGeneration — two independent message handlers
  // (SCRAPE_COMMENTS/ANALYZE/REDO_WITH_NOTE) could each pass the
  // generation check and both start mutating `state` at once if nothing
  // else gated them. Regression coverage for that gap: content.js's
  // onBadgeClick() already checked state.status before this fix, but the
  // ANALYZE/SCRAPE_COMMENTS/REDO_WITH_NOTE message handlers (driven by
  // the popup and dashboard) did not.
  const videoA = vid('sf1');
  const h = await loadContent({ t, videoId: videoA, title: 'Single Flight Test' });
  h.seedYtContext({ topToken: T30, newestToken: T30 });

  const first = h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS', target: 10 });
  await h.tick(20);
  assert.equal(h.pendingFetches.length, 1, 'the first trigger\'s fetch must be in flight');

  // A second, independent trigger arrives for the SAME video/generation
  // while the first is still running.
  const second = await h.sendRuntimeMessage({ type: 'ANALYZE' });
  assert.equal(second.ok, false, 'a concurrent second trigger for the same in-flight video must be rejected');
  assert.match(second.error, /already in progress/i);

  // The FIRST trigger must still complete normally and unaffected.
  h.resolveFetch(h.makeCommentsPage(3, 'A'));
  await h.tick(10);
  h.resolveFetch(h.makeCommentsPage(3, 'B'));
  const firstResult = await first;
  assert.equal(firstResult.ok, true, 'the original in-flight trigger must complete successfully despite the rejected concurrent second trigger');
  assert.equal(firstResult.state.comments.length, 6);
  await h.close();
});

test('race: GET_CACHED_ANALYSIS resolving after navigating away and back to the same video id must not apply a stale cache hit', async (t) => {
  // Mirrors tryLoadFromCache()'s own in-code rationale: videoId equality
  // alone is not enough once state can be reset-then-revisited with the
  // same id; stateGeneration must also match.
  const videoA = vid('cache1');
  const h = await loadContent({ t, videoId: videoA, title: 'Video A' });

  // GET_CACHED_ANALYSIS is fired automatically by checkForNavigation() on
  // load; it's the first (and only, so far) pending message of that type.
  await h.tick(10);
  assert.equal(h.countPending('GET_CACHED_ANALYSIS'), 1, 'a cache lookup must have been kicked off automatically for the initial video');

  // Navigate away and back to the SAME video id before the lookup resolves.
  const videoOther = vid('cacheO');
  h.navigateTo(videoOther, 'Other');
  await h.tick(10);
  h.navigateTo(videoA, 'Video A');
  await h.tick(10);

  // The FIRST visit's cache lookup finally resolves with a cached result.
  h.resolveMessage('GET_CACHED_ANALYSIS', { ok: true, cached: { result: { rating: 1, verdict: 'Debunked', summary: 'STALE_CACHE_HIT' }, ts: Date.now() } });
  await h.tick(20);

  const stateResp = await h.sendRuntimeMessage({ type: 'GET_STATE' });
  assert.equal(stateResp.state.videoId, videoA);
  assert.notEqual(stateResp.state.result?.summary, 'STALE_CACHE_HIT', 'a cache lookup issued on the FIRST visit must not apply itself to the SECOND visit\'s fresh state, even though the videoId matches');
  await h.close();
});

test('refresh+reanalyze+switch: re-analyzing a video after a page refresh (long scrape+LLM chain from empty comments), then switching away mid-flight, must not let the stale re-analysis clobber the new video', async (t) => {
  // User-reported path, distinct from the ones above: "Analyse video A,
  // post analysis refresh the page to see if the cached fills the card on
  // the already analysed video. Navigate to video B, analyse."
  //
  // Why a page refresh matters here even though it doesn't create a new
  // failure MECHANISM (it's still the same cross-video generation race the
  // other tests in this file cover): a refresh tears down and reloads
  // content.js from scratch. The popup card rehydrates its displayed score
  // from the chrome.storage.local cache, but the fresh content.js instance's
  // own in-memory `state.comments` starts empty again — there is no live
  // comment set carried across the reload. So clicking Analyze again on the
  // "already analyzed" video does NOT short-circuit on `state.comments.length`
  // the way it would on a same-session re-click; it kicks off a brand-new
  // scrape (2 fetches) + LLM (1 call) chain from zero. That's enough async
  // distance for the stale chain to still be in flight well after the user
  // has navigated to and finished analyzing a second video — a materially
  // wider window than a same-session re-click of an already-comments-loaded
  // video.
  //
  // This jsdom harness's loadContent() already produces exactly that
  // post-refresh shape (a fresh instance, correct videoId, empty
  // state.comments) on every call, so no separate "pre-refresh" instance is
  // needed to model it faithfully — the harness IS the post-refresh state.
  const videoA = vid('rfA1');
  const videoB = vid('rfB1');
  const h = await loadContent({ t, videoId: videoA, title: 'Video A Title' });
  h.seedYtContext({ topToken: T30, newestToken: T30 });

  // Re-analyzing A post-refresh: comments are empty, so this is the full
  // scrape+analyze chain, not a short-circuited LLM-only call.
  const analyzeA = h.sendRuntimeMessage({ type: 'ANALYZE' });
  await h.tick(20);
  assert.equal(h.pendingFetches.length, 1, 'A\'s re-analysis must have its top-pool fetch in flight');

  // User navigates away to video B WHILE A's re-analysis fetch is pending.
  h.navigateTo(videoB, 'Video B Title');
  // The bridge republishes on yt-navigate-finish; B's context is now B's.
  h.seedYtContext({ topToken: T30, newestToken: T30 });
  await h.tick(10);

  // User immediately analyzes B. B's chain issues its own fetches on top of
  // A's still-unresolved one; since A's fetch was queued first, B's are
  // always the most-recently-pushed entries in the shared queue, so
  // resolving from the END of the queue targets B's calls without ever
  // touching A's stale one.
  const analyzeB = h.sendRuntimeMessage({ type: 'ANALYZE' });
  await h.tick(20);
  assert.ok(h.pendingFetches.length >= 2, 'B\'s own top-pool fetch must now also be in flight alongside A\'s stale one');

  const resolveNewestQueued = (body) => {
    const f = h.pendingFetches.pop();
    f.resolve({ ok: true, status: 200, json: async () => body });
  };

  // Drive B's scrape (top pool, then newest pool) to completion first,
  // entirely independently of A's still-pending fetch sitting at the front
  // of the queue.
  resolveNewestQueued(h.makeCommentsPage(4, 'REAL_B'));
  await h.tick(15);
  if (h.pendingFetches.length >= 2) resolveNewestQueued(h.makeCommentsPage(3, 'REAL_B'));
  await h.tick(15);

  assert.equal(h.countPending('ANALYZE_CLAIM'), 1, 'B\'s LLM call must be in flight');
  h.resolveMessage('ANALYZE_CLAIM', { ok: true, result: { rating: 7, verdict: 'Mostly Accurate', summary: 'REAL_B_RESULT' } });
  const analyzeBResult = await analyzeB;
  assert.equal(analyzeBResult.ok, true, 'B\'s own analysis must complete successfully');

  await h.tick(10);
  let stateResp = await h.sendRuntimeMessage({ type: 'GET_STATE' });
  assert.equal(stateResp.state.videoId, videoB);
  assert.equal(stateResp.state.result?.summary, 'REAL_B_RESULT', 'B\'s real result must be showing before A\'s stale chain is even allowed to resolve');

  // NOW let A's original, long-abandoned re-analysis fetch resolve, well
  // after B has already finished and rendered.
  assert.equal(h.pendingFetches.length, 1, 'only A\'s original stale fetch should remain');
  h.resolveFetch(h.makeCommentsPage(5, 'STALE_A_REANALYZE_CLOBBERS_B'));
  await h.tick(15);
  // The generation guard must abort A before it can even issue its second
  // (newest-pool) fetch or reach the LLM call — drain it if it somehow did,
  // so the test can't hang.
  if (h.pendingFetches.length) h.resolveFetch(h.makeCommentsPage(5, 'STALE_A_REANALYZE_CLOBBERS_B_2'));
  await h.tick(10);
  if (h.countPending('ANALYZE_CLAIM')) {
    h.resolveMessage('ANALYZE_CLAIM', { ok: true, result: { rating: 1, verdict: 'Debunked', summary: 'STALE_A_REANALYZE_CLOBBERS_B' } });
  }

  const analyzeAResult = await analyzeA;
  assert.equal(analyzeAResult.ok, false, 'the abandoned post-refresh re-analysis of A must report ok:false, not silently succeed');

  await h.tick(15);
  stateResp = await h.sendRuntimeMessage({ type: 'GET_STATE' });
  assert.equal(stateResp.state.videoId, videoB, 'B must still be the live video');
  assert.equal(stateResp.state.result?.summary, 'REAL_B_RESULT', 'A\'s stale post-refresh re-analysis, resolving last, must not clobber B\'s already-rendered real result');
  const contaminated = (stateResp.state.comments || []).some((c) => /STALE_A/.test(c.text));
  assert.equal(contaminated, false, 'no comment from A\'s stale post-refresh chain may appear in B\'s state');
  await h.close();
});

// ---------------------------------------------------------------------
// runExclusive single-flight lock (one lock for badge click + all three
// message handlers, released on navigation and in `finally`).
// ---------------------------------------------------------------------

async function drainScrape(h, label) {
  // Resolve top + newest pool fetches for an in-flight API scrape.
  await h.tick(10);
  h.resolveFetch(h.makeCommentsPage(3, `${label}_TOP`));
  await h.tick(10);
  if (h.pendingFetches.length) h.resolveFetch(h.makeCommentsPage(3, `${label}_NEW`));
  await h.tick(10);
}

test('single-flight: badge click + popup ANALYZE + dashboard REDO at once send exactly ONE ANALYZE_CLAIM', async (t) => {
  const h = await loadContent({ t, videoId: vid('sfx1'), title: 'Triple Trigger' });
  h.seedYtContext({ topToken: T30, newestToken: T30 });

  const click = h.trustedBadgeClick();
  const analyze = h.sendRuntimeMessage({ type: 'ANALYZE' });
  const redo = h.sendRuntimeMessage({ type: 'REDO_WITH_NOTE', userNote: 'n', redoOfId: 'x' });

  const [a, r] = await Promise.all([analyze, redo]);
  assert.equal(a.ok, false);
  assert.match(a.error, /already in progress/i);
  assert.equal(r.ok, false);
  assert.match(r.error, /already in progress/i);

  await drainScrape(h, 'ONE');
  assert.equal(h.countPending('ANALYZE_CLAIM'), 1, 'exactly one ANALYZE_CLAIM must be sent');
  h.resolveMessage('ANALYZE_CLAIM', { ok: true, result: { rating: 7, verdict: 'Mixed', summary: 's' } });
  await click;
  assert.equal(h.countPending('ANALYZE_CLAIM'), 0);
  await h.close();
});

test('single-flight: navigating mid-run releases the lock so the new video can be analyzed immediately', async (t) => {
  const h = await loadContent({ t, videoId: vid('sfn1'), title: 'Lock A' });
  h.seedYtContext({ topToken: T30, newestToken: T30 });

  const runA = h.sendRuntimeMessage({ type: 'ANALYZE' });
  await h.tick(10);
  assert.equal(h.pendingFetches.length, 1, 'A\'s fetch is in flight (lock held)');

  h.navigateTo(vid('sfn2'), 'Lock B');
  h.seedYtContext({ topToken: T30, newestToken: T30 }); // bridge republishes for B
  await h.tick(10);

  const runB = h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS', target: 10 });
  await h.tick(10);
  assert.equal(h.pendingFetches.length, 2, 'B\'s scrape must have started (not rejected as already in progress)');

  // Drain B (newest-queued) first, then A's stale fetch.
  const popResolve = (body) => h.pendingFetches.pop().resolve({ ok: true, status: 200, json: async () => body });
  popResolve(h.makeCommentsPage(3, 'B_TOP'));
  await h.tick(10);
  popResolve(h.makeCommentsPage(3, 'B_NEW'));
  const bRes = await runB;
  assert.equal(bRes.ok, true, 'B\'s scrape must succeed');

  h.resolveFetch(h.makeCommentsPage(3, 'A_STALE'));
  await h.tick(10);
  while (h.pendingFetches.length) h.resolveFetch(h.makeCommentsPage(1, 'A_STALE2'));
  const aRes = await runA;
  assert.equal(aRes.ok, false, 'A\'s abandoned run reports ok:false');
  await h.close();
});

test('single-flight: a scrape that throws a non-stale error ends in status "error" and releases the lock', async (t) => {
  const h = await loadContent({ t, videoId: vid('sfe1'), title: 'Scrape Error' });
  h.seedYtContext({ topToken: T30, newestToken: T30 });
  const realScrollTo = h.window.scrollTo;
  h.window.scrollTo = () => { throw new Error('DOM fallback exploded'); };

  const first = h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS', target: 10 });
  await h.tick(10);
  h.rejectFetch(new Error('net down (top)'));
  await h.tick(10);
  h.rejectFetch(new Error('net down (newest)'));
  const res = await first;
  assert.equal(res.ok, false);
  assert.match(res.error, /exploded/);

  const st = await h.sendRuntimeMessage({ type: 'GET_STATE' });
  assert.equal(st.state.status, 'error', 'a non-stale scrape failure must not leave status stuck on "scraping"');
  assert.match(st.state.error, /exploded/);

  h.window.scrollTo = realScrollTo;
  const second = h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS', target: 10 });
  await h.tick(10);
  assert.equal(h.pendingFetches.length, 1, 'a second trigger after the error must be accepted (lock released)');
  await drainScrape(h, 'RETRY');
  assert.equal((await second).ok, true);
  await h.close();
});

test('scrape progress: state.comments is never a sparse placeholder array; progress lives in progressCount', async (t) => {
  const h = await loadContent({ t, videoId: vid('sfp1'), title: 'Progress' });
  h.seedYtContext({ topToken: T30, newestToken: T30 });

  const run = h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS', target: 10 });
  await h.tick(10);
  h.resolveFetch(h.makeCommentsPage(5, 'P_TOP'));
  await h.tick(10);

  const st = (await h.sendRuntimeMessage({ type: 'GET_STATE' })).state;
  assert.equal(st.status, 'scraping');
  assert.equal(Object.keys(st.comments).length, st.comments.length, 'state.comments must not contain holes');
  assert.equal(st.comments.length, 0, 'no real comments are committed until the scrape finishes');
  assert.equal(st.progressCount, 5);
  assert.equal(h.document.getElementById('ycr-badge').textContent, 'Reading comments… (5)');

  h.resolveFetch(h.makeCommentsPage(2, 'P_NEW'));
  const done = await run;
  assert.equal(done.state.comments.length, 7);
  await h.close();
});
