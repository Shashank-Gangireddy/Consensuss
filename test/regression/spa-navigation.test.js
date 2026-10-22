'use strict';
// content.js runs in the ISOLATED world (manifest.json marks only
// page-bridge.js as "world":"MAIN"), so wrapping history.pushState there
// never sees YouTube's own calls. Navigation must come from YouTube's
// yt-navigate-* events and the 1s poll instead.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadContent, vid } = require('../helpers/load-content');

test('spa-nav: manifest runs content.js in the isolated world (so a history hook would be dead code)', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'manifest.json'), 'utf8'));
  const entry = manifest.content_scripts.find((c) => c.js.includes('content.js'));
  assert.ok(entry);
  assert.notEqual(entry.world, 'MAIN');
});

test('spa-nav: content.js does not patch history.pushState/replaceState', async (t) => {
  const h = await loadContent({ t, videoId: vid('nav1'), title: 'Nav One' });
  try {
    const proto = h.window.History.prototype;
    assert.equal(h.window.history.pushState, proto.pushState);
    assert.equal(h.window.history.replaceState, proto.replaceState);
  } finally {
    await h.close();
  }
});

test('spa-nav: a URL change announced by yt-navigate-finish resets state for the new video', async (t) => {
  const h = await loadContent({ t, videoId: vid('nav2'), title: 'Nav Two' });
  try {
    const next = vid('nav3');
    h.document.querySelector('#title h1 yt-formatted-string').textContent = 'Nav Three';
    h.window.history.pushState({}, '', `/watch?v=${next}`);
    h.document.dispatchEvent(new h.window.Event('yt-navigate-finish'));
    // The title is only ever taken from the page bridge, bound to a video
    // id (see title-video-binding.test.js), so the bridge has to publish
    // for the new video before the state can carry its title.
    h.publishContextFor(next, { title: 'Nav Three' });
    await h.tick(300);
    const st = (await h.sendRuntimeMessage({ type: 'GET_STATE' })).state;
    assert.equal(st.videoId, next);
    assert.equal(st.title, 'Nav Three');
    assert.ok(h.document.getElementById('ycr-badge'), 'badge must be mounted for the new video');
  } finally {
    await h.close();
  }
});
