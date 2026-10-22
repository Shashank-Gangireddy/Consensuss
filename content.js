// content.js — runs on youtube.com. Scrapes title/comments, injects badge, talks to popup+background.
//
// Comment fetching strategy:
//   1. PRIMARY: call YouTube's internal "next" continuation endpoint directly
//      (the same endpoint the page itself uses for infinite-scroll comments).
//      This requires no scrolling/visible page movement. The API key + client
//      context needed for that call live in the page's own JS globals
//      (ytcfg/ytInitialData), which are only reachable from a MAIN-world
//      script — see page-bridge.js — so we ask it for those via postMessage.
//   2. FALLBACK: if the API path fails for any reason (YouTube changed its
//      internal response shape, network hiccup, etc.), we transparently fall
//      back to the old scroll-and-scrape-the-DOM approach so the feature
//      never just breaks.

(function () {
  if (window.__ycrInjected) return;
  window.__ycrInjected = true;

  const DEFAULT_FETCH_TARGET = 100; // per pool (top + newest) — fallback ONLY when the video's total comment count can't be read (see pickFetchTarget below, which is the normal path)

  // ---------------------------------------------------------------------
  // Dynamic fetch sizing — scale how many comments we pull per pool to the
  // video's OWN total comment count, instead of always fetching the same
  // fixed 100/pool regardless of whether the video has 40 comments or
  // 400,000. A small video gets everything available (nothing to gain by
  // "trying" for 100 that don't exist); a huge video gets a bigger sample
  // so the consensus/vibes verdict isn't drawn from an unrepresentative
  // sliver. Tiers chosen conservatively — cost/latency still matter, so
  // this grows sub-linearly and caps out, it doesn't scale indefinitely.
  // Total count is read from YouTube's own comments-panel header
  // (`contextualInfo`, e.g. "2.4M") right next to the sort tokens — see
  // findCommentSortTokens() below — confirmed against a live page rather
  // than assumed from the response shape.
  // ---------------------------------------------------------------------
  const FETCH_TIERS = [
    { max: 30, target: 20 },      // tiny — just try to get everything that exists
    { max: 500, target: 120 },    // raised from 100 — bigger raw pool before filtration
    { max: 5000, target: 220 },   // raised from 175
    { max: 50000, target: 300 },  // raised from 225
    { max: Infinity, target: 350 } // hard cap — raised from 250, still bounded for network/token cost
  ];

  function pickFetchTarget(totalCommentCount) {
    if (totalCommentCount == null || !isFinite(totalCommentCount) || totalCommentCount <= 0) {
      return DEFAULT_FETCH_TARGET; // count unreadable — fall back to the old fixed behavior
    }
    for (const tier of FETCH_TIERS) {
      if (totalCommentCount <= tier.max) return tier.target;
    }
    return DEFAULT_FETCH_TARGET;
  }

  // Parses YouTube's compact count text ("2.4M", "48,461", "150K") into a
  // plain number. Same shape of parsing background.js's parseLikeCount does
  // for comment like-counts, duplicated here because content.js and
  // background.js are separate injected scripts with no shared module.
  function parseCountText(raw) {
    if (raw == null) return null;
    const s = String(raw).trim().toUpperCase().replace(/,/g, '');
    if (!s) return null;
    const m = s.match(/^([\d.]+)\s*([KM]?)$/);
    if (!m) return null;
    const num = parseFloat(m[1]);
    if (isNaN(num)) return null;
    if (m[2] === 'K') return Math.round(num * 1_000);
    if (m[2] === 'M') return Math.round(num * 1_000_000);
    return Math.round(num);
  }

  // YouTube video IDs are always exactly 11 chars from this charset. Any
  // other value (including attacker-supplied junk from a spoofed
  // history.pushState navigation) is rejected here so it can never be used
  // downstream as a cache/cooldown key — see checkForNavigation() and the
  // security notes near ANALYSIS_COOLDOWN_MS in background.js.
  // Declared before `state` below: freshState() calls getVideoId(), and a
  // const read before its declaration throws (temporal dead zone) — that
  // used to be swallowed by the catch, leaving the first state with no
  // video id.
  const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

  function getVideoId() {
    try {
      const v = new URL(location.href).searchParams.get('v');
      return YOUTUBE_VIDEO_ID_RE.test(v || '') ? v : null;
    } catch {
      return null;
    }
  }

  let state = freshState();

  // ---------------------------------------------------------------------
  // Race-condition guard — the actual bug behind "video 1's comments got
  // used for video 2's analysis".
  //
  // `state` is reassigned wholesale (state = freshState()) on every SPA
  // video change, but scrapeComments()/runAnalysis() are async and close
  // over `state` by reference across multiple `await` points. If the user
  // navigates to a new video while one of those calls is still in flight,
  // the stale call's continuation was writing straight into the NEW
  // video's state object once it resolved — wrong comments silently
  // attached to the wrong title, then sent to the LLM together.
  //
  // Fix: every state reset bumps a monotonic `stateGeneration` counter.
  // Every async operation that's about to mutate `state` captures the
  // generation it started with and checks it's still current — at entry,
  // after every `await`, and immediately before every `state.x = ...`
  // write — via the isStale()/assertNotStale() helpers below. A stale
  // caller throws StaleAbortError and unwinds without writing anything,
  // instead of just checking once at the top and racing anyway. This
  // covers every edge case that matters, not just "different video":
  //   - navigating to video B mid-scrape/mid-analysis of video A
  //   - navigating away from and back to the SAME video id mid-flight
  //     (state is fully reset on every isNewVideo transition, including a
  //     revisit, so a half-finished run from the first visit must not
  //     resurrect itself into the second visit's fresh state)
  //   - rapid back-to-back navigations (A -> B -> C) where an A-generation
  //     callback resolves after C is already active
  //   - the user re-clicking the badge (manual re-analyze) while an
  //     earlier automatic run for the same generation is still in flight
  //     — see the ANALYSIS_COOLDOWN_MS guard in background.js for that
  //     specific case; the generation check here is a second, independent
  //     layer that holds even if a caller ever bypasses that cooldown.
  // ---------------------------------------------------------------------
  let stateGeneration = 0;

  class StaleAbortError extends Error {
    constructor() {
      super('Video changed during an in-flight operation — abandoned to avoid cross-video contamination.');
      this.name = 'StaleAbortError';
    }
  }

  function resetState() {
    state = freshState();
    stateGeneration++;
    // Navigation releases the single-flight lock: the old generation's run
    // (if any) aborts on its next assertFresh(), and the new video must be
    // analyzable immediately rather than waiting for that unwind.
    inFlight = null;
    return state;
  }

  // ---------------------------------------------------------------------
  // Single-flight lock shared by the badge click and every message handler
  // that scrapes/analyzes (SCRAPE_COMMENTS, ANALYZE, REDO_WITH_NOTE). One
  // run per generation; released in `finally` (success or error) and by
  // resetState() on navigation. Returns null if a run is already in flight
  // for this generation — callers report "already in progress".
  // ---------------------------------------------------------------------
  let inFlight = null; // { gen, promise }
  function runExclusive(fn) {
    if (inFlight && inFlight.gen === stateGeneration) return null;
    const gen = stateGeneration;
    // Claim the lock BEFORE invoking fn, and release by slot identity, so a
    // fn that throws synchronously still releases it, and a stale run's
    // release can never clear a newer generation's slot (resetState()
    // replaces inFlight on navigation).
    const slot = { gen, promise: null };
    inFlight = slot;
    let started;
    try {
      started = Promise.resolve(fn(gen));
    } catch (err) {
      started = Promise.reject(err);
    }
    slot.promise = started.finally(() => {
      if (inFlight === slot) inFlight = null;
    });
    return slot.promise;
  }

  function freshState() {
    return {
      videoId: getVideoId(),
      title: '',          // ONLY ever a title the page bridge bound to a video id
      titleVideoId: null, // which video `title` belongs to; null = unbound
      url: location.href,
      comments: [],
      progressCount: 0, // live "comments read so far" count shown on the badge while scraping
      topCount: 0,    // how many of `comments` came from the "Top" (like-ranked) pool
      newestCount: 0, // how many came from the "Newest" (chronological) pool
      status: 'idle', // idle | scraping | analyzing | done | error
      result: null,
      error: null,
      fetchMethod: null, // 'api' | 'dom'
      category: null,    // YouTube's own official category (Gaming, Music, etc.)
      keywords: [],       // uploader-supplied tags
      description: '',    // video description — page-bridge.js extracts this; threaded through here so a Reddit community search can pull uploader #hashtags out of it (previously read then dropped before reaching background.js)
      totalCommentCount: null, // video's own total comment count, read from the page header — drives dynamic fetch/send sizing (see pickFetchTarget)
      fromCache: false,   // true if `result` came from the per-video cache, not a fresh call
      cachedAt: null,      // timestamp of the cached analysis, when fromCache
      cacheChecked: false // whether a cache lookup has already been kicked off for this video
    };
  }

  function isWatchPage() {
    return location.pathname === '/watch' && !!getVideoId();
  }

  function findTitleAnchor() {
    const selectors = ['ytd-watch-metadata h1', '#title h1', 'h1.ydt-watch-metadata', 'h1.title'];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) return el.closest('#title') || el;
    }
    return null;
  }

  function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
  }

  // ---------------------------------------------------------------------
  // API-based comment fetching (primary path)
  // ---------------------------------------------------------------------
  //
  // Handshake with page-bridge.js: the bridge (MAIN world) publishes the
  // extracted ytcfg/ytInitialData context to a DOM attribute
  // (documentElement.dataset.ycrContext) rather than only answering a
  // postMessage RPC. Reading a DOM attribute from the isolated content-
  // script world is synchronous and can't "miss" a message the way a
  // postMessage round-trip can (e.g. content.js posts its request before
  // the bridge's listener is registered, or the response arrives after the
  // timeout already fired) — that race was the main source of "Timed out
  // waiting for page context (bridge not ready)". We still poll with a few
  // short, increasing delays because the bridge's *first* publish can land
  // before ytInitialData/ytcfg are actually populated, and fall back to the
  // legacy postMessage RPC only if the DOM attribute path never works at all.

  function readContextFromDom() {
    const raw = document.documentElement.dataset.ycrContext;
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  function requestFreshPublish() {
    try {
      window.postMessage({ type: 'YCR_REQUEST_PUBLISH' }, window.location.origin);
    } catch {
      // ignore — worst case we just wait for the bridge's own heartbeat
    }
  }

  function getYtContextOnce(timeoutMs) {
    return new Promise((resolve, reject) => {
      const requestId = 'ycr_' + Math.random().toString(36).slice(2);
      const timeout = setTimeout(() => {
        window.removeEventListener('message', onMsg);
        reject(new Error('Timed out waiting for page context (bridge not ready)'));
      }, timeoutMs);

      function onMsg(event) {
        if (event.source !== window) return;
        if (event.origin !== window.location.origin) return; // reject cross-origin senders (e.g. an embedded iframe)
        const data = event.data;
        if (!data || data.type !== 'YCR_YT_CONTEXT' || data.requestId !== requestId) return;
        clearTimeout(timeout);
        window.removeEventListener('message', onMsg);
        if (data.error) reject(new Error(data.error));
        else resolve(data.payload);
      }

      window.addEventListener('message', onMsg);
      window.postMessage({ type: 'YCR_GET_YT_CONTEXT', requestId }, window.location.origin);
    });
  }

  // Ownership check: a payload is only usable if the bridge says its
  // initialData (comment tokens) belongs to the video being analyzed.
  // After SPA navigation the attribute holds the PREVIOUS video's context
  // until the bridge republishes; accepting it fetched that video's
  // comments for the new one.
  function payloadBelongsTo(payload, expectedVideoId) {
    return !!(payload && expectedVideoId && payload.videoId === expectedVideoId);
  }

  // Primary: poll the DOM attribute the bridge keeps published, nudging a
  // fresh publish on every iteration, until a payload for expectedVideoId
  // shows up (~4s total). Falls back to the postMessage RPC only if the
  // attribute never yielded any payload at all (something blocking dataset
  // writes). If payloads kept arriving for a different video, the RPC
  // would read the same stale data, so we skip it and throw; the caller
  // then falls back to DOM scrolling.
  async function getYtContext(expectedVideoId) {
    if (!expectedVideoId) throw new Error('No video id to bind page context to');
    const delays = [0, 50, 100, 200, 300, 450, 600, 800, 1000];
    let lastError = null;
    let sawOtherVideo = null;
    for (let i = 0; i < delays.length; i++) {
      requestFreshPublish();
      if (delays[i]) await sleep(delays[i]);
      const ctx = readContextFromDom();
      if (ctx) {
        if (ctx.payload) {
          if (payloadBelongsTo(ctx.payload, expectedVideoId)) return ctx.payload;
          sawOtherVideo = ctx.payload.videoId || 'unknown';
        } else if (ctx.error) {
          lastError = ctx.error;
        }
      }
    }

    if (sawOtherVideo) {
      throw new Error(`Page context belongs to a different video (${sawOtherVideo}, expected ${expectedVideoId})`);
    }

    let payload;
    try {
      payload = await getYtContextOnce(1500);
    } catch (err) {
      throw new Error(lastError || (err && err.message) || 'Timed out waiting for page context (bridge not ready)');
    }
    if (!payloadBelongsTo(payload, expectedVideoId)) {
      throw new Error(`Page context belongs to a different video (${(payload && payload.videoId) || 'unknown'}, expected ${expectedVideoId})`);
    }
    return payload;
  }

  // Recursively walk an object/array, yielding every value found under `key`.
  function* findAllByKey(obj, key, _seen = new WeakSet()) {
    if (!obj || typeof obj !== 'object') return;
    if (_seen.has(obj)) return;
    _seen.add(obj);
    if (Array.isArray(obj)) {
      for (const item of obj) yield* findAllByKey(item, key, _seen);
      return;
    }
    for (const k of Object.keys(obj)) {
      if (k === key) yield obj[k];
      else if (obj[k] && typeof obj[k] === 'object') yield* findAllByKey(obj[k], key, _seen);
    }
  }

  // Find the continuation tokens that kick off the comments section, for
  // BOTH sort orders YouTube exposes ("Top" and "Newest"), PLUS the video's
  // total comment count shown in that same panel header (e.g. "2.4M",
  // "48,461") — confirmed live against youtube.com's actual response shape
  // (header.engagementPanelTitleHeaderRenderer.contextualInfo), not
  // assumed. Returns { topToken, newestToken, totalCommentCount }; any of
  // the three can be null if not found. Locating tokens from the same
  // sortFilterSubMenuRenderer lets us fetch two differently-ordered comment
  // pools (see gatherBalancedComments below) instead of just one, for a
  // less like-count-skewed sample.
  function findCommentSortTokens(ytInitialData) {
    if (!ytInitialData) return { topToken: null, newestToken: null, totalCommentCount: null };

    const panels = ytInitialData.engagementPanels;
    if (Array.isArray(panels)) {
      for (const panel of panels) {
        const renderer = panel && panel.engagementPanelSectionListRenderer;
        const id = renderer && (renderer.panelIdentifier || renderer.targetId || '');
        if (!id || !/comment/i.test(id)) continue;

        const titleHeader = renderer.header?.engagementPanelTitleHeaderRenderer;
        const countText = titleHeader?.contextualInfo ? textFromRuns(titleHeader.contextualInfo) : '';
        const totalCommentCount = countText ? parseCountText(countText) : null;

        const subMenu = titleHeader?.menu?.sortFilterSubMenuRenderer;
        const items = subMenu?.subMenuItems;
        if (Array.isArray(items) && items.length) {
          // Prefer LIST POSITION over the `selected` flag: YouTube always
          // lists "Top comments" first and "Newest first" second as a
          // fixed UI/product decision (verified against a live response),
          // whereas `selected` reflects whatever sort the current
          // user/session actually has active and could default to
          // "Newest" for some accounts — using it as the primary signal
          // would silently swap which pool is "top" vs "newest" for those
          // users. Title text is checked first as a belt-and-suspenders
          // English-locale confirmation when present, but index order is
          // the fallback that always works.
          let topToken = null;
          let newestToken = null;
          items.forEach((item, i) => {
            const tok = item?.serviceEndpoint?.continuationCommand?.token;
            if (typeof tok !== 'string' || tok.length <= 20) return;
            const title = (item?.title?.simpleText || '').toLowerCase();
            if (/top/.test(title)) topToken = tok;
            else if (/new/.test(title)) newestToken = tok;
            else if (i === 0 && !topToken) topToken = tok;
            else if (i === 1 && !newestToken) newestToken = tok;
          });
          if (topToken || newestToken) return { topToken, newestToken, totalCommentCount };
        }

        // No sort sub-menu found (older/AB-tested layout) — fall back to
        // whatever single initial token findAllByKey can locate, treated
        // as the "top" pool since that's YouTube's default sort.
        for (const token of findAllByKey(renderer, 'token')) {
          if (typeof token === 'string' && token.length > 20) {
            return { topToken: token, newestToken: null, totalCommentCount };
          }
        }
      }
    }

    // Last-resort fallback: any continuation token anywhere near something
    // comment-ish, same heuristic findInitialCommentsToken used to use.
    for (const section of findAllByKey(ytInitialData, 'itemSectionRenderer')) {
      const idFields = JSON.stringify(section).slice(0, 400);
      if (/comment/i.test(section.sectionIdentifier || '') || /comment/i.test(idFields)) {
        for (const token of findAllByKey(section, 'token')) {
          if (typeof token === 'string' && token.length > 20) {
            return { topToken: token, newestToken: null, totalCommentCount: null };
          }
        }
      }
    }

    return { topToken: null, newestToken: null, totalCommentCount: null };
  }

  function textFromRuns(node) {
    if (!node) return '';
    if (typeof node.simpleText === 'string') return node.simpleText;
    if (Array.isArray(node.runs)) return node.runs.map(r => r.text || '').join('');
    return '';
  }

  // Parse one "next" endpoint response: returns { comments, nextToken }
  function parseCommentsResponse(json) {
    const comments = [];
    let nextToken = null;

    const endpoints = json.onResponseReceivedEndpoints || json.onResponseReceivedActions || [];
    for (const endpoint of endpoints) {
      const cmd =
        endpoint.reloadContinuationItemsCommand ||
        endpoint.appendContinuationItemsAction ||
        null;
      if (!cmd || !Array.isArray(cmd.continuationItems)) continue;

      for (const item of cmd.continuationItems) {
        if (item.commentThreadRenderer) {
          const commentRenderer =
            item.commentThreadRenderer.comment?.commentRenderer ||
            item.commentThreadRenderer.commentViewModel;
          // Modern payload shape (2024+): commentThreadRenderer.commentViewModel is a
          // lightweight ref; actual text/vote data lives in json.frameworkUpdates
          // mutations keyed by that id. Try classic shape first.
          if (item.commentThreadRenderer.comment?.commentRenderer) {
            const cr = item.commentThreadRenderer.comment.commentRenderer;
            const text = textFromRuns(cr.contentText).trim();
            if (text) {
              comments.push({
                text,
                likes: textFromRuns(cr.voteCount) || String(cr.likeCount || '')
              });
            }
          }
        } else if (item.continuationItemRenderer) {
          for (const token of findAllByKey(item.continuationItemRenderer, 'token')) {
            if (typeof token === 'string' && token.length > 20) {
              nextToken = token;
              break;
            }
          }
        }
      }
    }

    // Modern "commentViewModel" payloads store the actual comment text/votes in
    // frameworkUpdates.entityBatchUpdate.mutations, keyed by an entity id
    // referenced from the commentViewModel. Handle that shape too.
    if (comments.length === 0 && json.frameworkUpdates) {
      const byKey = {};
      for (const payload of findAllByKey(json.frameworkUpdates, 'commentEntityPayload')) {
        const key = payload?.key;
        const props = payload?.properties;
        const toolbar = payload?.toolbar; // NOTE: sibling of `properties`, not nested inside it
        if (key && props) {
          const content = props.content;
          const text = typeof content === 'object' ? (content.content || textFromRuns(content)) : '';
          byKey[key] = {
            text: (text || '').toString(),
            likes: toolbar?.likeCountLiked || toolbar?.likeCountNotliked || ''
          };
        }
      }
      Object.values(byKey).forEach(c => {
        if (c.text && c.text.trim()) comments.push({ text: c.text.trim(), likes: c.likes || '' });
      });
    }

    return { comments, nextToken };
  }

  // Fetches ONE comment pool starting from a given continuation token
  // (paginating via nextToken same as before). Used for both the "top"
  // and "newest" pools by gatherBalancedComments() below — token/label are
  // now explicit parameters instead of always looking up the initial
  // (default-sort) token internally, so the same pagination logic serves
  // either sort order.
  //
  // `isStale`, when provided, is polled between network round-trips so a
  // scrape abandoned by navigation (see scrapeComments()'s staleness
  // guard) stops hammering YouTube's endpoint in the background instead of
  // running all the way to its target/attempt cap for a video nobody is
  // looking at anymore.
  async function fetchCommentPoolViaApi(target, ctx, startToken, onProgress, isStale) {
    let token = startToken;
    if (!token) throw new Error('Could not locate comments continuation token');

    const collected = [];
    let attempts = 0;
    const seen = new Set();

    while (collected.length < target && token && attempts < 15) {
      if (isStale && isStale()) throw new StaleAbortError();
      attempts++;
      const url = `https://www.youtube.com/youtubei/v1/next?key=${encodeURIComponent(ctx.apiKey)}&prettyPrint=false`;
      const res = await fetch(url, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Format-Version': '2',
          ...(ctx.clientVersion ? { 'X-Youtube-Client-Version': ctx.clientVersion } : {})
        },
        body: JSON.stringify({ context: ctx.context, continuation: token })
      });
      if (!res.ok) throw new Error(`YouTube internal API returned ${res.status}`);
      const json = await res.json();
      const { comments, nextToken } = parseCommentsResponse(json);

      for (const c of comments) {
        const key = c.text.slice(0, 120);
        if (!seen.has(key)) {
          seen.add(key);
          collected.push(c);
        }
      }
      if (onProgress) onProgress(collected.length);

      if (!nextToken || nextToken === token) break;
      token = nextToken;
      await sleep(150); // be polite, avoid hammering
    }

    if (collected.length === 0) throw new Error('API path returned zero comments');
    return collected.slice(0, target);
  }

  // Fetches BOTH the "Top" (like-count-ranked) and "Newest" (chronological)
  // comment pools and merges them, deduped, into one balanced sample —
  // rather than a single like-sorted pool, which structurally biases
  // toward old, already-popular comments and can miss what people are
  // saying more recently/generally. Each pool independently falls back to
  // whatever token IS available if one sort is missing (e.g. an unusual
  // page layout only exposed one), so this still works when only one pool
  // is fetchable — it just won't be "balanced" in that case.
  //
  // `isStale` (see scrapeComments()) is threaded through to both pool
  // fetches AND checked directly here between stages, so a scrape
  // abandoned mid-flight (user navigated away) unwinds via StaleAbortError
  // as soon as possible rather than continuing to burn network calls for a
  // video that's no longer the active one.
  async function fetchBalancedCommentsViaApi(targetPerPool, ctx, onProgress, isStale, expectedVideoId) {
    if (!ctx || !ctx.apiKey || !ctx.context) {
      throw new Error('Could not read YouTube page context (ytcfg unavailable)');
    }
    if (!payloadBelongsTo(ctx, expectedVideoId)) {
      throw new Error('Page context does not belong to the current video');
    }

    let { topToken, newestToken, totalCommentCount } = findCommentSortTokens(ctx.initialData);
    if (!topToken && !newestToken) {
      // Same retry-on-missing-panel pattern as the old single-token path —
      // ytInitialData's comments engagement panel can populate a beat
      // after ytcfg/videoDetails do.
      for (const delay of [200, 500]) {
        if (isStale && isStale()) throw new StaleAbortError();
        requestFreshPublish();
        await sleep(delay);
        const fresh = readContextFromDom();
        if (fresh && fresh.payload && fresh.payload.initialData && payloadBelongsTo(fresh.payload, expectedVideoId)) {
          const tokens = findCommentSortTokens(fresh.payload.initialData);
          topToken = tokens.topToken;
          newestToken = tokens.newestToken;
          if (tokens.totalCommentCount != null) totalCommentCount = tokens.totalCommentCount;
          if (topToken || newestToken) break;
        }
      }
    }
    if (!topToken && !newestToken) throw new Error('Could not locate comments continuation token');
    if (isStale && isStale()) throw new StaleAbortError();

    // Re-derive the fetch target from the video's ACTUAL total comment
    // count now that we've read it, rather than whatever the caller
    // guessed before this was known (see scrapeComments below, which
    // passes its best-effort initial target in but expects this function
    // to refine it once the real count is in hand).
    const resolvedTarget = pickFetchTarget(totalCommentCount) || targetPerPool;

    let topComments = [];
    let newestComments = [];
    let topError = null;
    let newestError = null;

    if (topToken) {
      try {
        topComments = await fetchCommentPoolViaApi(resolvedTarget, ctx, topToken, n => onProgress && onProgress(n, newestComments.length), isStale);
      } catch (err) {
        if (err instanceof StaleAbortError) throw err; // propagate immediately, don't mask as a fetch error
        topError = err;
      }
    }
    if (newestToken) {
      try {
        newestComments = await fetchCommentPoolViaApi(resolvedTarget, ctx, newestToken, n => onProgress && onProgress(topComments.length, n), isStale);
      } catch (err) {
        if (err instanceof StaleAbortError) throw err;
        newestError = err;
      }
    }

    if (!topComments.length && !newestComments.length) {
      throw new Error((topError && topError.message) || (newestError && newestError.message) || 'API path returned zero comments');
    }

    // Merge + dedupe (a comment can legitimately appear in both pools —
    // e.g. a recent comment that's already popular enough to also be
    // "top"). Tag provenance so downstream selection/prompting can see the
    // pool mix without re-deriving it.
    const seen = new Set();
    const merged = [];
    for (const c of topComments) {
      const key = c.text.slice(0, 120);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({ ...c, pool: 'top' });
    }
    for (const c of newestComments) {
      const key = c.text.slice(0, 120);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({ ...c, pool: 'newest' });
    }

    return { comments: merged, topCount: topComments.length, newestCount: newestComments.length, totalCommentCount };
  }

  // ---------------------------------------------------------------------
  // DOM-scroll fallback (original approach)
  // ---------------------------------------------------------------------

  // Each comment thread's timestamp links to its permalink
  // (/watch?v=<video>&lc=<comment>), which is a cheap, world-independent
  // proof of whose comment it is. Right after SPA navigation the previous
  // video's threads can still be in the DOM, so a thread is only usable
  // when that link names the video being scraped.
  //
  // A thread with no such link proves nothing, so it is NOT used: during a
  // scroll it is usually a thread mid-render (the next pass picks it up),
  // and the leftovers of the previous video can look exactly the same.
  // Keeping them was the remaining way another video's comments could
  // reach an analysis. If NOTHING on the page is attributable (a YouTube
  // markup change rather than a timing window), the scrape gives up loudly
  // instead of returning comments of unknown provenance — see
  // fetchCommentsViaDomScroll().
  function threadVideoId(thread) {
    const link = thread.querySelector('a[href*="lc="]');
    if (!link) return null;
    try {
      return new URL(link.getAttribute('href'), location.origin).searchParams.get('v');
    } catch {
      return null;
    }
  }

  function scrapeVisibleComments(expectedVideoId) {
    const threads = document.querySelectorAll('ytd-comment-thread-renderer');
    const out = [];
    let attributable = 0; // threads whose owner could be read at all
    threads.forEach(thread => {
      const owner = threadVideoId(thread);
      if (owner) attributable++;
      if (expectedVideoId && owner !== expectedVideoId) return;
      const textEl = thread.querySelector('#content-text');
      const likesEl = thread.querySelector('#vote-count-middle');
      if (textEl && textEl.textContent.trim()) {
        out.push({
          text: textEl.textContent.trim(),
          likes: likesEl ? likesEl.textContent.trim() : ''
        });
      }
    });
    return { comments: out, threadCount: threads.length, attributable };
  }

  async function fetchCommentsViaDomScroll(target, onProgress, isStale, expectedVideoId) {
    window.scrollTo({ top: Math.min(1400, document.body.scrollHeight), behavior: 'instant' });
    await sleep(600);

    let attempts = 0;
    let scrape = scrapeVisibleComments(expectedVideoId);
    while (scrape.comments.length < target && attempts < 25) {
      if (isStale && isStale()) throw new StaleAbortError();
      window.scrollBy({ top: 1200, behavior: 'instant' });
      await sleep(500);
      scrape = scrapeVisibleComments(expectedVideoId);
      attempts++;
      if (onProgress) onProgress(scrape.comments.length);
    }
    // Threads are on the page but not one of them could be traced to any
    // video: the permalink markup this check relies on is gone, so we
    // cannot tell this video's comments from a previous one's. Say so
    // rather than hand back an unverifiable pile. (No threads at all is a
    // different, legitimate case: a video with no comments.)
    if (expectedVideoId && scrape.threadCount && !scrape.attributable) {
      throw new Error('Could not tell which video the comments on this page belong to — reload the page and try again.');
    }
    return scrape.comments.slice(0, target);
  }

  // ---------------------------------------------------------------------
  // Orchestration
  // ---------------------------------------------------------------------

  // Throws StaleAbortError if `gen` no longer matches the live
  // stateGeneration — call this immediately before every `state.x = ...`
  // write inside an async operation (in addition to the checks already
  // threaded into the long-running fetch loops above) so a write can
  // never land in the wrong video's state object, no matter how many
  // `await` points separate the check from the write.
  function assertFresh(gen) {
    if (stateGeneration !== gen) throw new StaleAbortError();
  }

  async function scrapeComments(targetPerPool = 40, gen = stateGeneration) {
    const isStale = () => stateGeneration !== gen;
    try {
      return await scrapeCommentsInner(targetPerPool, gen, isStale);
    } catch (err) {
      // A non-stale failure must not leave the badge stuck on "scraping".
      if (!(err instanceof StaleAbortError) && !isStale()) {
        state.status = 'error';
        state.error = String((err && err.message) || err);
        updateBadge();
      }
      throw err;
    }
  }

  async function scrapeCommentsInner(targetPerPool, gen, isStale) {
    assertFresh(gen);
    state.status = 'scraping';
    state.comments = [];
    state.progressCount = 0;
    updateBadge();

    // Grab page context once and reuse it for both free metadata (title/
    // category/tags — no LLM cost) and the comments call. If this fails we
    // still fall through to DOM scraping for comments.
    //
    // Everything read from the page context is bound to the video id this
    // scrape started for: comment tokens via payload.videoId (checked in
    // getYtContext); title/category/keywords/description via
    // payload.playerVideoId, through the same binder the title gate uses
    // (tryBindPlayerFields). If the player response is still another
    // video's here, those stay unbound and runAnalysis()'s bounded wait
    // (ensureBoundTitle) picks them up together once it catches up.
    const expectedVideoId = state.videoId;
    let ctx = null;
    try {
      ctx = await getYtContext(expectedVideoId);
      assertFresh(gen);
      tryBindPlayerFields(gen, ctx);
    } catch (err) {
      if (err instanceof StaleAbortError) throw err;
      assertFresh(gen); // getYtContext failing mid-navigation is expected; only warn if still relevant
      console.warn('[Consensus] Could not read page metadata (category/tags):', err);
    }

    try {
      if (!ctx) throw new Error('No page context available');
      const { comments, topCount, newestCount, totalCommentCount } = await fetchBalancedCommentsViaApi(targetPerPool, ctx, (topN, newestN) => {
        if (isStale()) return; // don't paint progress onto a different video's badge
        state.progressCount = topN + newestN;
        updateBadge();
      }, isStale, expectedVideoId);
      assertFresh(gen);
      state.comments = comments;
      state.topCount = topCount;
      state.newestCount = newestCount;
      state.totalCommentCount = totalCommentCount != null ? totalCommentCount : state.totalCommentCount;
      state.fetchMethod = 'api';
    } catch (err) {
      if (err instanceof StaleAbortError) throw err;
      assertFresh(gen);
      console.warn('[Consensus] API comment fetch failed, falling back to DOM scroll:', err);
      // DOM-scroll fallback can only read whatever sort order the page is
      // currently displaying (usually "Top") — no balanced dual-pool fetch
      // possible here, so this stays a single pool, same as before.
      // The fallback scrolls deep into the comments; put the user back
      // exactly where they were, instantly. Skipped if they navigated
      // meanwhile (the new video owns the scroll position).
      const startY = window.scrollY;
      let comments;
      try {
        comments = await fetchCommentsViaDomScroll(targetPerPool * 2, count => {
          if (isStale()) return;
          state.progressCount = count;
          updateBadge();
        }, isStale, expectedVideoId);
      } finally {
        if (!isStale()) window.scrollTo({ top: startY, behavior: 'instant' });
      }
      assertFresh(gen);
      state.comments = comments.map(c => ({ ...c, pool: 'top' }));
      state.topCount = state.comments.length;
      state.newestCount = 0;
      state.fetchMethod = 'dom';
    }

    state.status = 'idle';
    updateBadge();
    return state.comments;
  }

  // ---------------------------------------------------------------------
  // Per-video cache lookup — background.js owns the actual storage; this
  // just asks it whether this video already has a saved analysis so we can
  // show it instantly without re-scraping comments or spending on the LLM.
  // ---------------------------------------------------------------------

  async function tryLoadFromCache(vid, gen = stateGeneration) {
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'GET_CACHED_ANALYSIS', payload: { videoId: vid } });
      // The user may have navigated to a different video (or away and back
      // to this SAME video id, which still bumps stateGeneration via
      // resetState()) while this async lookup was in flight, or a manual
      // scrape/analyze may have already started — only apply the cached
      // result if still relevant. Checking stateGeneration (not just
      // videoId) is what catches the "navigated away and back to the same
      // video" case: state.videoId would still equal vid there even though
      // state itself was fully reset in between, so a videoId-only check
      // would wrongly accept a stale write.
      if (resp?.ok && resp.cached && stateGeneration === gen && state.videoId === vid && state.status === 'idle' && !state.result) {
        state.result = resp.cached.result;
        state.status = 'done';
        state.fromCache = true;
        state.cachedAt = resp.cached.ts || null;
        updateBadge();
      }
    } catch (err) {
      console.warn('[Consensus] Cache lookup failed:', err);
    }
  }

  async function runAnalysis(opts = {}, gen = stateGeneration) {
    assertFresh(gen);
    state.status = 'analyzing';
    state.error = null;
    updateBadge();
    try {
      // A title that isn't bound to this video must never reach the LLM or
      // the history entry — wait for the bridge, then give up loudly.
      await ensureBoundTitle(gen);
      const resp = await chrome.runtime.sendMessage({
        type: 'ANALYZE_CLAIM',
        payload: {
          title: state.title,
          comments: state.comments,
          videoId: state.videoId,
          // Built from the bound video id: the address bar can already show
          // the next video (YouTube moves the URL before we hear about it).
          url: `https://www.youtube.com/watch?v=${encodeURIComponent(state.videoId)}`,
          category: state.category,
          keywords: state.keywords,
          totalCommentCount: state.totalCommentCount,
          topCount: state.topCount,       // how many of `comments` came from the "Top" pool — persisted to history so the dashboard can show the real fetch split even after a later cache-hit reload zeroes these out in live state
          newestCount: state.newestCount, // how many came from the "Newest" pool
          fetchMethod: state.fetchMethod, // 'api' (balanced top+newest) or 'dom' (fallback, top-only)
          userNote: opts.userNote || null,
          redoOfId: opts.redoOfId || null
        }
      });
      assertFresh(gen); // the LLM call can take several seconds — re-check before writing the result back
      if (!resp?.ok) throw new Error(resp?.error || 'Unknown error');
      state.result = resp.result;
      state.status = 'done';
      state.fromCache = false; // this is a fresh result, not the cached one
      state.cachedAt = null;
    } catch (err) {
      if (err instanceof StaleAbortError) throw err; // don't write an error state for a video nobody's looking at anymore
      assertFresh(gen);
      state.error = String(err.message || err);
      state.status = 'error';
    }
    updateBadge();
    return state;
  }

  // ---- Badge UI ----

  function removeBadge() {
    const el = document.getElementById('ycr-badge');
    if (el) el.remove();
  }

  // Same bands as formats.js's ratingBand() (popup/dashboard); content.js
  // is injected without formats.js, so the thresholds live here too.
  function ratingClass(rating) {
    if (rating >= 8) return 'ycr-good';
    if (rating >= 4) return 'ycr-mid';
    return 'ycr-bad';
  }

  // Badge color class for a vibes-path result — keyed off consensus_lean
  // (or the authenticity lean when that's the more relevant read), reusing
  // the same good/mid/bad/idle classes the consensus path already defines
  // in content.css rather than inventing a parallel set.
  function vibesClass(result) {
    if (result.authenticity_flag) {
      const lean = result.authenticity_flag.lean;
      if (lean === 'Real') return 'ycr-good';
      if (lean === 'Staged') return 'ycr-bad';
      return 'ycr-mid'; // Disputed
    }
    if (result.consensus_lean === 'Positive') return 'ycr-good';
    if (result.consensus_lean === 'Negative') return 'ycr-bad';
    if (result.consensus_lean === 'Split') return 'ycr-mid';
    return 'ycr-idle'; // Insufficient Evidence — neutral, not a red flag
  }

  // Short badge text for a vibes-path result. Authenticity, when flagged,
  // IS the headline consensus question for that video (see the research
  // note on sports/viral-clip content) — surfaced ahead of the quality
  // lean rather than as a secondary detail. Otherwise: lean + strength
  // qualifier, except "Split" (inherently about disagreement, no strength
  // to qualify) and "Insufficient Evidence" (shown plain).
  function vibesBadgeText(result) {
    if (result.authenticity_flag) {
      const lean = result.authenticity_flag.lean;
      const label = lean === 'Real' ? 'Likely Real' : lean === 'Staged' ? 'Likely Staged' : 'Disputed';
      return label;
    }
    if (result.consensus_lean === 'Split') return 'Split opinion';
    if (result.consensus_lean === 'Insufficient Evidence') return 'Not enough signal';
    const strength = result.agreement_strength ? ` · ${result.agreement_strength}` : '';
    return `${result.consensus_lean}${strength}`;
  }

  function updateBadge() {
    let badge = document.getElementById('ycr-badge');
    const anchor = findTitleAnchor();
    if (!anchor) return;
    if (!badge) {
      badge = document.createElement('div');
      badge.id = 'ycr-badge';
      badge.addEventListener('click', onBadgeClick);
      anchor.insertAdjacentElement('afterend', badge);
    }
    let className = 'ycr-badge';
    let textContent;
    let title = badge.title; // preserved unless a branch below sets it explicitly
    if (state.status === 'scraping') {
      className += ' ycr-loading';
      textContent = `Reading comments… (${state.progressCount})`;
    } else if (state.status === 'analyzing') {
      className += ' ycr-loading';
      textContent = 'Rating claim…';
    } else if (state.status === 'done' && state.result && state.result.path === 'vibes') {
      // Vibes path has no numeric score to show (see analyzeVibes) — its
      // "outcome" IS the lean/strength read (or authenticity verdict),
      // which vibesBadgeText() already renders as a short label. Extra
      // detail (cached-ness) moves to the tooltip instead of the visible
      // text, same treatment as the consensus path below.
      className += ' ' + vibesClass(state.result);
      textContent = vibesBadgeText(state.result);
      title = state.fromCache ? 'Cached result — click to re-analyze' : 'Click to re-analyze';
    } else if (state.status === 'done' && state.result) {
      // Badge text is intentionally minimal: score + outcome ONLY
      // ("7/10 — Mostly Confirmed"). Everything else this result carries
      // (video_format, rating_dimension, evidence_volume, cached-ness)
      // is still available — just moved to the badge's title tooltip
      // (hover) instead of crowding the on-page text next to the video
      // title. Full detail always remains one click away in the popup.
      const fmt = state.result.video_format ? ` [${state.result.video_format}]` : '';
      const dim = state.result.rating_dimension ? ` (${state.result.rating_dimension})` : '';
      const vol = state.result.evidence_volume ? ` · ${state.result.evidence_volume} evidence` : '';
      const cacheTag = state.fromCache ? ' · cached' : '';
      const tooltipDetail = `${dim}${fmt}${vol}${cacheTag}`.trim();
      const clickHint = state.fromCache ? 'Cached result — click to re-analyze' : 'Click to re-analyze';
      // No "N/10" without a score: rating is null (current results) or,
      // for old cached entries that stored a number, the verdict is
      // Insufficient Evidence. Below-floor results put the quip and the
      // usable-comment count in the tooltip.
      const noScore = state.result.rating == null || state.result.verdict === 'Insufficient Evidence';
      let quip = '';
      if (noScore) {
        className += ' ycr-idle';
        textContent = 'Insufficient Evidence';
        const low = state.result.low_comment_count;
        if (Number.isInteger(low)) quip = `${state.result.summary || ''} (Only ${low} usable comment${low === 1 ? '' : 's'} — too few to judge.) `;
      } else {
        className += ' ' + ratingClass(state.result.rating);
        textContent = `${state.result.rating}/10 — ${state.result.verdict}`;
      }
      title = quip + (tooltipDetail ? `${tooltipDetail} — ${clickHint}` : clickHint);
    } else if (state.status === 'error') {
      className += ' ycr-bad';
      textContent = `Rating failed — click for details`;
    } else {
      className += ' ycr-idle';
      textContent = 'Rate this claim';
    }

    // Skip the actual DOM writes when nothing about the rendered output
    // would change. This matters for more than a micro-optimization: a
    // write to className/textContent is itself a DOM mutation, and the
    // MutationObserver below watches this general area of the page — an
    // unconditional write on every updateBadge() call (several of which
    // are themselves triggered BY observer callbacks or by the 1s
    // navigation poll, which runs whether or not anything changed) was
    // part of what produced the visible flicker: className churn causes
    // a style recalc/repaint even when the resulting class list is
    // identical, several times a second, right next to the video title.
    if (badge.className !== className) badge.className = className;
    if (textContent !== undefined && badge.textContent !== textContent) badge.textContent = textContent;
    if (badge.title !== title) badge.title = title;
  }

  async function onBadgeClick(event) {
    // Only react to genuine user input. The badge lives in the page's live
    // DOM (content-script isolation is a JS-scope boundary, not a DOM
    // boundary), so any other script with execution on youtube.com — e.g.
    // another installed extension's content script, a userscript, or a
    // YouTube-side XSS — could otherwise dispatch synthetic clicks on it in
    // a loop to trigger unlimited real paid LLM calls. isTrusted is false
    // for any event created via dispatchEvent()/click() from JS, and can't
    // be spoofed by the dispatching script.
    if (event && event.isTrusted === false) return;
    if (state.status === 'error') {
      alert('Consensus error: ' + state.error);
      return;
    }
    // One generation for the whole click-to-result flow (see runExclusive):
    // navigation between scrape and analysis aborts it as a whole.
    const run = runExclusive(async gen => {
      if (!state.comments.length) {
        await scrapeComments(DEFAULT_FETCH_TARGET, gen);
      }
      await runAnalysis({}, gen);
    });
    if (!run) return; // already in progress
    try {
      await run;
    } catch (err) {
      if (!(err instanceof StaleAbortError)) throw err;
      // Silently abandoned: the user navigated away mid-flow.
    }
  }

  // ---- SPA navigation handling ----
  //
  // YouTube's watch page is a single-page app: clicking a new video (from
  // the sidebar, autoplay, end screen, etc.) does NOT trigger a real
  // navigation/reload — the URL and DOM are swapped in place. That means we
  // can't rely on any one signal to know "we're now looking at a different
  // video". We combine several:
  //   1. YouTube's own custom events (yt-navigate-finish fires on virtually
  //      every SPA transition; yt-page-data-updated is a second, slightly
  //      different signal some YouTube builds use instead/also).
  //   2. popstate (back/forward). pushState/replaceState can't be hooked
  //      from here: this content script runs in the isolated world, so
  //      wrapping `history` would never see YouTube's own calls.
  //   3. A cheap poll (every 1s) comparing the URL's video id against what
  //      we last rendered — this is the ultimate fallback and guarantees we
  //      can never get permanently stuck on a stale video, regardless of
  //      which YouTube build/event quirk is in play.
  // ---------------------------------------------------------------------
  // Title ownership.
  //
  // The DOM is not a sound source for the title: YouTube updates the URL
  // before the <h1>/tab title, and nothing in the title DOM says which
  // video that text belongs to. The previous heuristic here (accept a
  // candidate once it differs from the last confirmed title, and on the
  // final retry accept whatever is showing) therefore leaked the previous
  // video's title into the next video's analysis — it was sent to the LLM
  // and written to history alongside the new video's comments. Two ways in:
  // the final-attempt accept latched a stale title permanently, and a title
  // the user passed through without confirming (A -> B -> C) differed from
  // the last confirmed one, so it was accepted outright.
  //
  // So the title now comes from the page bridge, bound to a video id the
  // same way the comment tokens and category/keywords are: it is read out
  // of YouTube's player response and published with that response's own
  // playerVideoId. We store it only together with the video it belongs to
  // (state.titleVideoId), and runAnalysis() refuses to analyze an
  // unbindable title rather than guessing (see ensureBoundTitle()).
  // ---------------------------------------------------------------------
  // The title, category, keywords and description all come from YouTube's
  // player response and are published with that response's playerVideoId.
  // They are bound together, from one publish, only when that owner is the
  // video this generation is about — never from a mismatched owner.
  function playerFieldsFor(payload, expectedVideoId) {
    if (!expectedVideoId || !payload || payload.playerVideoId !== expectedVideoId) return null;
    const title = typeof payload.title === 'string' ? payload.title.trim() : '';
    return {
      title: title || null,
      category: payload.category || null,
      keywords: Array.isArray(payload.keywords) ? payload.keywords : [],
      description: typeof payload.description === 'string' ? payload.description : ''
    };
  }

  // Binds the player-owned fields from `payload` (default: the latest
  // bridge publish). True once state.title holds a title the bridge
  // attributed to the video this generation is about; category/keywords/
  // description are bound in the same step (they have safe defaults, so
  // a publish without a title still binds them, but the gate waits for the
  // title).
  function tryBindPlayerFields(gen, payload) {
    if (gen !== stateGeneration) return false;
    const expected = state.videoId;
    if (!expected) return false;
    if (state.titleVideoId === expected && state.title) return true;
    if (payload === undefined) {
      const ctx = readContextFromDom();
      payload = ctx && ctx.payload;
    }
    const fields = playerFieldsFor(payload, expected);
    if (!fields) return false;
    state.category = fields.category;
    state.keywords = fields.keywords;
    state.description = fields.description;
    if (!fields.title) return false;
    state.title = fields.title;
    state.titleVideoId = expected;
    titleConfirmedGen = gen;
    updateBadge();
    return true;
  }

  function titleIsBound() {
    return !!(state.title && state.titleVideoId && state.titleVideoId === state.videoId);
  }

  // Opportunistic binding so the popup can show the title before anyone
  // asks for an analysis. One chain per stateGeneration:
  // checkForNavigation() runs on every 1s poll and every YouTube navigate
  // event, and must not stack chains.
  const TITLE_RETRY_DELAYS = [0, 200, 400, 700, 1100, 1600, 2300, 3200];
  let titleRetryGen = -1;     // generation whose chain has been scheduled
  let titleConfirmedGen = -1; // generation whose title has been bound
  function scheduleTitleConfirmation(gen) {
    if (titleRetryGen === gen) return;
    titleRetryGen = gen;
    TITLE_RETRY_DELAYS.forEach((delay, i) => {
      setTimeout(() => {
        if (gen !== stateGeneration) return; // navigated meanwhile; abandon this chain
        if (titleConfirmedGen === gen) return; // already bound by an earlier attempt
        requestFreshPublish(); // the bridge owns the title — nudge it
        if (tryBindPlayerFields(gen)) return;
        // Nothing bound by the final attempt: let the next navigation poll
        // arm one more chain (the bridge may publish seconds later).
        // Never fall back to the DOM title — see the note above.
        if (i === TITLE_RETRY_DELAYS.length - 1) titleRetryGen = -1;
      }, delay);
    });
  }

  // Bounded wait used before an analysis is sent: nudge the bridge and
  // re-check for ~4s (the same budget getYtContext() uses for the comment
  // tokens). Failing here is deliberate — an analysis with the wrong
  // title is worse than no analysis, and the error tells the user what to
  // do about it.
  const TITLE_BIND_DELAYS = [0, 50, 100, 200, 300, 450, 600, 800, 1000, 1200];
  async function ensureBoundTitle(gen) {
    assertFresh(gen);
    for (let i = 0; i < TITLE_BIND_DELAYS.length; i++) {
      requestFreshPublish();
      if (TITLE_BIND_DELAYS[i]) await sleep(TITLE_BIND_DELAYS[i]);
      assertFresh(gen);
      if (tryBindPlayerFields(gen)) return;
    }
    throw new Error("Could not confirm this video's title from YouTube's page data — reload the page and try again.");
  }

  function checkForNavigation() {
    if (!isWatchPage()) {
      if (state.videoId !== null || document.getElementById('ycr-badge')) {
        removeBadge();
        resetState();
        state.videoId = null;
      }
      return;
    }
    const vid = getVideoId();
    const isNewVideo = vid !== state.videoId;
    if (isNewVideo) {
      removeBadge(); // drop the old video's badge immediately, don't let it linger
      resetState();
    }
    scheduleTitleConfirmation(stateGeneration);
    if (isNewVideo || !document.getElementById('ycr-badge')) {
      updateBadge();
    }
    if (!state.cacheChecked) {
      state.cacheChecked = true;
      tryLoadFromCache(vid);
    }
    ensureObserverScope();
  }

  document.addEventListener('yt-navigate-finish', checkForNavigation);
  document.addEventListener('yt-navigate-start', checkForNavigation);
  document.addEventListener('yt-page-data-updated', checkForNavigation);
  window.addEventListener('popstate', checkForNavigation);
  window.addEventListener('load', checkForNavigation);

  // Belt-and-suspenders poll — catches anything the above missed.
  setInterval(checkForNavigation, 1000);

  // ---------------------------------------------------------------------
  // Badge re-mount observer — catches YouTube rebuilding the title/
  // metadata DOM without a full SPA navigation (Polymer/Lit template
  // updates as reactive fields like view count/subscriber count change).
  //
  //   1. SCOPE: observing `document.body` with `subtree: true` means this
  //      callback re-runs on essentially every DOM change anywhere on the
  //      page — comment lazy-load, sidebar thumbnails, view-count ticks —
  //      the vast majority of which have nothing to do with the title
  //      area the badge lives in. Scope to the narrowest stable ancestor
  //      that actually contains the title (falling back to document.body
  //      only until that container exists, e.g. on first paint).
  //   2. NO ARTIFICIAL DELAY — this is the fix for a real regression: an
  //      earlier version of this observer deferred its repair check via
  //      `setTimeout(fn, 0)` to "coalesce a mutation burst into one
  //      recreation". That reasoning was wrong in a way that made the
  //      flicker WORSE, not better: setTimeout is a macrotask, which runs
  //      AFTER the browser's next paint — so every single repair cycle
  //      guaranteed at least one rendered frame showing the badge
  //      missing, i.e. a visible flash, every time YouTube tore it out.
  //      MutationObserver callbacks are themselves scheduled as a
  //      microtask and the browser already coalesces every mutation from
  //      one synchronous block of work into a SINGLE callback invocation
  //      (one call, many MutationRecords) — so reacting synchronously
  //      right here, with no defer wrapper at all, repairs the DOM before
  //      anything is ever painted with the badge missing, and still gets
  //      the "one recreation per burst" behavior for free from the
  //      platform's own batching. The check itself is cheap
  //      (getElementById + a conditional insert), so there's no
  //      performance reason to defer it either.
  // ---------------------------------------------------------------------
  function findObserverScope() {
    const anchor = findTitleAnchor();
    if (anchor) {
      // Watch the anchor's parent, not the anchor itself — YouTube
      // replaces the anchor's OWN node wholesale on some rebuilds (not
      // just its children), which would silently stop a self-observing
      // MutationObserver from ever firing again after the first rebuild.
      return anchor.parentElement || anchor;
    }
    return document.body; // fallback before the title area exists yet
  }

  let currentObserverScope = null;
  const mo = new MutationObserver(() => {
    if (isWatchPage() && !document.getElementById('ycr-badge')) {
      updateBadge();
    }
    ensureObserverScope();
  });

  // Re-attach the observer when the title area appeared/moved since we last
  // attached (we started on document.body before the metadata container
  // existed, or YouTube swapped in a whole new container node). A detached
  // observed node never fires again, so this cannot rely on the observer's
  // own callback alone: checkForNavigation() (YouTube's navigate events and
  // the 1s poll) calls it too. Cost: one querySelector walk + a compare.
  function ensureObserverScope() {
    const desiredScope = findObserverScope();
    if (desiredScope === currentObserverScope) return;
    currentObserverScope = desiredScope;
    mo.disconnect();
    mo.observe(currentObserverScope, { childList: true, subtree: true });
  }
  ensureObserverScope();

  // A badge already on the page at this point was left by an earlier
  // injection (extension reloaded, then re-injected into this open tab);
  // its click handler belongs to a dead script. Drop it so the first
  // updateBadge() below mounts one this script owns.
  removeBadge();
  checkForNavigation();

  // ---- Messaging with popup ----
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    // Same sender-validation discipline as background.js's listener (OWASP
    // Insecure Message Passing guidance: treat every runtime message as
    // untrusted input, even though an external web page can't normally
    // reach a content script's onMessage listener without
    // externally_connectable declared, which this extension doesn't use).
    // sender.id is set by Chrome from the sending context's own extension
    // ID and can't be spoofed via the message payload.
    if (sender.id !== chrome.runtime.id) return;
    // Liveness check for popup/dashboard re-injection (inject.js): answered
    // on any page, since it only says this script's listener is up.
    if (msg && msg.type === 'PING') {
      sendResponse({ ok: true });
      return;
    }
    if (!isWatchPage()) {
      sendResponse({ ok: false, error: 'Not a YouTube watch page' });
      return;
    }
    if (msg.type === 'GET_STATE') {
      sendResponse({ ok: true, state });
      return;
    }
    // Scrape/analyze handlers share one single-flight lock with the badge
    // click (runExclusive); a concurrent trigger for the same generation is
    // rejected rather than run interleaved against the same state object.
    const respondExclusive = (fn, busyMsg, staleMsg) => {
      const run = runExclusive(fn);
      if (!run) {
        sendResponse({ ok: false, error: busyMsg });
        return true;
      }
      run.then(() => sendResponse({ ok: true, state })).catch(err => {
        sendResponse({ ok: false, error: err instanceof StaleAbortError ? staleMsg : String(err.message || err) });
      });
      return true;
    };
    const BUSY = 'An analysis is already in progress for this video.';
    if (msg.type === 'SCRAPE_COMMENTS') {
      return respondExclusive(
        gen => scrapeComments(msg.target || DEFAULT_FETCH_TARGET, gen),
        BUSY,
        'Navigated to a different video while scraping — please try again.'
      );
    }
    if (msg.type === 'ANALYZE') {
      return respondExclusive(async gen => {
        if (!state.comments.length) await scrapeComments(DEFAULT_FETCH_TARGET, gen);
        await runAnalysis({}, gen);
      }, BUSY, 'Navigated to a different video mid-analysis — please try again.');
    }
    if (msg.type === 'REDO_WITH_NOTE') {
      // Triggered from the dashboard after adding/editing a note on a past
      // analysis. Always re-scrapes fresh comments (the whole point is a
      // genuine redo) and passes the note through as an explicit correction
      // the model must address, plus a link back to the entry being corrected.
      return respondExclusive(async gen => {
        await scrapeComments(DEFAULT_FETCH_TARGET, gen);
        await runAnalysis({ userNote: msg.userNote, redoOfId: msg.redoOfId }, gen);
      }, 'An analysis is already in progress for this video — please wait for it to finish before redoing.',
      'Navigated to a different video mid-redo — please try again.');
    }
  });
})();
