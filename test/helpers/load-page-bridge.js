'use strict';
// Loads page-bridge.js into a jsdom window at a youtube.com URL, the way
// Chrome injects it as a MAIN-world script, with a fake window.ytcfg so
// readContext() yields a payload. window.postMessage is replaced by a spy
// (calls recorded in `posted`, not delivered) so tests can observe whether
// the bridge answered a request without the reply re-entering its own
// listener. Tests dispatch hand-built MessageEvents to control
// origin/source exactly. Pass the node:test context as `t` to auto-close
// (the bridge starts a real 3s setInterval heartbeat).
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..', '..');

function loadPageBridge({ t, url = 'https://www.youtube.com/watch?v=abcdefghijk' } = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url, runScripts: 'dangerously' });
  const { window } = dom;
  const cfg = { INNERTUBE_API_KEY: 'k', INNERTUBE_CONTEXT: { client: {} }, INNERTUBE_CLIENT_VERSION: '1' };
  window.ytcfg = { get: (k) => cfg[k] };
  const posted = [];
  window.postMessage = (data, targetOrigin) => { posted.push({ data, targetOrigin }); };
  window.eval(fs.readFileSync(path.join(ROOT, 'page-bridge.js'), 'utf8'));

  const close = () => { try { window.close(); } catch { /* ignore */ } };
  if (t && typeof t.after === 'function') t.after(close);

  return {
    window,
    document: window.document,
    posted,
    // Synchronously delivers a message event; defaults mimic a legitimate
    // same-window, same-origin post.
    dispatch(data, { origin = window.location.origin, source = window } = {}) {
      window.dispatchEvent(new window.MessageEvent('message', { data, origin, source }));
    },
    close,
  };
}

module.exports = { loadPageBridge };
