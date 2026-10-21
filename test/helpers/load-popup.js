'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { makeFakeChrome } = require('./fake-chrome');

const ROOT = path.join(__dirname, '..', '..');

// Loads popup.html into jsdom and evaluates, in order, every local
// <script src> it declares (formats.js, popup.js, ...) — the same order a
// browser would — so tests exercise the real popup render code. The fake
// chrome.tabs.query returns no tab, so init() takes its "not YouTube" early
// exit; tests then call window.renderState(state) directly.
async function loadPopup() {
  const html = fs.readFileSync(path.join(ROOT, 'popup.html'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'chrome-extension://fakeextensionid0000000000000000/popup.html' });
  const { window } = dom;
  const { chrome, storageLocal } = makeFakeChrome();
  chrome.runtime.sendMessage = async () => ({ ok: false });
  window.chrome = chrome;

  const srcs = [...window.document.querySelectorAll('script[src]')].map((s) => s.getAttribute('src'));
  for (const src of srcs) {
    window.eval(fs.readFileSync(path.join(ROOT, src), 'utf8'));
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
  return { dom, window, document: window.document, chrome, storageLocal, scriptSrcs: srcs };
}

module.exports = { loadPopup };
