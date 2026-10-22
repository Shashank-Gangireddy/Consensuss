'use strict';
// A2 — popup and dashboard re-inject the content scripts into a YouTube tab
// that predates the extension (install / reload). The re-injection must
// mirror manifest.json: page-bridge.js in the MAIN world (without it the
// title can never be bound and every analysis fails "Could not confirm this
// video's title"), content.js, and theme.css + content.css. Readiness is
// confirmed by a PING round-trip, not a fixed sleep.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadPopup } = require('../helpers/load-popup');
const { loadDashboard } = require('../helpers/load-dashboard');
const { loadContent, vid } = require('../helpers/load-content');

const NO_RECEIVER = 'Could not establish connection. Receiving end does not exist.';

// A tab with no content script until content.js is injected; after that its
// listener only starts answering after `readyAfterPings` PINGs (models a
// listener that is not registered yet), and nothing but PING is answered
// until a PING has succeeded.
function makeStaleTab({ readyAfterPings = 3, stateForMsg = () => ({}) } = {}) {
  const tab = {
    injected: [],   // { files, world }
    css: [],        // file names
    sent: [],       // message types, in order
    pings: 0,
    ready: false,
  };
  tab.install = (chrome) => {
    chrome.tabs.sendMessage = async (tabId, msg) => {
      tab.sent.push(msg.type);
      const hasContent = tab.injected.some((i) => i.files.includes('content.js'));
      if (!hasContent) throw new Error(NO_RECEIVER);
      if (msg.type === 'PING') {
        tab.pings++;
        if (tab.pings < readyAfterPings) throw new Error(NO_RECEIVER);
        tab.ready = true;
        return { ok: true };
      }
      if (!tab.ready) throw new Error(NO_RECEIVER);
      return { ok: true, state: stateForMsg(msg) };
    };
    chrome.scripting.executeScript = async ({ files, world }) => {
      tab.injected.push({ files, world });
      return [];
    };
    chrome.scripting.insertCSS = async ({ files }) => {
      tab.css.push(...files);
    };
  };
  return tab;
}

function assertInjectedLikeManifest(tab) {
  const bridge = tab.injected.find((i) => i.files.includes('page-bridge.js'));
  assert.ok(bridge, 'page-bridge.js must be injected');
  assert.equal(bridge.world, 'MAIN', 'page-bridge.js must run in the MAIN world, as in manifest.json');
  const content = tab.injected.find((i) => i.files.includes('content.js'));
  assert.ok(content, 'content.js must be injected');
  assert.notEqual(content.world, 'MAIN', 'content.js runs in the isolated world');
  assert.ok(tab.injected.indexOf(bridge) < tab.injected.indexOf(content), 'bridge first, as in manifest.json');
  assert.ok(tab.css.includes('theme.css'), 'theme.css must be inserted (badge colours)');
  assert.ok(tab.css.includes('content.css'), 'content.css must be inserted');
}

test('popup: a tab without content scripts gets the bridge (MAIN world), content.js and both stylesheets, then a PING before GET_STATE', async () => {
  const tab = makeStaleTab({
    stateForMsg: () => ({ status: 'idle', title: 'Bound Title', videoId: 'abcdefghijk', comments: [], progressCount: 0 }),
  });
  const { window } = await loadPopup({
    configureChrome(chrome) {
      chrome.tabs.query = async () => [{ id: 7, url: 'https://www.youtube.com/watch?v=abcdefghijk' }];
      tab.install(chrome);
    },
  });
  // init() is async: wait for the PING loop to finish.
  for (let i = 0; i < 100 && window.document.getElementById('videoTitle').textContent !== 'Bound Title'; i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assertInjectedLikeManifest(tab);
  assert.equal(window.document.getElementById('videoTitle').textContent, 'Bound Title', 'GET_STATE must succeed once the content script answers');
  const lastPing = tab.sent.lastIndexOf('PING');
  const lastGet = tab.sent.lastIndexOf('GET_STATE');
  assert.ok(lastPing !== -1 && lastPing < lastGet, `GET_STATE is retried only after a successful PING (sent: ${tab.sent.join(',')})`);
});

test('dashboard: redo on a tab without content scripts injects like the manifest and waits for PING before REDO_WITH_NOTE', async () => {
  const tab = makeStaleTab({ readyAfterPings: 4, stateForMsg: () => ({ status: 'done', result: { rating: 8 } }) });
  const { window } = await loadDashboard({ configureChrome: (chrome) => tab.install(chrome) });
  const resp = await window.sendRedoWithRecovery(11, { userNote: 'n', redoOfId: 'x' });
  assert.equal(resp.ok, true, 'the redo must reach content.js once it is ready');
  assertInjectedLikeManifest(tab);
  assert.equal(tab.sent[tab.sent.length - 1], 'REDO_WITH_NOTE');
  assert.equal(tab.sent[tab.sent.length - 2], 'PING', 'the retry follows a successful PING');
});

test('dashboard: a tab whose content script never answers fails loudly instead of sending blind', async () => {
  const tab = makeStaleTab({ readyAfterPings: Infinity });
  const { window } = await loadDashboard({ configureChrome: (chrome) => tab.install(chrome) });
  await assert.rejects(window.sendRedoWithRecovery(11, { userNote: 'n', redoOfId: 'x' }));
});

test('content.js answers PING (on and off a watch page) so injectors can confirm it is listening', async (t) => {
  const h = await loadContent({ t, videoId: vid('ping') });
  const withTimeout = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r('no-answer'), 200))]);
  const onWatch = await withTimeout(h.sendRuntimeMessage({ type: 'PING' }));
  assert.equal(onWatch && onWatch.ok, true, 'PING must be answered on a watch page');
  h.window.history.pushState({}, '', '/feed/subscriptions');
  const offWatch = await withTimeout(h.sendRuntimeMessage({ type: 'PING' }));
  assert.equal(offWatch && offWatch.ok, true, 'PING must be answered off a watch page too (the script is alive)');
  const foreign = await withTimeout(h.sendRuntimeMessage({ type: 'PING' }, { id: 'someotherextension0000000000000' }));
  assert.equal(foreign, 'no-answer', 'a foreign sender still gets nothing');
});
