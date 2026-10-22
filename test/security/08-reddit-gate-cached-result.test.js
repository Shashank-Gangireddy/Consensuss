'use strict';
// Task 10 — VALIDATE_WITH_REDDIT must gate on the analysis the background
// itself cached for the video, never on a client-supplied ytResult.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadBackground } = require('../helpers/load-background');

const EXT_ID = 'realextensionid00000000000000000';
const SETTINGS = { settings: { provider: 'openai', apiKey: 'sk-test-key', model: 'gpt-4o-mini' } };
const VID = 'abcdefghijk';

function cacheWith(result) {
  return { analysisCache: { [VID]: { result, ts: Date.now() } } };
}

test('reddit-gate: forged Review pick is rejected when the cached analysis is an Explainer', async () => {
  const bg = loadBackground({ extensionId: EXT_ID });
  await bg.storageLocal.set({ ...SETTINGS, ...cacheWith({ video_format: 'Explainer/Concept', top_recommendation: null, verdict: 'Mixed', rating: 5, summary: 's' }) });
  let fetched = false;
  bg.setFetch(async () => { fetched = true; throw new Error('should not fetch'); });
  const resp = await bg.sendMessage({
    type: 'VALIDATE_WITH_REDDIT',
    payload: { title: 't', videoId: VID, ytResult: { video_format: 'Review', top_recommendation: 'x' } },
  }, { id: EXT_ID });
  assert.equal(resp.ok, false);
  assert.match(resp.error, /No crowd pick/);
  assert.equal(fetched, false, 'no paid call may be made on a forged ytResult');
});

test('reddit-gate: no cached analysis is rejected even if the client sends a usable ytResult', async () => {
  const bg = loadBackground({ extensionId: EXT_ID });
  await bg.storageLocal.set(SETTINGS);
  let fetched = false;
  bg.setFetch(async () => { fetched = true; throw new Error('should not fetch'); });
  const resp = await bg.sendMessage({
    type: 'VALIDATE_WITH_REDDIT',
    payload: { title: 't', videoId: VID, ytResult: { video_format: 'Review', top_recommendation: 'x' } },
  }, { id: EXT_ID });
  assert.equal(resp.ok, false);
  assert.match(resp.error, /No existing analysis/);
  assert.equal(fetched, false);
});

test('reddit-gate: the cached recommendation (not the client copy) is what reaches the query-builder prompt', async () => {
  const bg = loadBackground({ extensionId: EXT_ID });
  await bg.storageLocal.set({ ...SETTINGS, ...cacheWith({ video_format: 'Review', top_recommendation: 'CachedPick', verdict: 'Mixed', rating: 6, summary: 's' }) });
  const bodies = [];
  bg.setFetch(async (url, opts) => {
    bodies.push(String(opts && opts.body));
    throw new Error('stop after recording');
  });
  const resp = await bg.sendMessage({
    type: 'VALIDATE_WITH_REDDIT',
    payload: { title: 't', videoId: VID, ytResult: { video_format: 'Review', top_recommendation: 'ForgedPick' } },
  }, { id: EXT_ID });
  assert.equal(resp.ok, false);
  assert.match(resp.error, /Reddit search query/);
  assert.equal(bodies.length, 1);
  assert.ok(bodies[0].includes('CachedPick'));
  assert.ok(!bodies[0].includes('ForgedPick'));
});
