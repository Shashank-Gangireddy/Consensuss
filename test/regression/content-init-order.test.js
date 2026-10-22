'use strict';
// A1 — content.js used to build its very first state object
// (`let state = freshState()`) before `const YOUTUBE_VIDEO_ID_RE` was
// initialised. getVideoId() hit the temporal dead zone, its try/catch
// swallowed the ReferenceError, and the first state silently had
// videoId: null — every load then took the "new video" reset path.
//
// This test loads content.js with the V8 debugger set to pause on ALL
// exceptions (caught ones included) and asserts that loading the script
// throws nothing. Behavioural: it observes the swallowed error itself,
// not the source text.

const test = require('node:test');
const assert = require('node:assert/strict');
const inspector = require('node:inspector');
const { loadContent, vid } = require('../helpers/load-content');

test('content.js initialises its first state without a swallowed exception (no TDZ on the video-id regex)', async (t) => {
  const session = new inspector.Session();
  session.connect();
  const thrown = [];
  session.on('Debugger.paused', ({ params }) => {
    if (params.reason === 'exception' || params.reason === 'promiseRejection') {
      const d = params.data || {};
      thrown.push(`${d.className || ''}: ${d.description || ''}`.split('\n')[0]);
    }
    session.post('Debugger.resume');
  });
  const post = (method, params) => new Promise((res, rej) => session.post(method, params, (err, r) => (err ? rej(err) : res(r))));
  await post('Debugger.enable');
  await post('Debugger.setPauseOnExceptions', { state: 'all' });

  let h;
  try {
    h = await loadContent({ t, videoId: vid('initorder') });
  } finally {
    await post('Debugger.setPauseOnExceptions', { state: 'none' });
    await post('Debugger.disable');
    session.disconnect();
  }

  const fromContent = thrown.filter((s) => /ReferenceError/.test(s));
  assert.deepEqual(fromContent, [], `loading content.js must not throw (even if caught): ${fromContent.join(' | ')}`);

  // And the live state is for the URL's video.
  const resp = await h.sendRuntimeMessage({ type: 'GET_STATE' });
  assert.equal(resp.state.videoId, vid('initorder'));
});

// With the first state now built for the URL's video, loading content.js
// no longer goes through the "new video" reset — which used to be what
// removed a badge left behind by an earlier injection (e.g. the extension
// was reloaded and the popup re-injected content.js into an open tab). That
// orphaned badge's click handler belongs to a dead script, so it must still
// be replaced by one this script owns.
test('content.js replaces a badge left on the page by an earlier injection', async (t) => {
  const h = await loadContent({
    t,
    videoId: vid('orphan'),
    beforeLoad(window) {
      const stale = window.document.createElement('div');
      stale.id = 'ycr-badge';
      stale.className = 'ycr-badge ycr-good';
      stale.textContent = '9/10 — Confirmed';
      window.document.querySelector('#title').insertAdjacentElement('afterend', stale);
    },
  });
  const badges = h.document.querySelectorAll('#ycr-badge');
  assert.equal(badges.length, 1);
  assert.equal(badges[0].textContent, 'Rate this claim', 'the stale badge text must not survive');
  // The live badge is wired to this script's click handler.
  h.seedYtContext({ topToken: 'T'.repeat(30), newestToken: 'N'.repeat(30) });
  h.trustedBadgeClick();
  await h.tick(20);
  assert.ok(h.pendingFetches.length > 0, 'clicking the badge must start this script\'s scrape');
});
