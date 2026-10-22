'use strict';
// Title-binding retry chain: at most one chain per stateGeneration.
// Previously every checkForNavigation() call (the 1s poll, every YouTube
// navigate event) started a fresh 8-timer chain forever, because after
// confirmation `state.title === lastConfirmedTitle` was always true.
// The title itself now comes from the page bridge bound to a video id
// (see title-video-binding.test.js), so these tests publish a context for
// the video under test; the chain's job is just to pick it up once.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadContent, vid } = require('../helpers/load-content');

function spyTimers(window) {
  const calls = [];
  const real = window.setTimeout;
  window.setTimeout = function (fn, ms, ...rest) {
    calls.push(ms);
    return real.call(this, fn, ms, ...rest);
  };
  return calls;
}

test('title-retry: ten polls on one video schedule no more than one 8-timer chain', async (t) => {
  const h = await loadContent({ t, videoId: vid('tr1'), title: 'Title Retry' });
  h.seedYtContext({ title: 'Title Retry' });
  await h.tick(3500); // initial chain fully played out
  const calls = spyTimers(h.window);

  // Same code path as the 1s poll / YouTube's navigate events.
  for (let i = 0; i < 10; i++) h.document.dispatchEvent(new h.window.Event('yt-navigate-finish'));
  await h.tick(10);

  assert.ok(calls.length <= 8, `at most 8 title timers may be scheduled for one generation, got ${calls.length}`);
  const st = (await h.sendRuntimeMessage({ type: 'GET_STATE' })).state;
  assert.equal(st.title, 'Title Retry');
  await h.close();
});

test('title-retry: navigating to a new video starts a new chain that confirms the new title', async (t) => {
  const h = await loadContent({ t, videoId: vid('tr2'), title: 'First Title' });
  h.seedYtContext({ title: 'First Title' });
  await h.tick(300);
  const calls = spyTimers(h.window);

  const second = vid('tr3');
  h.navigateTo(second, 'Second Title');
  h.publishContextFor(second, { title: 'Second Title' });
  await h.tick(300);
  assert.ok(calls.length >= 1 && calls.length <= 8, `a new generation must start exactly one chain (got ${calls.length} timers)`);
  const st = (await h.sendRuntimeMessage({ type: 'GET_STATE' })).state;
  assert.equal(st.title, 'Second Title');

  for (let i = 0; i < 5; i++) h.document.dispatchEvent(new h.window.Event('yt-navigate-finish'));
  await h.tick(10);
  assert.ok(calls.length <= 8, `polls after confirmation must not schedule more timers (got ${calls.length})`);
  await h.close();
});
