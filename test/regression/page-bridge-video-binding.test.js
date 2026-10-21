'use strict';
// page-bridge.js must say which video the published context belongs to,
// and prefer YouTube's live SPA data over window.ytInitialData (which can
// stay on the previous video after in-app navigation).

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPageBridge } = require('../helpers/load-page-bridge');
const { makeInitialData } = require('../helpers/load-content');

const A = 'AAAAAAAAAAA';
const B = 'BBBBBBBBBBB';
const A_TOP = 'A_TOP_TOKEN_'.padEnd(30, 'a');
const B_TOP = 'B_TOP_TOKEN_'.padEnd(30, 'b');

function watchData(videoId, token) {
  return { ...makeInitialData({ topToken: token, newestToken: token }), currentVideoEndpoint: { watchEndpoint: { videoId } } };
}
function playerResponse(videoId, category) {
  return { videoDetails: { videoId, keywords: [category] }, microformat: { playerMicroformatRenderer: { category, description: { simpleText: 'd' + videoId } } } };
}
function republish(b) {
  b.dispatch({ type: 'YCR_REQUEST_PUBLISH' }, { origin: 'https://www.youtube.com', source: b.window });
  return JSON.parse(b.document.documentElement.dataset.ycrContext).payload;
}

test('bridge: stale ytInitialData (A) + live page-manager data (B) on /watch?v=B publishes B with B\'s tokens', { timeout: 15000 }, (t) => {
  const b = loadPageBridge({ t, url: `https://www.youtube.com/watch?v=${B}` });
  b.window.ytInitialData = watchData(A, A_TOP);
  b.window.ytInitialPlayerResponse = playerResponse(A, 'Education');
  const pm = b.document.createElement('ytd-page-manager');
  pm.getCurrentData = () => ({ response: watchData(B, B_TOP), playerResponse: playerResponse(B, 'Gaming') });
  b.document.body.appendChild(pm);
  const player = b.document.createElement('div');
  player.id = 'movie_player';
  player.getPlayerResponse = () => playerResponse(B, 'Gaming');
  b.document.body.appendChild(player);

  const p = republish(b);
  assert.equal(p.videoId, B);
  assert.equal(p.playerVideoId, B);
  assert.ok(JSON.stringify(p.initialData).includes(B_TOP));
  assert.ok(!JSON.stringify(p.initialData).includes(A_TOP));
  assert.equal(p.category, 'Gaming');
});

test('bridge: ytd-watch-flexy data is used when page-manager has nothing matching', { timeout: 15000 }, (t) => {
  const b = loadPageBridge({ t, url: `https://www.youtube.com/watch?v=${B}` });
  b.window.ytInitialData = watchData(A, A_TOP);
  const flexy = b.document.createElement('ytd-watch-flexy');
  flexy.data = watchData(B, B_TOP);
  b.document.body.appendChild(flexy);
  const p = republish(b);
  assert.equal(p.videoId, B);
  assert.ok(JSON.stringify(p.initialData).includes(B_TOP));
});

test('bridge: when only stale data exists it is published under its real (old) video id', { timeout: 15000 }, (t) => {
  const b = loadPageBridge({ t, url: `https://www.youtube.com/watch?v=${B}` });
  b.window.ytInitialData = watchData(A, A_TOP);
  b.window.ytInitialPlayerResponse = playerResponse(A, 'Education');
  const p = republish(b);
  assert.equal(p.videoId, A, 'stale data must be labelled with the video it belongs to');
  assert.equal(p.playerVideoId, A);
});

test('bridge: a throwing page-manager getter does not break publishing', { timeout: 15000 }, (t) => {
  const b = loadPageBridge({ t, url: `https://www.youtube.com/watch?v=${B}` });
  b.window.ytInitialData = watchData(B, B_TOP);
  const pm = b.document.createElement('ytd-page-manager');
  pm.getCurrentData = () => { throw new Error('not ready'); };
  b.document.body.appendChild(pm);
  const p = republish(b);
  assert.equal(p.videoId, B);
});
