'use strict';
// Regression coverage for the badge flicker bug.
//
// Root cause (see content.js's badge re-mount observer comment block):
//   1. The observer watched `document.body` with `subtree: true`, so it
//      re-ran on every DOM change anywhere on the page, not just changes
//      near the title/badge.
//   2. Each MutationObserver callback fired synchronously and
//      independently re-checked/recreated the badge with no debouncing —
//      a burst of mutations (YouTube's own Polymer/Lit re-renders often
//      fire dozens of records in one go) caused a rapid remove/reinsert
//      cycle, which is what actually reads as "flickering".
//   3. updateBadge() unconditionally rewrote className/textContent even
//      when nothing had changed, causing wasted style recalcs/repaints on
//      every call (several of which are themselves triggered by the
//      observer or the 1s navigation poll).
//
// Fix under test: the observer is scoped to the title anchor's parent
// (not document.body), coalesces a mutation burst into a single
// setTimeout(0)-deferred check (not one recreation per MutationRecord),
// and updateBadge() only writes className/textContent/title when the
// computed value actually differs from what's already on the DOM.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadContent, vid } = require('../helpers/load-content');

const ROOT = path.join(__dirname, '..', '..');
function readSource(file) {
  return fs.readFileSync(path.join(ROOT, file), 'utf8');
}

test('flicker-fix: a burst of badge removals (simulating a YouTube re-render storm) produces exactly ONE recreation, not one per mutation', async () => {
  const h = await loadContent({ videoId: vid('flka'), title: 'Flicker Burst Test' });
  assert.ok(h.document.getElementById('ycr-badge'), 'badge must exist on initial load');

  let recreateEvents = 0;
  const obs = new h.window.MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.addedNodes) {
        if (n.id === 'ycr-badge') recreateEvents++;
      }
    }
  });
  obs.observe(h.document.body, { childList: true, subtree: true });

  // Simulate YouTube tearing the badge out repeatedly in a tight
  // synchronous burst — the same shape as a real Polymer/Lit re-render
  // storm that isn't a genuine SPA navigation.
  for (let i = 0; i < 8; i++) {
    const b = h.document.getElementById('ycr-badge');
    if (b) b.remove();
  }
  assert.equal(h.document.getElementById('ycr-badge'), null, 'badge must actually be gone immediately after the removal burst (sanity: the test setup is exercising the right thing)');

  await h.tick(80); // let the debounced observer callback settle

  assert.equal(recreateEvents, 1, `a burst of 8 removals must produce exactly 1 recreation (debounced), got ${recreateEvents} — undebounced would produce up to 8, which is the flicker`);
  assert.ok(h.document.getElementById('ycr-badge'), 'badge must have been recreated by the time the debounce settles');
  await h.close();
});

test('flicker-fix: DOM mutations far from the title area do not trigger any badge recreation at all', async () => {
  const h = await loadContent({ videoId: vid('flkb'), title: 'Unrelated Noise Test' });
  const originalBadge = h.document.getElementById('ycr-badge');
  assert.ok(originalBadge);

  // Add a bunch of unrelated nodes to document.body, simulating comment
  // lazy-load / sidebar thumbnail churn that has nothing to do with the
  // title area the badge lives in.
  for (let i = 0; i < 20; i++) {
    const noise = h.document.createElement('div');
    noise.className = 'unrelated-noise';
    noise.textContent = `noise ${i}`;
    h.document.body.appendChild(noise);
  }
  await h.tick(80);

  const badgeAfter = h.document.getElementById('ycr-badge');
  assert.ok(badgeAfter, 'badge must still exist');
  assert.equal(badgeAfter, originalBadge, 'the SAME badge node must survive unrelated DOM churn elsewhere on the page — it must never have been torn out and recreated for changes outside the title area');
  await h.close();
});

test('flicker-fix: updateBadge() does not rewrite className/textContent when the rendered output has not changed (source-level check)', () => {
  const src = readSource('content.js');
  const fnMatch = src.match(/function updateBadge\(\) \{[\s\S]*?\n  \}\n\n  async function onBadgeClick/);
  assert.ok(fnMatch, 'updateBadge() must exist');
  const body = fnMatch[0];
  assert.match(body, /badge\.className !== className/, 'updateBadge must compare before writing className (diffed write)');
  assert.match(body, /badge\.textContent !== textContent/, 'updateBadge must compare before writing textContent (diffed write)');
  // Must NOT contain the old unconditional pattern anywhere in this function.
  assert.doesNotMatch(body, /badge\.className\s*=\s*'ycr-badge'/, 'must not unconditionally reset className to a bare string on every call (the old flicker-causing pattern)');
});

test('flicker-fix: the badge re-mount observer is scoped to the title anchor\'s parent, not document.body (source-level check)', () => {
  const src = readSource('content.js');
  assert.match(src, /function findObserverScope\(\)/, 'a scoping helper must exist');
  const scopeFnMatch = src.match(/function findObserverScope\(\) \{[\s\S]*?\n  \}/);
  assert.ok(scopeFnMatch);
  assert.match(scopeFnMatch[0], /findTitleAnchor\(\)/, 'the observer scope must be derived from the title anchor, not a fixed document.body target');
});

test('flicker-fix: the observer callback repairs the badge SYNCHRONOUSLY (no macrotask defer that would let a frame paint with the badge missing)', () => {
  const src = readSource('content.js');
  const observerBlock = src.match(/const mo = new MutationObserver\(\(\) => \{[\s\S]*?\n  \}\);/);
  assert.ok(observerBlock, 'the badge re-mount MutationObserver must exist');
  // The earlier fix attempt wrapped the repair check in setTimeout(fn, 0)
  // to "debounce" it — that was a regression, not a fix: setTimeout is a
  // macrotask, which runs AFTER the next paint, so it guaranteed at least
  // one rendered frame with the badge missing on every repair cycle (a
  // visible flash). The MutationObserver callback itself is already
  // coalesced by the browser (one callback per synchronous mutation
  // burst, regardless of how many MutationRecords it contains), so
  // reacting synchronously, right here, is both correct AND sufficient —
  // no additional defer/debounce wrapper is needed or wanted.
  assert.doesNotMatch(observerBlock[0], /setTimeout/, 'the observer callback must not defer its repair check via setTimeout — that reintroduces a visible one-frame flash on every repair');
  assert.match(observerBlock[0], /getElementById\('ycr-badge'\)/, 'the callback must still perform the actual repair check');
});
