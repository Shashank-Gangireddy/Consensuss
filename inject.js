// inject.js — shared by popup.html and dashboard.html (loaded via <script>
// before the page's own script). Makes sure a YouTube tab has the
// extension's content scripts running before we talk to it.
//
// A tab opened before the extension was installed/reloaded has none of
// them. Re-injecting must mirror manifest.json's content_scripts exactly:
//   - page-bridge.js in the page's MAIN world (it reads ytInitialData /
//     the player response, which the isolated world cannot see). Injected
//     into the isolated world it publishes nothing usable, and every
//     analysis then fails "Could not confirm this video's title".
//   - content.js in the isolated world, plus theme.css + content.css (the
//     badge's colours come from theme.css's variables).
// Readiness is confirmed by PINGing content.js rather than sleeping a
// fixed time and hoping its listener is registered.

const CONTENT_PING_DELAYS = [0, 50, 100, 150, 200, 300, 400, 600, 800, 1000];

function isNoReceiverError(err) {
  return /Receiving end does not exist|Could not establish connection/i.test((err && err.message) || String(err || ''));
}

async function pingContent(tabId) {
  try {
    const resp = await chrome.tabs.sendMessage(tabId, { type: 'PING' });
    return !!(resp && resp.ok);
  } catch {
    return false;
  }
}

async function ensureContentReady(tabId) {
  if (await pingContent(tabId)) return;

  await chrome.scripting.executeScript({ target: { tabId }, files: ['page-bridge.js'], world: 'MAIN' });
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  await chrome.scripting.insertCSS({ target: { tabId }, files: ['theme.css', 'content.css'] });

  for (const delay of CONTENT_PING_DELAYS) {
    if (delay) await new Promise(r => setTimeout(r, delay));
    if (await pingContent(tabId)) return;
  }
  throw new Error('The page did not respond — reload the YouTube tab and try again.');
}

// Sends `msg` to the tab's content script; if nothing is listening (tab
// predates the extension), injects the content scripts, waits for them to
// answer a PING, and retries once.
async function sendToContent(tabId, msg) {
  try {
    return await chrome.tabs.sendMessage(tabId, msg);
  } catch (err) {
    if (!isNoReceiverError(err)) throw err;
    await ensureContentReady(tabId);
    return chrome.tabs.sendMessage(tabId, msg);
  }
}
