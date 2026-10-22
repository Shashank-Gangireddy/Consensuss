'use strict';
// Loads content.js into a real jsdom window (not a vm sandbox — content.js
// touches document/window/location/history/MutationObserver too heavily for
// that) with a fully controllable chrome.runtime and window.fetch, so
// regression tests can drive REAL async races (navigate mid-scrape,
// mid-analysis, etc.) deterministically instead of relying on wall-clock
// timing.
//
// Design choices that make races deterministic instead of flaky:
//   - window.fetch is a manual "deferred" mock: each call returns a promise
//     that stays pending until the test explicitly resolves it (via the
//     returned `pendingFetches` queue). This lets a test start a scrape,
//     assert it's in-flight, THEN navigate, THEN resolve the fetch — with
//     no reliance on real timers/sleeps racing against assertions.
//   - chrome.runtime.sendMessage is the same deferred pattern, keyed by
//     message type, so ANALYZE_CLAIM / GET_CACHED_ANALYSIS can each be
//     held open and resolved on command.
//   - The page-bridge.js handshake is bypassed entirely by pre-seeding
//     document.documentElement.dataset.ycrContext with a valid payload, so
//     getYtContext() resolves on its first synchronous attempt (delay 0) —
//     no real postMessage round-trip or retry sleeps involved.

const fs = require('node:fs');
const path = require('node:path');
const { after } = require('node:test');
const { JSDOM } = require('jsdom');

// Every harness that hasn't been closed yet. content.js starts a real 1s
// navigation poll and a MutationObserver per window; a test that throws
// before its own cleanup would leave them running and `node --test` would
// never exit. Two layers make cleanup independent of test success:
//   1. loadContent({ t }) registers t.after(close) on the test itself, so
//      the window is torn down when that test ends, pass or fail;
//   2. a file-level after() hook closes anything still open as a backstop
//      (e.g. a test that forgot to pass `t`).
const openHarnesses = new Set();
after(async () => {
  await Promise.all([...openHarnesses].map((h) => h.close()));
});

const ROOT = path.join(__dirname, '..', '..');

// Stand-in for YouTube's INNERTUBE_API_KEY. Built from parts so no
// secret-shaped literal lives in the repo.
const FAKE_INNERTUBE_KEY = ['fake', 'innertube', 'key'].join('-');

// A syntactically valid 11-char YouTube-shaped video id generator so tests
// can mint as many distinct ids as they need without colliding.
function vid(label) {
  // Pad/truncate to exactly 11 chars from the allowed charset.
  const base = ('V' + label + '00000000000').slice(0, 11);
  return base.replace(/[^A-Za-z0-9_-]/g, '0');
}

// Builds a minimal-but-valid ytInitialData shape with a "Top comments" /
// "Newest first" sort sub-menu, so findCommentSortTokens() resolves both
// pool tokens directly, on the first call, with no retry-sleep loop.
function makeInitialData({ topToken, newestToken }) {
  return {
    engagementPanels: [
      {
        engagementPanelSectionListRenderer: {
          panelIdentifier: 'comment-panel',
          header: {
            engagementPanelTitleHeaderRenderer: {
              contextualInfo: { simpleText: '42' },
              menu: {
                sortFilterSubMenuRenderer: {
                  subMenuItems: [
                    { title: { simpleText: 'Top comments' }, serviceEndpoint: { continuationCommand: { token: topToken } } },
                    { title: { simpleText: 'Newest first' }, serviceEndpoint: { continuationCommand: { token: newestToken } } },
                  ],
                },
              },
            },
          },
        },
      },
    ],
  };
}

// Builds one "next" endpoint response page containing `n` distinct
// comments and no further continuation (nextToken stays null so the pool
// fetch loop ends after exactly one page/one fetch call).
function makeCommentsPage(n, labelPrefix) {
  return {
    onResponseReceivedEndpoints: [
      {
        reloadContinuationItemsCommand: {
          continuationItems: Array.from({ length: n }, (_, i) => ({
            commentThreadRenderer: {
              comment: {
                commentRenderer: {
                  contentText: { simpleText: `${labelPrefix} comment number ${i} with enough distinct words to survive dedup` },
                  voteCount: { simpleText: String(i) },
                },
              },
            },
          })),
        },
      },
    ],
  };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// Pass the node:test context as `t` so the harness closes itself when the
// test ends, even if an assertion throws first.
async function loadContent({ t, videoId = vid('init'), title = 'Initial Video Title', beforeLoad } = {}) {
  // Mirrors YouTube's nesting: the badge observer scopes to the title
  // anchor's parent (#above-the-fold), not document.body, so tests can
  // exercise that container being swapped out wholesale.
  const html = `<!doctype html><html><body>
    <ytd-watch-metadata><div id="above-the-fold">
      <div id="title"><h1><yt-formatted-string>${title}</yt-formatted-string></h1></div>
    </div></ytd-watch-metadata>
  </body></html>`;
  const dom = new JSDOM(html, {
    url: `https://www.youtube.com/watch?v=${videoId}`,
    runScripts: 'dangerously',
    pretendToBeVisual: true,
  });
  const { window } = dom;

  // ---- chrome.runtime mock: deferred, keyed by message type ----
  const pendingMessages = []; // { type, payload, resolve, reject }
  const messageListeners = [];
  window.chrome = {
    runtime: {
      id: 'fakeextensionid0000000000000000',
      sendMessage(msg) {
        const d = deferred();
        pendingMessages.push({ type: msg.type, payload: msg.payload, resolve: d.resolve, reject: d.reject });
        return d.promise;
      },
      onMessage: {
        addListener(fn) { messageListeners.push(fn); },
      },
    },
  };

  // ---- window.fetch mock: deferred, FIFO queue ----
  const pendingFetches = []; // { url, opts, resolve, reject }
  window.fetch = (url, opts) => {
    const d = deferred();
    pendingFetches.push({ url, opts, resolve: d.resolve, reject: d.reject });
    return d.promise;
  };

  // ---- badge click capture ----
  // onBadgeClick ignores untrusted (script-dispatched) events, and jsdom
  // always marks dispatchEvent() events untrusted. Capture the handler
  // content.js attaches to the badge so tests can invoke it with a
  // trusted-shaped event, the way a real user click would arrive.
  let badgeClickHandler = null;
  const origAdd = window.EventTarget.prototype.addEventListener;
  window.EventTarget.prototype.addEventListener = function (type, fn, opts) {
    if (type === 'click' && this && this.id === 'ycr-badge') badgeClickHandler = fn;
    return origAdd.call(this, type, fn, opts);
  };

  // Optional hook to shape the page before content.js runs (e.g. leave a
  // badge behind from an earlier, now-orphaned injection).
  if (typeof beforeLoad === 'function') beforeLoad(window);

  const scriptSrc = fs.readFileSync(path.join(ROOT, 'content.js'), 'utf8');
  window.eval(scriptSrc);
  // content.js's IIFE runs synchronously through checkForNavigation()'s
  // first pass at load; give any immediately-scheduled microtasks/0ms
  // setTimeouts (e.g. the title-confirmation attempts array's delay-0
  // entry) a tick to settle before tests start asserting.
  await new Promise((r) => setTimeout(r, 10));

  let closed = null;
  const harness = {
    dom,
    window,
    document: window.document,
    pendingMessages,
    pendingFetches,
    // Invokes content.js's own chrome.runtime.onMessage listener directly
    // (the same path popup.js/dashboard.js drive it through), bypassing
    // the isTrusted-gated badge click handler entirely — this is how
    // tests trigger SCRAPE_COMMENTS/ANALYZE/REDO_WITH_NOTE deterministically.
    // Returns a promise that resolves with whatever sendResponse was
    // called with (mirrors chrome.runtime.sendMessage's real contract).
    sendRuntimeMessage(msg, sender = { id: 'fakeextensionid0000000000000000' }) {
      return new Promise((resolve) => {
        const listener = messageListeners[messageListeners.length - 1];
        if (!listener) throw new Error('content.js has not registered an onMessage listener yet');
        listener(msg, sender, resolve);
      });
    },
    // Simulates a genuine user click on the on-page badge. Returns the
    // handler's promise (onBadgeClick is async).
    trustedBadgeClick() {
      if (!badgeClickHandler) throw new Error('badge click handler not captured');
      return badgeClickHandler({ isTrusted: true });
    },
    // Resolves the next pending sendMessage of a given type (FIFO within
    // that type) with `value`. Throws if none is queued — surfaces test
    // bugs (wrong expected call count) loudly instead of hanging.
    resolveMessage(type, value) {
      const idx = pendingMessages.findIndex((m) => m.type === type);
      if (idx === -1) throw new Error(`No pending sendMessage of type ${type} to resolve`);
      const [m] = pendingMessages.splice(idx, 1);
      m.resolve(value);
    },
    rejectMessage(type, err) {
      const idx = pendingMessages.findIndex((m) => m.type === type);
      if (idx === -1) throw new Error(`No pending sendMessage of type ${type} to reject`);
      const [m] = pendingMessages.splice(idx, 1);
      m.reject(err);
    },
    countPending(type) {
      return pendingMessages.filter((m) => m.type === type).length;
    },
    // Resolves the OLDEST pending fetch call with a JSON-able body.
    resolveFetch(body) {
      if (!pendingFetches.length) throw new Error('No pending fetch to resolve');
      const f = pendingFetches.shift();
      f.resolve({ ok: true, status: 200, json: async () => body });
    },
    rejectFetch(err) {
      if (!pendingFetches.length) throw new Error('No pending fetch to reject');
      const f = pendingFetches.shift();
      f.reject(err);
    },
    // Seeds the DOM attribute page-bridge.js would normally publish, so
    // getYtContext() resolves immediately without any postMessage RPC.
    //
    // videoId / playerVideoId mirror what the bridge publishes: the video
    // the initialData (comment tokens) belongs to, and the video the
    // player response (category/keywords/title) belongs to. Both default
    // to the video currently in the URL, i.e. a bridge that is up to date.
    // Pass a different id to simulate a stale publish after SPA nav.
    //
    // `title` is the authoritative title the bridge reads out of the
    // player response (videoDetails.title) — it is the ONLY title
    // content.js will send for analysis, and it is owned by
    // playerVideoId. Defaults to whatever the title DOM currently shows,
    // i.e. a bridge in agreement with the page.
    seedYtContext({ topToken, newestToken, category = null, keywords = [], videoId, playerVideoId, title } = {}) {
      const current = new window.URL(window.location.href).searchParams.get('v');
      if (videoId === undefined) videoId = current;
      if (playerVideoId === undefined) playerVideoId = videoId;
      if (title === undefined) {
        const h1 = window.document.querySelector('#title h1 yt-formatted-string');
        title = h1 ? h1.textContent.trim() : '';
      }
      const payload = {
        videoId,
        playerVideoId,
        apiKey: FAKE_INNERTUBE_KEY,
        context: {},
        initialData: makeInitialData({ topToken, newestToken }),
        title,
        category,
        keywords,
        description: '',
      };
      window.document.documentElement.dataset.ycrContext = JSON.stringify({ payload });
    },
    // Publishes a context that belongs to `videoId` (tokens, category and
    // keywords all bound to that video), regardless of the current URL.
    publishContextFor(videoId, opts = {}) {
      harness.seedYtContext({ ...opts, videoId, playerVideoId: opts.playerVideoId === undefined ? videoId : opts.playerVideoId });
    },
    navigateTo(newVideoId, newTitle) {
      // Update the title DOM BEFORE navigating (mirrors YouTube's own
      // ordering being unreliable — content.js is specifically designed to
      // tolerate the title lagging the URL, see lastConfirmedTitle logic)
      // — here we update it in lockstep for test simplicity/determinism
      // unless a test explicitly wants to exercise the lag.
      if (newTitle) {
        const h1 = window.document.querySelector('#title h1 yt-formatted-string');
        if (h1) h1.textContent = newTitle;
      }
      window.history.pushState({}, '', `/watch?v=${newVideoId}`);
      // YouTube announces SPA transitions with yt-navigate-finish; that (and
      // the 1s poll) is how content.js learns about them — it runs in the
      // isolated world and cannot observe the page's pushState calls.
      window.document.dispatchEvent(new window.Event('yt-navigate-finish'));
    },
    async tick(ms = 5) {
      await new Promise((r) => setTimeout(r, ms));
    },
    // Tears down the jsdom window. Idempotent. Runs automatically at the
    // end of the test when loadContent() got `t` (and at file end as a
    // backstop); explicit calls are still fine. content.js registers a real setInterval
    // (the 1s navigation poll) and a MutationObserver against this
    // window's document — left running, they keep the process's event
    // loop alive indefinitely and `node --test` never exits.
    close() {
      if (!closed) {
        openHarnesses.delete(harness);
        closed = closeWindow();
      }
      return closed;
    },
    vid,
    makeCommentsPage,
  };

  async function closeWindow() {
    // Let any already-queued MutationObserver microtask callbacks AND
    // the requestAnimationFrame-debounced badge re-check content.js
    // schedules from them (see content.js's badge re-mount observer)
    // deliver BEFORE tearing down — closing while either is still
    // pending makes it fire against a half-torn-down window (jsdom
    // nulls internal state on close()), which throws a benign but
    // noisy "Cannot read properties of null" from content.js's own
    // isWatchPage()/location read inside that stale callback, and
    // node:test's uncaughtException detection flags it as if it were a
    // real test failure even though it starts and completes entirely
    // after the test's own assertions already passed. jsdom's rAF
    // shim runs on a ~16ms internal timer, so a couple of animation
    // frames' worth of margin is enough to guarantee it has already
    // fired.
    await new Promise((r) => setTimeout(r, 50));
    try {
      window.close();
    } catch {
      // ignore — see above; window.close() itself can also legitimately
      // race a final in-flight microtask despite the flush above.
    }
  }

  openHarnesses.add(harness);
  if (t && typeof t.after === 'function') t.after(() => harness.close());
  return harness;
}

module.exports = { loadContent, vid, makeInitialData, makeCommentsPage };
