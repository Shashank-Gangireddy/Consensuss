'use strict';
// Regression: analyzing video A, SPA-navigating to video B and analyzing
// again produced identical comment counts, because B's comments fetch used
// A's page context. page-bridge.js published ytInitialData without saying
// which video it belonged to, and content.js accepted whatever was in the
// dataset attribute at the time (A's, until the bridge republished).
//
// Fix under test: the published context carries `videoId` (owner of the
// comment tokens) and `playerVideoId` (owner of category/keywords), and
// content.js only uses a context whose ids match the video being analyzed.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadContent, vid, makeInitialData } = require('../helpers/load-content');

const A_TOP = 'A_TOP_TOKEN_'.padEnd(30, 'a');
const A_NEW = 'A_NEW_TOKEN_'.padEnd(30, 'a');
const B_TOP = 'B_TOP_TOKEN_'.padEnd(30, 'b');
const B_NEW = 'B_NEW_TOKEN_'.padEnd(30, 'b');

function continuationOf(f) {
  return JSON.parse(f.opts.body).continuation;
}

async function waitFor(h, cond, tries = 200) {
  for (let i = 0; i < tries && !cond(); i++) await h.tick(10);
  return cond();
}

// Collapses content.js's own sleeps (context polling, DOM-scroll pauses,
// RPC timeout) to 0ms so fallback paths run in milliseconds.
function collapseTimers(h) {
  const w = h.window;
  const real = w.setTimeout;
  w.setTimeout = (fn, ms, ...rest) => real(fn, 0, ...rest);
}

function addDomComments(h, videoId, label, n) {
  for (let i = 0; i < n; i++) {
    const el = h.document.createElement('ytd-comment-thread-renderer');
    el.innerHTML = `<span id="published-time-text"><a href="/watch?v=${videoId}&lc=Ugx${label}${i}">1 day ago</a></span>`
      + `<span id="content-text">${label} dom comment ${i}</span><span id="vote-count-middle">${i}</span>`;
    h.document.body.appendChild(el);
  }
}

test('stale context: analyzing B after SPA nav from A uses B\'s comment tokens once the bridge republishes, never A\'s', { timeout: 15000 }, async (t) => {
  const videoA = vid('stA1');
  const videoB = vid('stB1');
  const h = await loadContent({ t, videoId: videoA, title: 'A Wake Up Call' });
  h.publishContextFor(videoA, { topToken: A_TOP, newestToken: A_NEW, category: 'Education', keywords: ['ai'] });

  const runA = h.sendRuntimeMessage({ type: 'ANALYZE' });
  assert.ok(await waitFor(h, () => h.pendingFetches.length === 1));
  h.resolveFetch(h.makeCommentsPage(5, 'VIDEO_A_TOP'));
  assert.ok(await waitFor(h, () => h.pendingFetches.length === 1));
  h.resolveFetch(h.makeCommentsPage(5, 'VIDEO_A_NEW'));
  assert.ok(await waitFor(h, () => h.countPending('ANALYZE_CLAIM') === 1));
  h.resolveMessage('ANALYZE_CLAIM', { ok: true, result: { rating: 7, verdict: 'Mixed', summary: 's' } });
  assert.equal((await runA).ok, true);

  // SPA nav to B. The dataset still holds A's context (bridge hasn't
  // republished yet), exactly as on live YouTube.
  h.navigateTo(videoB, 'Video B');
  await h.tick(20);
  const runB = h.sendRuntimeMessage({ type: 'ANALYZE' });
  await h.tick(5);
  h.publishContextFor(videoB, { topToken: B_TOP, newestToken: B_NEW, category: 'Gaming', keywords: ['b'] });

  assert.ok(await waitFor(h, () => h.pendingFetches.length === 1), 'B\'s top-pool fetch must start');
  assert.equal(continuationOf(h.pendingFetches[0]), B_TOP, 'B\'s first fetch must use B\'s token, not A\'s');
  h.resolveFetch(h.makeCommentsPage(5, 'VIDEO_B_TOP'));
  assert.ok(await waitFor(h, () => h.pendingFetches.length === 1));
  assert.equal(continuationOf(h.pendingFetches[0]), B_NEW);
  h.resolveFetch(h.makeCommentsPage(5, 'VIDEO_B_NEW'));

  assert.ok(await waitFor(h, () => h.countPending('ANALYZE_CLAIM') === 1));
  const claim = h.pendingMessages.find((m) => m.type === 'ANALYZE_CLAIM').payload;
  assert.equal(claim.videoId, videoB);
  assert.ok(claim.comments.length > 0);
  assert.ok(claim.comments.every((c) => /VIDEO_B/.test(c.text)), 'every comment sent for B must be B\'s');
  assert.equal(claim.category, 'Gaming');
  assert.deepEqual([...claim.keywords], ['b']);
  h.resolveMessage('ANALYZE_CLAIM', { ok: true, result: { rating: 5, verdict: 'Mixed', summary: 's' } });
  assert.equal((await runB).ok, true);
});

test('stale context that never updates: no API fetch with A\'s token; falls back to DOM and sends only B\'s comments', { timeout: 15000 }, async (t) => {
  const videoA = vid('stA2');
  const videoB = vid('stB2');
  const h = await loadContent({ t, videoId: videoA, title: 'Video A' });
  h.navigateTo(videoB, 'Video B');
  await h.tick(20);
  h.publishContextFor(videoA, { topToken: A_TOP, newestToken: A_NEW, category: 'Education', keywords: ['ai'] });
  addDomComments(h, videoB, 'VIDEO_B', 25);
  collapseTimers(h);
  h.window.scrollTo = () => {};
  h.window.scrollBy = () => {};

  const res = await h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS', target: 10 });
  assert.equal(h.pendingFetches.length, 0, 'no comments API call may be made with a context that belongs to another video');
  assert.equal(res.ok, true);
  assert.equal(res.state.fetchMethod, 'dom');
  assert.ok(res.state.comments.length > 0);
  assert.ok(res.state.comments.every((c) => /VIDEO_B/.test(c.text)));
  assert.equal(res.state.category, null, 'A\'s category must not be applied to B');
  assert.deepEqual([...res.state.keywords], []);
});

test('mismatched playerVideoId: tokens are used but category/keywords from another video are not', { timeout: 15000 }, async (t) => {
  const videoB = vid('stB3');
  const h = await loadContent({ t, videoId: videoB, title: 'Video B' });
  h.seedYtContext({ topToken: B_TOP, newestToken: B_NEW, videoId: videoB, playerVideoId: vid('stA3'), category: 'Gaming', keywords: ['from-a'] });

  const run = h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS', target: 10 });
  assert.ok(await waitFor(h, () => h.pendingFetches.length === 1));
  assert.equal(continuationOf(h.pendingFetches[0]), B_TOP);
  h.resolveFetch(h.makeCommentsPage(5, 'VIDEO_B_TOP'));
  assert.ok(await waitFor(h, () => h.pendingFetches.length === 1));
  h.resolveFetch(h.makeCommentsPage(5, 'VIDEO_B_NEW'));
  const res = await run;
  assert.equal(res.ok, true);
  assert.equal(res.state.fetchMethod, 'api');
  assert.equal(res.state.category, null);
  assert.deepEqual([...res.state.keywords], []);
});

test('DOM fallback skips comment threads whose permalink points at a different video', { timeout: 15000 }, async (t) => {
  const videoA = vid('stA4');
  const videoB = vid('stB4');
  const h = await loadContent({ t, videoId: videoB, title: 'Video B' });
  // Leftover threads from A still in the DOM, ahead of B's.
  addDomComments(h, videoA, 'VIDEO_A', 8);
  addDomComments(h, videoB, 'VIDEO_B', 25);
  collapseTimers(h);
  h.window.scrollTo = () => {};
  h.window.scrollBy = () => {};

  const res = await h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS', target: 10 });
  assert.equal(res.ok, true);
  assert.equal(res.state.fetchMethod, 'dom');
  assert.ok(res.state.comments.length > 0);
  assert.ok(res.state.comments.every((c) => /VIDEO_B/.test(c.text)), 'no comment from another video\'s thread may be scraped');
});

test('legacy RPC fallback: a reply carrying another video\'s context is rejected (no API fetch, DOM fallback)', { timeout: 15000 }, async (t) => {
  const videoB = vid('stB5');
  const h = await loadContent({ t, videoId: videoB, title: 'Video B' });
  const w = h.window;
  addDomComments(h, videoB, 'VIDEO_B', 25);
  w.scrollTo = () => {};
  w.scrollBy = () => {};
  // No dataset context -> poll exhausts, RPC fallback. Collapse sleeps but
  // keep the 1500ms RPC timeout so the reply can arrive first.
  const real = w.setTimeout;
  w.setTimeout = (fn, ms, ...rest) => real(fn, ms === 1500 ? ms : 0, ...rest);
  let request = null;
  w.postMessage = (data) => { if (data && data.type === 'YCR_GET_YT_CONTEXT') request = data; };

  const run = h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS', target: 10 });
  assert.ok(await waitFor(h, () => request), 'content.js must fall back to the RPC');
  w.dispatchEvent(new w.MessageEvent('message', {
    origin: 'https://www.youtube.com',
    source: w,
    data: { type: 'YCR_YT_CONTEXT', requestId: request.requestId, error: null, payload: {
      videoId: vid('stA5'), playerVideoId: vid('stA5'), apiKey: 'k', context: {},
      initialData: makeInitialData({ topToken: A_TOP, newestToken: A_NEW }), category: 'Education', keywords: ['ai'],
    } },
  }));
  const res = await run;
  assert.equal(h.pendingFetches.length, 0, 'no API fetch with another video\'s tokens');
  assert.equal(res.ok, true);
  assert.equal(res.state.fetchMethod, 'dom');
  assert.ok(res.state.comments.every((c) => /VIDEO_B/.test(c.text)));
  assert.equal(res.state.category, null);
});
