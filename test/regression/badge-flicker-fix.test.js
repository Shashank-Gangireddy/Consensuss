'use strict';
// Regression coverage for the badge flicker / badge-loss bugs.
//
//   1. The re-mount observer must repair a removed badge synchronously
//      (inside the MutationObserver microtask), never via a timer — a
//      macrotask defer lets a frame paint with the badge missing.
//   2. When YouTube replaces the whole observed container, the observer is
//      left watching a detached node that never fires again. The scope
//      check therefore runs outside the callback too (ensureObserverScope()
//      from checkForNavigation() and the 1s poll).
//   3. updateBadge() must not rewrite className/textContent/title when the
//      rendered output is unchanged.
//
// All assertions are behavioural (no regex on source).

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadContent, vid, makeCommentsPage } = require('../helpers/load-content');

const T30 = 'x'.repeat(30);

// Drain the microtask queue once (MutationObserver callbacks are
// microtasks) without letting any timer/macrotask run.
const flushMicrotasks = () => new Promise((r) => queueMicrotask(r));

test('flicker-fix: a removed badge is repaired within the same microtask checkpoint (no timers)', async (t) => {
  const h = await loadContent({ t, videoId: vid('flka'), title: 'Flicker Burst Test' });
  const container = h.document.getElementById('above-the-fold');
  assert.ok(h.document.getElementById('ycr-badge'), 'badge must exist on initial load');

  // Re-render storm: tear the badge out several times in one sync block.
  for (let i = 0; i < 8; i++) {
    const b = h.document.getElementById('ycr-badge');
    if (b) b.remove();
    container.appendChild(h.document.createElement('span'));
  }
  assert.equal(h.document.getElementById('ycr-badge'), null, 'sanity: badge is gone after the burst');

  await flushMicrotasks();
  const badges = h.document.querySelectorAll('#ycr-badge');
  assert.equal(badges.length, 1, 'badge must be back after one microtask flush — no timer may be involved');
  await h.close();
});

test('flicker-fix: after YouTube swaps the observed container, the observer re-scopes on navigation and keeps repairing the badge', async (t) => {
  const h = await loadContent({ t, videoId: vid('flkc'), title: 'Container Swap' });
  const oldContainer = h.document.getElementById('above-the-fold');
  assert.ok(oldContainer.querySelector('#ycr-badge'));

  // YouTube replaces the whole container node (badge goes with it).
  const fresh = h.document.createElement('div');
  fresh.id = 'above-the-fold';
  fresh.innerHTML = '<div id="title"><h1><yt-formatted-string>Container Swap</yt-formatted-string></h1></div>';
  oldContainer.replaceWith(fresh);

  // checkForNavigation() runs on YouTube's navigate events (and the 1s poll).
  h.document.dispatchEvent(new h.window.Event('yt-page-data-updated'));
  await flushMicrotasks();
  assert.ok(fresh.querySelector('#ycr-badge'), 'badge must be (re)mounted inside the NEW container');

  // The real check: the observer must now watch the new container, so a
  // subsequent tear-out is repaired immediately — not left to the poll.
  fresh.querySelector('#ycr-badge').remove();
  await flushMicrotasks();
  assert.ok(fresh.querySelector('#ycr-badge'), 'observer must have re-scoped to the new container and repaired the badge');
  await h.close();
});

test('flicker-fix: DOM mutations far from the title area do not trigger any badge recreation at all', async (t) => {
  const h = await loadContent({ t, videoId: vid('flkb'), title: 'Unrelated Noise Test' });
  const originalBadge = h.document.getElementById('ycr-badge');
  assert.ok(originalBadge);
  for (let i = 0; i < 20; i++) {
    const noise = h.document.createElement('div');
    noise.className = 'unrelated-noise';
    noise.textContent = `noise ${i}`;
    h.document.body.appendChild(noise);
  }
  await h.tick(80);
  assert.equal(h.document.getElementById('ycr-badge'), originalBadge, 'the SAME badge node must survive unrelated DOM churn');
  await h.close();
});

test('flicker-fix: updateBadge() never rewrites className/textContent/title with an identical value', async (t) => {
  const h = await loadContent({ t, videoId: vid('flkd'), title: 'Diffed Writes' });
  h.seedYtContext({ topToken: T30, newestToken: T30 });
  const badge = h.document.getElementById('ycr-badge');

  const redundant = { className: 0, textContent: 0, title: 0 };
  const writes = { className: 0, textContent: 0, title: 0 };
  for (const [prop, proto] of [['className', h.window.Element.prototype], ['textContent', h.window.Node.prototype], ['title', h.window.HTMLElement.prototype]]) {
    const desc = Object.getOwnPropertyDescriptor(proto, prop);
    Object.defineProperty(badge, prop, {
      configurable: true,
      get() { return desc.get.call(this); },
      set(v) {
        writes[prop]++;
        if (desc.get.call(this) === v) redundant[prop]++;
        desc.set.call(this, v);
      },
    });
  }

  // Scrape: several updateBadge() calls render the same loading class, and
  // an empty newest page re-renders an unchanged progress count.
  const run = h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS', target: 10 });
  await h.tick(10);
  h.resolveFetch(makeCommentsPage(5, 'D_TOP'));
  await h.tick(10);
  h.resolveFetch(makeCommentsPage(0, 'D_NEW'));
  assert.equal((await run).ok, true);

  assert.ok(writes.textContent >= 2, 'sanity: the badge text did change during the scrape');
  assert.deepEqual(redundant, { className: 0, textContent: 0, title: 0 }, 'no write may set a property to the value it already has');
  await h.close();
});
