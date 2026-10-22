'use strict';
// DOM-scroll comment fallback must restore the user's scroll position
// instantly afterwards: no smooth scroll + scrollY polling + forced
// scrollTo(0) (which yanked the user to the top and usually just timed out).

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadContent, vid } = require('../helpers/load-content');

const T30 = 'x'.repeat(30);

test('dom-fallback: scroll position is restored to where the user was, once, instantly, with no polling', async (t) => {
  const videoId = vid('scr1');
  const h = await loadContent({ t, videoId, title: 'Scroll Restore' });
  try {
  h.seedYtContext({ topToken: T30, newestToken: T30 });
  const { window, document } = h;

  // Enough rendered comments that the DOM scrape loop exits immediately.
  // Each carries its timestamp permalink, the way YouTube renders them —
  // the scrape only uses threads it can trace to this video (see
  // dom-thread-provenance.test.js).
  for (let i = 0; i < 25; i++) {
    const t = document.createElement('ytd-comment-thread-renderer');
    t.innerHTML = `<span id="published-time-text"><a href="/watch?v=${videoId}&lc=Ugx${i}">1 day ago</a></span>`
      + `<span id="content-text">dom comment ${i}</span><span id="vote-count-middle">${i}</span>`;
    document.body.appendChild(t);
  }

  Object.defineProperty(window, 'scrollY', { configurable: true, get: () => 120 });
  const scrollToCalls = [];
  window.scrollTo = (opts) => { scrollToCalls.push(opts); };
  window.scrollBy = () => {};

  const run = h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS', target: 10 });
  await h.tick(10);
  // Make the API path fail so the DOM fallback runs.
  h.rejectFetch(new Error('api down (top)'));
  await h.tick(10);
  h.rejectFetch(new Error('api down (newest)'));

  const timerDelays = [];
  const realSetTimeout = window.setTimeout;
  window.setTimeout = function (fn, ms, ...rest) { timerDelays.push(ms); return realSetTimeout.call(this, fn, ms, ...rest); };

  const res = await run;
  assert.equal(res.ok, true);
  assert.equal(res.state.fetchMethod, 'dom');

  const restores = scrollToCalls.filter((c) => c && c.top === 120);
  assert.equal(restores.length, 1, `scrollTo must be called exactly once with top:120, got ${JSON.stringify(scrollToCalls)}`);
  assert.equal(restores[0].behavior, 'instant');
  const last = scrollToCalls[scrollToCalls.length - 1];
  assert.ok(last.top === 120 && last.behavior === 'instant', 'the restore must be the final scroll');
  assert.equal(scrollToCalls.filter((c) => c && c.behavior === 'smooth').length, 0, 'no smooth scroll-back (it raced reflow and needed polling)');
  assert.ok(!timerDelays.includes(100), `no scroll-back polling timers may be scheduled (saw delays ${JSON.stringify(timerDelays)})`);
  } finally {
    await h.close();
  }
});
