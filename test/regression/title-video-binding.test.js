'use strict';
// Regression: the TITLE sent for analysis could belong to a previously
// watched video (history row with video id X carrying video Y's title).
//
// The comment tokens and category/keywords were bound to a video id in
// 3.9.2, but the title was still a pure DOM heuristic: getTitle() read
// whatever <h1> happened to be mounted, and the retry chain accepted a
// candidate merely because it differed from the last confirmed title —
// and on its final attempt accepted it unconditionally, then latched, so
// the previous video's title could never be corrected.
//
// Fix under test: the bridge publishes the player response's own title
// (videoDetails.title), owned by playerVideoId, and that is the ONLY
// title content.js stores/sends. An analysis whose title cannot be bound
// to the video being analyzed fails loudly instead of sending a title
// from another video.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadContent, vid } = require('../helpers/load-content');

const T30 = 'T'.repeat(30);

async function waitFor(h, cond, tries = 400) {
  for (let i = 0; i < tries && !cond(); i++) await h.tick(10);
  return cond();
}

// Collapses content.js's own sleeps (context polling, title gate, DOM
// scroll pauses) to 0ms so the fallback paths run in milliseconds.
function collapseTimers(h) {
  const w = h.window;
  const real = w.setTimeout;
  w.setTimeout = (fn, ms, ...rest) => real(fn, 0, ...rest);
}

// Navigates without touching the title DOM — i.e. YouTube updated the URL
// but the <h1> still shows the PREVIOUS video's title, the exact window in
// which the leak happened.
function navigateKeepingStaleTitleDom(h, newVideoId) {
  h.window.history.pushState({}, '', `/watch?v=${newVideoId}`);
  h.document.dispatchEvent(new h.window.Event('yt-navigate-finish'));
}

function titleInDom(h) {
  return h.document.querySelector('#title h1 yt-formatted-string').textContent;
}

// Drives a full ANALYZE: resolves both comment-pool fetches, then returns
// the ANALYZE_CLAIM payload content.js sent (or null if it never sent one).
async function analyzeAndCaptureClaim(h) {
  const run = h.sendRuntimeMessage({ type: 'ANALYZE' });
  if (await waitFor(h, () => h.pendingFetches.length === 1, 120)) {
    h.resolveFetch(h.makeCommentsPage(5, 'TOP'));
    if (await waitFor(h, () => h.pendingFetches.length === 1, 120)) {
      h.resolveFetch(h.makeCommentsPage(5, 'NEW'));
    }
  }
  const arrived = await waitFor(h, () => h.countPending('ANALYZE_CLAIM') === 1, 200);
  if (!arrived) return { claim: null, res: await run };
  const claim = h.pendingMessages.find((m) => m.type === 'ANALYZE_CLAIM').payload;
  h.resolveMessage('ANALYZE_CLAIM', { ok: true, result: { rating: 6, verdict: 'Mixed', summary: 's' } });
  return { claim, res: await run };
}

test('title binding: the bridge title is sent, not the stale title still in the DOM', { timeout: 20000 }, async (t) => {
  const videoA = vid('tvbA1');
  const videoB = vid('tvbB1');
  const h = await loadContent({ t, videoId: videoA, title: 'Video A Title' });
  h.seedYtContext({ topToken: T30, newestToken: T30 });

  const a = await analyzeAndCaptureClaim(h);
  assert.equal(a.claim.videoId, videoA);
  assert.equal(a.claim.title, 'Video A Title');

  // SPA nav to B: URL moved, <h1> still shows A's title (YouTube's own
  // ordering), bridge republishes for B with B's real title.
  navigateKeepingStaleTitleDom(h, videoB);
  await h.tick(20);
  assert.equal(titleInDom(h), 'Video A Title', 'precondition: the DOM still holds A\'s title');
  // Give the title machinery as long as it wants (the old retry chain ran
  // 3.2s and then accepted whatever the DOM showed) before analyzing —
  // this is the real-world sequence: land on B, wait, click.
  await h.tick(3600);
  h.publishContextFor(videoB, { topToken: T30, newestToken: T30, title: 'Real B Title' });

  const b = await analyzeAndCaptureClaim(h);
  assert.equal(b.claim.videoId, videoB);
  assert.equal(b.claim.title, 'Real B Title', 'B must be analyzed under B\'s own title');
});

test('title binding: an unbindable title fails the analysis instead of sending another video\'s title', { timeout: 20000 }, async (t) => {
  const videoA = vid('tvbA2');
  const videoB = vid('tvbB2');
  const h = await loadContent({ t, videoId: videoA, title: 'Video A Title' });
  h.seedYtContext({ topToken: T30, newestToken: T30 });
  await h.tick(20);

  // Nav to B; the bridge never catches up (keeps publishing A's context)
  // and the <h1> never updates either.
  navigateKeepingStaleTitleDom(h, videoB);
  await h.tick(20);
  h.publishContextFor(videoA, { topToken: T30, newestToken: T30, title: 'Video A Title' });
  collapseTimers(h);
  h.window.scrollTo = () => {};
  h.window.scrollBy = () => {};

  // Resolve as soon as EITHER the analysis gives up or it (wrongly) tries
  // to send a claim — never hang waiting for a claim response.
  let res = null;
  h.sendRuntimeMessage({ type: 'ANALYZE' }).then((r) => { res = r; });
  await waitFor(h, () => res || h.countPending('ANALYZE_CLAIM') > 0, 600);
  assert.equal(h.countPending('ANALYZE_CLAIM'), 0, 'no analysis may be sent without a title bound to this video');
  assert.ok(res, 'the analysis must settle');
  // Analysis failures surface on the state (status/error), the way the
  // badge and popup read them — the message handler itself still answers.
  assert.equal(res.state.status, 'error');
  assert.match(res.state.error, /title/i, 'the failure must name the unconfirmed title');

  // Well past the old 3.2s retry chain, which used to accept the stale
  // title on its last attempt and latch it forever.
  await h.tick(4000);
  const st = (await h.sendRuntimeMessage({ type: 'GET_STATE' })).state;
  assert.notEqual(st.title, 'Video A Title', 'A\'s title must never become B\'s title');
  assert.notEqual(st.titleVideoId, videoB);
});

test('title binding: A -> B -> C, where B\'s title was never confirmed, still analyzes C as C', { timeout: 20000 }, async (t) => {
  const videoA = vid('tvbA3');
  const videoB = vid('tvbB3');
  const videoC = vid('tvbC3');
  const h = await loadContent({ t, videoId: videoA, title: 'Video A Title' });
  h.seedYtContext({ topToken: T30, newestToken: T30 });
  await h.tick(20);

  // Pass through B fast: its <h1> renders, but no bridge publish for B
  // ever lands, so B's title is never confirmed.
  h.navigateTo(videoB, 'Video B Title');
  await h.tick(20);

  // On to C before B settled; the <h1> still shows B's title. Under the
  // old heuristic this was accepted as C's title (it differed from the
  // last confirmed title, A's).
  navigateKeepingStaleTitleDom(h, videoC);
  await h.tick(20);
  assert.equal(titleInDom(h), 'Video B Title', 'precondition: the DOM still holds B\'s title');
  await h.tick(3600); // old chain's final attempt latched the stale DOM title here
  h.publishContextFor(videoC, { topToken: T30, newestToken: T30, title: 'Video C Title' });

  const c = await analyzeAndCaptureClaim(h);
  assert.equal(c.claim.videoId, videoC);
  assert.equal(c.claim.title, 'Video C Title');
});

test('title binding: revisiting the same video id re-binds the identical title (no false rejection)', { timeout: 20000 }, async (t) => {
  const videoA = vid('tvbA4');
  const videoB = vid('tvbB4');
  const h = await loadContent({ t, videoId: videoA, title: 'Video A Title' });
  h.seedYtContext({ topToken: T30, newestToken: T30 });
  const first = await analyzeAndCaptureClaim(h);
  assert.equal(first.claim.title, 'Video A Title');

  h.navigateTo(videoB, 'Video B Title');
  await h.tick(20);
  h.navigateTo(videoA, 'Video A Title');
  await h.tick(20);
  h.publishContextFor(videoA, { topToken: T30, newestToken: T30, title: 'Video A Title' });

  const again = await analyzeAndCaptureClaim(h);
  assert.equal(again.claim.videoId, videoA);
  assert.equal(again.claim.title, 'Video A Title');
});

test('title binding: state.title is empty (not the previous title) until the bridge confirms', { timeout: 20000 }, async (t) => {
  const videoA = vid('tvbA5');
  const videoB = vid('tvbB5');
  const h = await loadContent({ t, videoId: videoA, title: 'Video A Title' });
  h.seedYtContext({ topToken: T30, newestToken: T30 });
  await h.tick(300); // the retry chain binds it on one of its early attempts
  let st = (await h.sendRuntimeMessage({ type: 'GET_STATE' })).state;
  assert.equal(st.title, 'Video A Title');
  assert.equal(st.titleVideoId, videoA);

  navigateKeepingStaleTitleDom(h, videoB);
  await h.tick(100);
  st = (await h.sendRuntimeMessage({ type: 'GET_STATE' })).state;
  assert.equal(st.title, '', 'a title that cannot be attributed to B must not be shown as B\'s');
  assert.equal(st.titleVideoId, null);

  h.publishContextFor(videoB, { topToken: T30, newestToken: T30, title: 'Real B Title' });
  await h.tick(1500); // the retry chain keeps trying until the publish lands
  st = (await h.sendRuntimeMessage({ type: 'GET_STATE' })).state;
  assert.equal(st.title, 'Real B Title');
  assert.equal(st.titleVideoId, videoB);
});
