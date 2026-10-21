'use strict';
// content.js runExclusive(): single-flight lock per navigation generation.
// The function lives inside content.js's IIFE, so it is lifted out of the
// real source text (not reimplemented) and exercised in isolation with a
// controllable stateGeneration.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'content.js'), 'utf8');

function loadRunExclusive() {
  const start = SRC.indexOf('let inFlight = null;');
  const fnStart = SRC.indexOf('function runExclusive(', start);
  assert.ok(start !== -1 && fnStart !== -1, 'runExclusive not found in content.js');
  // Walk braces to the end of runExclusive.
  let i = SRC.indexOf('{', fnStart), depth = 0;
  for (; i < SRC.length; i++) {
    if (SRC[i] === '{') depth++;
    else if (SRC[i] === '}' && --depth === 0) break;
  }
  const body = SRC.slice(start, i + 1);
  // eslint-disable-next-line no-new-func
  return new Function(`
    let stateGeneration = 0;
    ${body}
    return {
      runExclusive,
      navigate() { stateGeneration++; inFlight = null; },
      held() { return inFlight !== null; },
    };
  `)();
}

test('runExclusive: a synchronously-throwing fn releases the lock and surfaces the error', async () => {
  const lock = loadRunExclusive();
  const run = lock.runExclusive(() => { throw new Error('sync boom'); });
  assert.ok(run, 'first run must start');
  await assert.rejects(run, /sync boom/);
  assert.equal(lock.held(), false, 'lock must be released after a sync throw');
  const next = lock.runExclusive(async () => 'ok');
  assert.ok(next, 'a new run must be allowed after the failed one');
  assert.equal(await next, 'ok');
});

test('runExclusive: an async rejection releases the lock and surfaces the error', async () => {
  const lock = loadRunExclusive();
  await assert.rejects(lock.runExclusive(async () => { throw new Error('async boom'); }), /async boom/);
  assert.equal(lock.held(), false);
});

test('runExclusive: concurrent call in the same generation is refused while one is in flight', async () => {
  const lock = loadRunExclusive();
  let release;
  const run = lock.runExclusive(() => new Promise((r) => { release = r; }));
  assert.equal(lock.runExclusive(async () => {}), null);
  release('done');
  assert.equal(await run, 'done');
  assert.equal(lock.held(), false);
});

test('runExclusive: a stale run finishing does not clear a newer generation\'s lock', async () => {
  const lock = loadRunExclusive();
  let releaseOld, releaseNew;
  const oldRun = lock.runExclusive(() => new Promise((r) => { releaseOld = r; }));
  lock.navigate();
  const newRun = lock.runExclusive(() => new Promise((r) => { releaseNew = r; }));
  assert.ok(newRun);
  releaseOld();
  await oldRun;
  assert.equal(lock.held(), true, 'new generation must still hold the lock');
  assert.equal(lock.runExclusive(async () => {}), null, 'still single-flight for the new generation');
  releaseNew();
  await newRun;
  assert.equal(lock.held(), false);
});
