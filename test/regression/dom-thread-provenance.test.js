'use strict';
// Regression: the DOM-scroll comment fallback used to keep any comment
// thread whose permalink it could not read ("unknown layout"), which is
// indistinguishable from the previous video's threads still sitting in the
// DOM right after an SPA navigation — or from the same threads caught
// mid-render, before YouTube has attached their timestamp permalink. That
// was the last way another video's comments could reach an analysis.
//
// Fix under test: a thread is used only when its permalink names the video
// being scraped. If threads exist but NONE of them can be traced to any
// video (a markup change, not a timing window), the scrape fails loudly
// instead of returning comments whose provenance is unknown.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadContent, vid } = require('../helpers/load-content');

// Collapses content.js's own sleeps (scroll pauses, context polling) so the
// 25-attempt scroll loop runs in milliseconds.
function collapseTimers(h) {
  const w = h.window;
  const real = w.setTimeout;
  w.setTimeout = (fn, ms, ...rest) => real(fn, 0, ...rest);
}

function stubScrolling(h) {
  h.window.scrollTo = () => {};
  h.window.scrollBy = () => {};
}

// `permalinkVideoId: null` renders a thread with no timestamp permalink —
// a thread mid-render, or the previous video's leftovers.
function addThreads(h, { label, count, permalinkVideoId }) {
  for (let i = 0; i < count; i++) {
    const el = h.document.createElement('ytd-comment-thread-renderer');
    const stamp = permalinkVideoId
      ? `<span id="published-time-text"><a href="/watch?v=${permalinkVideoId}&lc=Ugx${label}${i}">1 day ago</a></span>`
      : '<span id="published-time-text">1 day ago</span>';
    el.innerHTML = `${stamp}<span id="content-text">${label} dom comment ${i}</span><span id="vote-count-middle">${i}</span>`;
    h.document.body.appendChild(el);
  }
}

test('dom provenance: threads with no permalink are not scraped when the current video\'s threads are', { timeout: 15000 }, async (t) => {
  const videoB = vid('dpB1');
  const h = await loadContent({ t, videoId: videoB, title: 'Video B' });
  h.seedYtContext({ title: 'Video B' });
  // Leftovers from the previous video, still in the DOM and not yet
  // (re)rendered with their permalink — unattributable.
  addThreads(h, { label: 'VIDEO_A', count: 8, permalinkVideoId: null });
  addThreads(h, { label: 'VIDEO_B', count: 25, permalinkVideoId: videoB });
  collapseTimers(h);
  stubScrolling(h);

  const res = await h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS', target: 10 });
  assert.equal(res.ok, true);
  assert.equal(res.state.fetchMethod, 'dom');
  assert.ok(res.state.comments.length > 0, 'the current video\'s own threads must still be scraped');
  assert.ok(
    res.state.comments.every((c) => /VIDEO_B/.test(c.text)),
    'a thread that cannot be traced to this video must not be scraped'
  );
});

test('dom provenance: a page where no thread can be traced to any video fails instead of guessing', { timeout: 15000 }, async (t) => {
  const videoB = vid('dpB2');
  const h = await loadContent({ t, videoId: videoB, title: 'Video B' });
  h.seedYtContext({ title: 'Video B' });
  // Markup change: nothing carries a permalink any more.
  addThreads(h, { label: 'UNTRACEABLE', count: 25, permalinkVideoId: null });
  collapseTimers(h);
  stubScrolling(h);

  const res = await h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS', target: 10 });
  assert.equal(res.ok, false, 'comments of unknown provenance must not be accepted');
  assert.match(res.error, /which video/i);
  const st = (await h.sendRuntimeMessage({ type: 'GET_STATE' })).state;
  assert.deepEqual([...st.comments], [], 'nothing may be stored from an untraceable page');
  assert.equal(st.status, 'error');
});

test('dom provenance: a video with no comments at all is not treated as untraceable', { timeout: 15000 }, async (t) => {
  const videoB = vid('dpB3');
  const h = await loadContent({ t, videoId: videoB, title: 'Video B' });
  h.seedYtContext({ title: 'Video B' });
  collapseTimers(h);
  stubScrolling(h);

  const res = await h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS', target: 10 });
  assert.equal(res.ok, true, 'an empty comment section is a legitimate outcome, not a failure');
  assert.equal(res.state.fetchMethod, 'dom');
  assert.deepEqual([...res.state.comments], []);
});

test('dom provenance: only another video\'s threads on the page yields nothing, not that video\'s comments', { timeout: 15000 }, async (t) => {
  const videoA = vid('dpA4');
  const videoB = vid('dpB4');
  const h = await loadContent({ t, videoId: videoB, title: 'Video B' });
  h.seedYtContext({ title: 'Video B' });
  addThreads(h, { label: 'VIDEO_A', count: 25, permalinkVideoId: videoA });
  collapseTimers(h);
  stubScrolling(h);

  const res = await h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS', target: 10 });
  assert.equal(res.ok, true);
  assert.deepEqual([...res.state.comments], [], 'A\'s threads must contribute nothing to B');
});
