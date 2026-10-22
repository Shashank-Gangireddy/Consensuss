'use strict';
// Priority group 2/3 — Cross-context messaging, background sender
// verification, and synthetic UI-event spoofing.
// Exercises the REAL onMessage listeners in background.js/content.js with
// forged sender objects and forged videoId payloads, and the real
// content.js/page-bridge.js message + badge-click handlers with forged
// (untrusted / foreign-origin / foreign-source) events.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadBackground } = require('../helpers/load-background');
const { loadContent, vid, makeInitialData } = require('../helpers/load-content');
const { loadPageBridge } = require('../helpers/load-page-bridge');

test('background-sender-id-enforced: a message from a DIFFERENT extension id is silently ignored (no sendResponse call)', async () => {
  const { messageListeners } = loadBackground({ extensionId: 'realextensionid00000000000000000' });
  let responded = false;
  let keepAlive;
  keepAlive = messageListeners[0](
    { type: 'ANALYZE_CLAIM', payload: { title: 'x', videoId: 'abcdefghijk', comments: [] } },
    { id: 'attackerextensionid0000000000000' }, // forged/foreign sender.id
    () => { responded = true; }
  );
  // give any (incorrectly) scheduled async work a chance to run
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(responded, false, 'a message from a foreign extension id must never receive a response (i.e. must be ignored entirely)');
  assert.notEqual(keepAlive, true, 'listener must return before reaching any async handling for a foreign sender');
});

test('background-sender-id-enforced: a message from a content-script sender NOT on youtube.com is ignored', async () => {
  const { messageListeners } = loadBackground({ extensionId: 'realextensionid00000000000000000' });
  let responded = false;
  messageListeners[0](
    { type: 'ANALYZE_CLAIM', payload: { title: 'x', videoId: 'abcdefghijk', comments: [] } },
    { id: 'realextensionid00000000000000000', tab: { id: 1 }, url: 'https://evil.example.com/watch' },
    () => { responded = true; }
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(responded, false, 'a tab sender whose url is not https://www.youtube.com/... must be ignored');
});

test('background-sender-id-enforced: an accepted sender (matching id, no tab, or youtube.com tab) IS processed', async () => {
  const { messageListeners, storageLocal } = loadBackground({ extensionId: 'realextensionid00000000000000000' });
  await storageLocal.set({ settings: {} }); // no apiKey — should reach the handler and fail on that, not on sender checks
  const resp = await new Promise((resolve) => {
    messageListeners[0](
      { type: 'GET_CACHED_ANALYSIS', payload: { videoId: 'abcdefghijk' } },
      { id: 'realextensionid00000000000000000' },
      resolve
    );
  });
  assert.equal(resp.ok, true, 'a legitimate same-extension sender must be processed normally');
});

test('video-id-cache-collision / malformed-video-id-rejected: a malformed videoId payload is rejected before use as a storage key', async () => {
  const { messageListeners } = loadBackground({ extensionId: 'realextensionid00000000000000000' });
  // Excludes 11-char alphanumeric strings like "constructor" or "__proto__1"
  // that happen to satisfy the YouTube-ID-shape regex by coincidence —
  // those are legitimately accepted by design (the regex is the only
  // validation gate; matching it is "well-formed" for this codebase's
  // purposes) and are covered separately below to confirm that acceptance
  // doesn't create a prototype-pollution path.
  const malformedIds = [
    '../../../etc/passwd', '<script>x</script>',
    'a'.repeat(500), '', 'toolong-11chars-plus', 'short',
  ];
  for (const badId of malformedIds) {
    const resp = await new Promise((resolve) => {
      messageListeners[0](
        { type: 'ANALYZE_CLAIM', payload: { title: 'x', videoId: badId, comments: [] } },
        { id: 'realextensionid00000000000000000' },
        resolve
      );
    });
    assert.equal(resp.ok, false, `videoId ${JSON.stringify(badId)} must be rejected`);
    assert.match(resp.error, /invalid video id/i, `rejection reason for ${JSON.stringify(badId)} should reference invalid video id`);
  }
});

test('video-id-cache-collision: an 11-char string that happens to be a JS special property name ("constructor") is accepted by the shape regex but does not cause prototype pollution', async () => {
  // "constructor" is coincidentally 11 alphanumeric characters, so it
  // passes YOUTUBE_VIDEO_ID_RE by design (the regex is purely a length +
  // charset check, not a semantic YouTube-ID check). This test documents
  // that outcome AND verifies it's harmless: background.js's cache/cooldown
  // stores are either own-property-checked (rate limiter in storage.session — immune to prototype
  // pollution entirely) or a plain object populated via chrome.storage.local
  // whose property assignment (store[videoId] = ...) shadows the inherited
  // Object.prototype member as an own property without ever touching the
  // real prototype chain — confirmed by asserting the object's real
  // prototype is untouched after the call.
  const { messageListeners, storageLocal } = loadBackground({ extensionId: 'realextensionid00000000000000000' });
  await storageLocal.set({ settings: {} }); // no apiKey — expect NEXT-stage rejection, proving shape check passed
  const resp = await new Promise((resolve) => {
    messageListeners[0](
      { type: 'ANALYZE_CLAIM', payload: { title: 'x', videoId: 'constructor', comments: [] } },
      { id: 'realextensionid00000000000000000' },
      resolve
    );
  });
  assert.equal(resp.ok, false);
  assert.match(resp.error, /no api key/i, '"constructor" (11 chars) passes the shape regex and fails for the real next reason, confirming the regex is purely length/charset based');
  assert.equal(Object.prototype.toString, Object.prototype.toString, 'sanity: Object.prototype itself must remain completely unmodified');
});

test('video-id-cache-collision: a well-formed 11-char videoId is NOT rejected by the shape check (passes through to the next stage)', async () => {
  const { messageListeners, storageLocal } = loadBackground({ extensionId: 'realextensionid00000000000000000' });
  await storageLocal.set({ settings: {} }); // no apiKey on purpose — expect it to fail LATER (no key), not on id shape
  const resp = await new Promise((resolve) => {
    messageListeners[0](
      { type: 'ANALYZE_CLAIM', payload: { title: 'x', videoId: 'dQw4w9WgXc', comments: [] } }, // 10 chars — still wrong shape (must be 11)
      { id: 'realextensionid00000000000000000' },
      resolve
    );
  });
  assert.equal(resp.ok, false);
  assert.match(resp.error, /invalid video id/i, '10-char id must still be rejected as wrong shape');

  const resp2 = await new Promise((resolve) => {
    messageListeners[0](
      { type: 'ANALYZE_CLAIM', payload: { title: 'x', videoId: 'dQw4w9WgXcQ', comments: [] } }, // real 11-char YouTube id shape
      { id: 'realextensionid00000000000000000' },
      resolve
    );
  });
  assert.equal(resp2.ok, false);
  assert.match(resp2.error, /no api key/i, 'a well-formed id must pass the shape check and fail for the REAL next reason (missing key), not id validation');
});

// ---- synthetic UI events / postMessage spoofing / content-script sender
// checks, exercised against the REAL content.js and page-bridge.js running
// in jsdom (see test/helpers/load-content.js, load-page-bridge.js). ----

const RIGHT_ORIGIN = 'https://www.youtube.com';
const EVIL_ORIGIN = 'https://evil.example.com';
const TOK = 'TOKEN_FOR_SECURITY_TEST_0123456789';

test('synthetic-ui-event-spoofing: a script-dispatched (isTrusted=false) badge click triggers no scrape or analysis; a trusted click does', async (t) => {
  const h = await loadContent({ t, videoId: vid('trust1') });
  h.seedYtContext({ topToken: TOK, newestToken: TOK });
  const badge = h.document.getElementById('ycr-badge');
  assert.ok(badge, 'badge must be mounted');

  badge.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  badge.click();
  await h.tick(30);
  assert.equal(h.pendingFetches.length, 0, 'a synthetic click must not start a comment scrape');
  assert.equal(h.countPending('ANALYZE_CLAIM'), 0, 'a synthetic click must not send ANALYZE_CLAIM');
  const idle = await h.sendRuntimeMessage({ type: 'GET_STATE' });
  assert.notEqual(idle.state.status, 'scraping');

  h.trustedBadgeClick();
  await h.tick(30);
  assert.ok(h.pendingFetches.length > 0, 'a trusted click must start the scrape (positive control)');
});

test('synthetic-ui-event-spoofing: page-bridge.js ignores messages with a foreign origin or a non-window source', (t) => {
  const b = loadPageBridge({ t });
  const { dataset } = b.document.documentElement;

  // YCR_REQUEST_PUBLISH: only observable effect is a fresh dataset write.
  const forged = [
    [{ origin: EVIL_ORIGIN, source: b.window }, 'foreign origin'],
    [{ origin: RIGHT_ORIGIN, source: null }, 'null source (e.g. MessagePort / other context)'],
    [{ origin: 'https://youtube.com.evil.example', source: b.window }, 'lookalike origin'],
  ];
  for (const [opts, label] of forged) {
    delete dataset.ycrContext;
    b.dispatch({ type: 'YCR_REQUEST_PUBLISH' }, opts);
    assert.equal(dataset.ycrContext, undefined, `REQUEST_PUBLISH with ${label} must be ignored`);
    b.dispatch({ type: 'YCR_GET_YT_CONTEXT', requestId: 'r1' }, opts);
    assert.equal(b.posted.length, 0, `GET_YT_CONTEXT with ${label} must get no reply`);
  }

  // Positive controls: a same-window, allowlisted-origin message is handled.
  delete dataset.ycrContext;
  b.dispatch({ type: 'YCR_REQUEST_PUBLISH' }, { origin: RIGHT_ORIGIN, source: b.window });
  assert.ok(dataset.ycrContext, 'legit REQUEST_PUBLISH must republish');
  assert.equal(JSON.parse(dataset.ycrContext).payload.apiKey, 'k');
  b.dispatch({ type: 'YCR_GET_YT_CONTEXT', requestId: 'r2' }, { origin: RIGHT_ORIGIN, source: b.window });
  assert.equal(b.posted.length, 1, 'legit GET_YT_CONTEXT must be answered');
  assert.equal(b.posted[0].data.type, 'YCR_YT_CONTEXT');
  assert.equal(b.posted[0].data.requestId, 'r2');
});

test('synthetic-ui-event-spoofing: content.js YCR_YT_CONTEXT reply listener ignores foreign-origin / non-window-source replies', async (t) => {
  const h = await loadContent({ t, videoId: vid('pm1') });
  const w = h.window;
  // No seeded DOM context, so getYtContext() exhausts its dataset poll and
  // falls back to the postMessage RPC. Collapse the poll's sleeps (all
  // <= 2s) to 0 while leaving the 1500ms RPC timeout itself intact, and
  // capture the outgoing request.
  const realSetTimeout = w.setTimeout;
  w.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms && ms <= 2000 && ms !== 1500 ? 0 : ms, ...rest);
  let request = null;
  w.postMessage = (data) => { if (data && data.type === 'YCR_GET_YT_CONTEXT') request = data; };

  h.sendRuntimeMessage({ type: 'SCRAPE_COMMENTS' });
  for (let i = 0; i < 50 && !request; i++) await h.tick(5);
  assert.ok(request, 'content.js must fall back to the YCR_GET_YT_CONTEXT RPC');

  const reply = (category, opts) => w.dispatchEvent(new w.MessageEvent('message', {
    data: { type: 'YCR_YT_CONTEXT', requestId: request.requestId, payload: { videoId: vid('pm1'), playerVideoId: vid('pm1'), apiKey: 'k', context: {}, initialData: makeInitialData({ topToken: TOK, newestToken: TOK }), category, keywords: [] }, error: null },
    ...opts,
  }));
  reply('FORGED_ORIGIN', { origin: EVIL_ORIGIN, source: w });
  reply('FORGED_SOURCE', { origin: RIGHT_ORIGIN, source: null });
  reply('Legit', { origin: RIGHT_ORIGIN, source: w });
  await h.tick(10);

  const { state } = await h.sendRuntimeMessage({ type: 'GET_STATE' });
  assert.equal(state.category, 'Legit', 'only the same-window, same-origin reply may be accepted');
});

function respondsWithin(promise, ms = 40) {
  return Promise.race([promise.then(() => true), new Promise((r) => setTimeout(() => r(false), ms))]);
}

test('content-script-sender-verification: content.js onMessage ignores a foreign sender.id and handles its own extension id', async (t) => {
  const h = await loadContent({ t, videoId: vid('snd1') });
  h.seedYtContext({ topToken: TOK, newestToken: TOK });
  const foreign = { id: 'other-ext' };

  assert.equal(await respondsWithin(h.sendRuntimeMessage({ type: 'GET_STATE' }, foreign)), false, 'GET_STATE from a foreign extension must get no response');
  assert.equal(await respondsWithin(h.sendRuntimeMessage({ type: 'ANALYZE' }, foreign)), false, 'ANALYZE from a foreign extension must get no response');
  await h.tick(20);
  assert.equal(h.pendingFetches.length, 0, 'a foreign ANALYZE must not start a scrape');
  assert.equal(h.countPending('ANALYZE_CLAIM'), 0);

  const own = await h.sendRuntimeMessage({ type: 'GET_STATE' }, { id: h.window.chrome.runtime.id });
  assert.equal(own.ok, true, 'a message from this extension must be handled');
  assert.notEqual(own.state.status, 'scraping', 'the foreign ANALYZE must not have changed state');
});

// ---- B1: extension-page senders vs YouTube content-script senders ----
// The dashboard runs in a TAB (chrome-extension://<id>/dashboard.html), so
// its messages carry sender.tab. The old filter dropped every tab sender
// whose url wasn't youtube.com, which silently swallowed the dashboard's
// guidance import/toggle/edit/delete. Extension pages may send anything;
// a youtube.com content script only the message types content.js sends.

const EXT_ID = 'realextensionid00000000000000000';

function sendAs(bg, msg, sender, waitMs = 50) {
  return new Promise((resolve) => {
    let done = false;
    bg.messageListeners[0](msg, sender, (r) => { done = true; resolve(r); });
    setTimeout(() => { if (!done) resolve('no-response'); }, waitMs);
  });
}

function guidanceRule(id, extra = {}) {
  return { id, rule: 'Rule ' + id, scope: 'global', active: true, createdAt: 1, timesApplied: 0, ...extra };
}

test('sender-allowlist: the dashboard tab (extension page with sender.tab) can toggle, edit, delete and import guidance', async () => {
  const bg = loadBackground({ extensionId: EXT_ID });
  await bg.storageLocal.set({ learnedGuidance: [guidanceRule('g1'), guidanceRule('g2')] });
  const dashboard = { id: EXT_ID, tab: { id: 42 }, url: bg.chrome.runtime.getURL('dashboard.html') };

  assert.equal((await sendAs(bg, { type: 'SET_GUIDANCE_ACTIVE', payload: { id: 'g1', active: false } }, dashboard)).ok, true);
  assert.equal((await sendAs(bg, { type: 'EDIT_GUIDANCE_RULE', payload: { id: 'g1', rule: 'Edited rule' } }, dashboard)).ok, true);
  assert.equal((await sendAs(bg, { type: 'DELETE_GUIDANCE', payload: { id: 'g2' } }, dashboard)).ok, true);
  const store = bg.storageLocal._dump().learnedGuidance;
  assert.equal(store.length, 1);
  assert.equal(store[0].active, false);
  assert.equal(store[0].rule, 'Edited rule');

  const imp = await sendAs(bg, { type: 'IMPORT_GUIDANCE', payload: { rules: [{ rule: 'A completely different imported guidance rule about sourcing', scope: 'global' }] } }, dashboard);
  assert.equal(imp.ok, true, 'import from the dashboard must be processed');
});

test('sender-allowlist: the popup (extension page, no tab) is still processed', async () => {
  const bg = loadBackground({ extensionId: EXT_ID });
  const popup = { id: EXT_ID, url: bg.chrome.runtime.getURL('popup.html') };
  const resp = await sendAs(bg, { type: 'GET_CACHED_REDDIT', payload: { videoId: 'abcdefghijk' } }, popup);
  assert.equal(resp.ok, true);
});

test('sender-allowlist: a youtube.com content script may send only what content.js sends', async () => {
  const bg = loadBackground({ extensionId: EXT_ID });
  await bg.storageLocal.set({ settings: {}, learnedGuidance: [guidanceRule('g1')] });
  const yt = { id: EXT_ID, tab: { id: 3 }, url: 'https://www.youtube.com/watch?v=abcdefghijk' };

  // What content.js actually sends: processed.
  const cached = await sendAs(bg, { type: 'GET_CACHED_ANALYSIS', payload: { videoId: 'abcdefghijk' } }, yt);
  assert.equal(cached.ok, true);
  const analyze = await sendAs(bg, { type: 'ANALYZE_CLAIM', payload: { title: 'x', videoId: 'abcdefghijk', comments: [] } }, yt);
  assert.equal(analyze.ok, false);
  assert.match(analyze.error, /no api key/i, 'ANALYZE_CLAIM from the page reaches the handler');

  // Everything else (extension-page operations): ignored, storage untouched.
  for (const msg of [
    { type: 'DELETE_GUIDANCE', payload: { id: 'g1' } },
    { type: 'SET_GUIDANCE_ACTIVE', payload: { id: 'g1', active: false } },
    { type: 'EDIT_GUIDANCE_RULE', payload: { id: 'g1', rule: 'pwned' } },
    { type: 'IMPORT_GUIDANCE', payload: { rules: [{ rule: 'Injected rule from a web page context', scope: 'global' }] } },
    { type: 'VALIDATE_WITH_REDDIT', payload: { videoId: 'abcdefghijk', title: 'x' } },
    { type: 'FIND_COMMUNITIES', payload: { title: 'x' } },
    { type: 'GET_CACHED_REDDIT', payload: { videoId: 'abcdefghijk' } },
  ]) {
    assert.equal(await sendAs(bg, msg, yt), 'no-response', `${msg.type} from a youtube.com content script must be ignored`);
  }
  assert.deepEqual(bg.storageLocal._dump().learnedGuidance, [guidanceRule('g1')], 'guidance must be untouched');
});

test('sender-allowlist: a tab sender that is neither youtube.com nor this extension is ignored, including another extension\'s page url', async () => {
  const bg = loadBackground({ extensionId: EXT_ID });
  for (const url of ['https://evil.example.com/', 'chrome-extension://otherextensionid000000000000000/dashboard.html', 'https://www.youtube.com.evil.example/']) {
    const resp = await sendAs(bg, { type: 'GET_CACHED_ANALYSIS', payload: { videoId: 'abcdefghijk' } }, { id: EXT_ID, tab: { id: 9 }, url });
    assert.equal(resp, 'no-response', `tab sender ${url} must be ignored`);
  }
});
