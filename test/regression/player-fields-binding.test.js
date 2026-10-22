'use strict';
// A3 — category / keywords / description are owned by the player response
// (playerVideoId), exactly like the title. They used to be read once, at
// the moment the comment tokens arrived, and silently dropped (category
// null → wrong analysis path) when the player response was still the
// previous video's at that instant — even if it caught up a moment later,
// while the title gate was still waiting for it. Now one binder takes the
// title and these fields together from the same matching publish, and the
// scrape binds the title from the context it already read.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadContent, vid } = require('../helpers/load-content');

const T30 = 'T'.repeat(30);
const N30 = 'N'.repeat(30);

async function waitFor(h, cond, tries = 400) {
  for (let i = 0; i < tries && !cond(); i++) await h.tick(10);
  return cond();
}

test('player fields: category/keywords/description that arrive after the tokens are still sent, bound with the title', { timeout: 20000 }, async (t) => {
  const videoB = vid('pfB1');
  const h = await loadContent({ t, videoId: videoB, title: 'stale DOM title' });
  // Tokens are B's, but the player response is still the previous video's.
  h.seedYtContext({
    topToken: T30, newestToken: N30, videoId: videoB, playerVideoId: vid('pfA1'),
    title: 'Previous Video Title', category: 'Gaming', keywords: ['from-previous'],
  });

  const run = h.sendRuntimeMessage({ type: 'ANALYZE' });
  assert.ok(await waitFor(h, () => h.pendingFetches.length === 1));
  h.resolveFetch(h.makeCommentsPage(5, 'TOP'));
  assert.ok(await waitFor(h, () => h.pendingFetches.length === 1));
  h.resolveFetch(h.makeCommentsPage(5, 'NEW'));
  await h.tick(30);
  assert.equal(h.countPending('ANALYZE_CLAIM'), 0, 'precondition: the title gate is still waiting');

  // The player response catches up while the analysis waits for the title.
  const payload = JSON.parse(h.document.documentElement.dataset.ycrContext).payload;
  Object.assign(payload, { playerVideoId: videoB, title: 'Real B Title', category: 'Music', keywords: ['kw-b'], description: 'desc of b #tag' });
  h.document.documentElement.dataset.ycrContext = JSON.stringify({ payload });

  assert.ok(await waitFor(h, () => h.countPending('ANALYZE_CLAIM') === 1, 600), 'the analysis must be sent once the title binds');
  const claim = h.pendingMessages.find((m) => m.type === 'ANALYZE_CLAIM').payload;
  assert.equal(claim.title, 'Real B Title');
  assert.equal(claim.category, 'Music', 'category must come from the same bound publish as the title');
  assert.deepEqual([...claim.keywords], ['kw-b']);
  h.resolveMessage('ANALYZE_CLAIM', { ok: true, result: { rating: 6, verdict: 'Mixed', summary: 's' } });
  const res = await run;
  assert.equal(res.state.description, 'desc of b #tag');
});

test('player fields: a scrape binds the title from the page context it read, without waiting for the title chain', { timeout: 20000 }, async (t) => {
  const videoB = vid('pfB2');
  const h = await loadContent({ t, videoId: videoB, title: 'stale DOM title' });
  h.seedYtContext({ topToken: T30, newestToken: N30, title: 'Bridge Title', category: 'Education', keywords: ['k'] });

  const run = h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS', target: 5 });
  assert.ok(await waitFor(h, () => h.pendingFetches.length === 1));
  h.resolveFetch(h.makeCommentsPage(3, 'TOP'));
  assert.ok(await waitFor(h, () => h.pendingFetches.length === 1));
  h.resolveFetch(h.makeCommentsPage(3, 'NEW'));
  const res = await run;
  assert.equal(res.ok, true);
  assert.equal(res.state.title, 'Bridge Title');
  assert.equal(res.state.titleVideoId, videoB);
  assert.equal(res.state.category, 'Education');
});

test('player fields: a previous video\'s category is never sent, even when the title never binds', { timeout: 20000 }, async (t) => {
  const videoB = vid('pfB3');
  const h = await loadContent({ t, videoId: videoB, title: 'stale DOM title' });
  h.seedYtContext({
    topToken: T30, newestToken: N30, videoId: videoB, playerVideoId: vid('pfA3'),
    title: 'Previous Video Title', category: 'Gaming', keywords: ['from-previous'],
  });
  const w = h.window;
  const real = w.setTimeout;
  w.setTimeout = (fn, ms, ...rest) => real(fn, 0, ...rest);

  let res = null;
  h.sendRuntimeMessage({ type: 'ANALYZE' }).then((r) => { res = r; });
  assert.ok(await waitFor(h, () => h.pendingFetches.length === 1));
  h.resolveFetch(h.makeCommentsPage(5, 'TOP'));
  assert.ok(await waitFor(h, () => h.pendingFetches.length === 1));
  h.resolveFetch(h.makeCommentsPage(5, 'NEW'));
  await waitFor(h, () => res || h.countPending('ANALYZE_CLAIM') > 0, 600);
  assert.equal(h.countPending('ANALYZE_CLAIM'), 0);
  assert.equal(res.state.status, 'error');
  assert.equal(res.state.category, null);
  assert.deepEqual([...res.state.keywords], []);
});
