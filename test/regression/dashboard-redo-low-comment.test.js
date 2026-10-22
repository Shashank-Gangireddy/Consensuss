'use strict';
// Dashboard "Redo w/ note" status line. A redo on a video that is below the
// comment floor gets no new rating (rating null, low_comment_count set), but
// the note may still be distilled into a guidance rule. The status must say
// so instead of the generic "Done — new entry logged" text. Analysis
// failures (e.g. the cooldown) come back from content.js as ok:true with
// state.status 'error', and must show as a failure, not as "Done".

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadDashboard } = require('../helpers/load-dashboard');

const VIDEO_URL = 'https://www.youtube.com/watch?v=aaaaaaaaaaa';
const ENTRY = {
  id: 'e1', ts: 1, title: 'Quiet video', videoId: 'aaaaaaaaaaa', videoUrl: VIDEO_URL,
  rating: null, verdict: 'Insufficient Evidence', summary: 's', totalTokens: 0, estCostUSD: 0, note: ''
};

async function runRedo({ note = 'creator is sponsored', response }) {
  const d = await loadDashboard({ history: [ENTRY] });
  const sent = [];
  d.chrome.tabs.query = async () => [{ id: 7, url: VIDEO_URL, windowId: 1 }];
  d.chrome.tabs.update = async () => ({});
  d.chrome.windows = { update: async () => ({}) };
  d.chrome.tabs.sendMessage = async (tabId, msg) => { sent.push(msg); return response; };
  const tr = d.document.querySelector('tr[data-id="e1"]');
  assert.ok(tr, 'row rendered');
  tr.querySelector('.notes-input').value = note;
  await d.window.redoWithNote('e1', tr);
  const row = d.document.querySelector('tr[data-id="e1"]');
  const out = { status: row.querySelector('.redo-status').textContent, btn: row.querySelector('.redo-btn'), sent };
  d.window.close(); // drop the 6s status-clear timer
  return out;
}

const lowResult = (extra) => ({
  rating: null, verdict: 'Insufficient Evidence', summary: 'quip', low_comment_count: 3, newGuidanceRule: null, ...extra
});

test('dashboard-redo: below-floor redo with a distilled rule says the note was saved as a rule', async () => {
  const { status, btn, sent } = await runRedo({
    response: { ok: true, state: { status: 'done', error: null, result: lowResult({ newGuidanceRule: { id: 'g1', rule: 'r' } }) } }
  });
  assert.equal(sent[0].type, 'REDO_WITH_NOTE');
  assert.equal(status, 'Too few comments to re-rate this video (3 usable). Your note was still saved as a guidance rule.');
  assert.equal(btn.disabled, false);
});

test('dashboard-redo: below-floor redo with no distilled rule says the note could not become a rule', async () => {
  const { status } = await runRedo({
    response: { ok: true, state: { status: 'done', error: null, result: lowResult({ low_comment_count: 0 }) } }
  });
  assert.equal(status, "Too few comments to re-rate this video (0 usable). Your note couldn't be turned into a rule.");
});

test('dashboard-redo: below-floor redo with an empty note does not mention a rule', async () => {
  const { status } = await runRedo({
    note: '',
    response: { ok: true, state: { status: 'done', error: null, result: lowResult() } }
  });
  assert.equal(status, 'Too few comments to re-rate this video (3 usable).');
});

test('dashboard-redo: a normal redo keeps the existing done messages', async () => {
  const withRule = await runRedo({
    response: { ok: true, state: { status: 'done', error: null, result: { rating: 7, verdict: 'Confirmed', newGuidanceRule: { id: 'g1' } } } }
  });
  assert.match(withRule.status, /^Done — new entry logged, and a new rule was learned/);
  const plain = await runRedo({
    response: { ok: true, state: { status: 'done', error: null, result: { rating: 7, verdict: 'Confirmed', newGuidanceRule: null } } }
  });
  assert.equal(plain.status, 'Done — new entry logged below.');
});

test('dashboard-redo: a cooldown rejected inside the analysis shows as a failure, even with a stale below-floor result in state', async () => {
  const { status, btn } = await runRedo({
    response: {
      ok: true,
      state: {
        status: 'error',
        error: 'Please wait 20s before re-analyzing this video.',
        // Left over from the previous run; must not be reported as this redo's outcome.
        result: lowResult({ newGuidanceRule: { id: 'old' } })
      }
    }
  });
  assert.equal(status, 'Failed: Please wait 20s before re-analyzing this video.');
  assert.equal(btn.disabled, false);
});

test('dashboard-redo: a busy/ok:false response keeps the existing failure text', async () => {
  const { status } = await runRedo({
    response: { ok: false, error: 'An analysis is already in progress for this video — please wait for it to finish before redoing.' }
  });
  assert.equal(status, 'Failed: An analysis is already in progress for this video — please wait for it to finish before redoing.');
});
