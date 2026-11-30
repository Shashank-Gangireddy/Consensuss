# Changelog

All notable changes to the Consensus extension are logged here. Bump the
version in `manifest.json` alongside every entry — the Chrome Web Store
rejects a re-upload with an unchanged version number.

## [3.9.3] - 2026-11-30
Listing-only update, no behavior change.
- `manifest.json` name changed from "Consensus" to "Consensus - Clickbait
  Checker for YouTube", and description reworded, for Chrome Web Store SEO
  (name/summary are pulled from the package, not editable in the dashboard).

## [3.9.2] - 2026-10-21
Follow-up to 3.9.1. A review of the earlier bug fixes found several that
patched symptoms or could still fail, so this release reworks them. Ships
together with 3.9.1, which was never pushed on its own.

**Rating logic**
- A missing or misspelled verdict now fails the analysis instead of quietly
  becoming "Insufficient Evidence". Same rule the 3.9.1 rating fix applied.
- Ratings must be a number from 1 to 10. Values like "0x7", 0 or 15 are
  rejected instead of being clamped into something that looks real.
- "Insufficient Evidence" now means no rating at all (`rating: null`),
  decided once in the background. No guidance penalty is applied to it, and
  the badge, popup, dashboard and CSV export show no number. Old history
  entries with a stored number are handled the same way.
- Videos with fewer than 6 usable comments no longer cost an API call. They
  get a rotating message instead ("Gang, atp just watch it through lmfao"
  and nine others) plus a line saying how many comments were usable. A
  redo with a note on one of these videos still turns the note into a
  guidance rule.
- The dashboard's redo status now says when a video had too few comments to
  re-rate, with the usable count, and whether the note was still saved as a
  guidance rule. A redo that failed inside the analysis (for example the
  cooldown) now shows as "Failed" instead of "Done".

**Recommendations and Reddit**
- New `formats.js` holds the per-format recommendation rules, shared by the
  background and the popup instead of two hand-synced copies that had
  already drifted. News/Commentary, Entertainment/Vlog and Other videos can
  now use "Check against Reddit" when they have a recommendation, matching
  what the prompt asks the model for. A test checks the rules against the
  prompt text.
- Reddit validation reads the analysis cached for that video and ignores the
  copy sent in the message.

**Content script**
- Fixed analyzing a video after in-app navigation using the previous
  video's comments (identical counts for two different videos). The page
  bridge now reads YouTube's live page data, tags what it publishes with
  the video id it belongs to, and the content script ignores data for any
  other video. That covers the comment tokens and the category/tags. If
  no matching data shows up within about 4 seconds it falls back to
  scrolling the page, and that fallback uses only comment threads whose
  own link names the video being analyzed. A thread it cannot trace (the
  previous video's leftovers look the same as a thread caught
  mid-render) is skipped, and if nothing on the page can be traced at all
  it stops with "Could not tell which video the comments on this page
  belong to" rather than handing over an unverifiable pile.
- Fixed the video title doing the same thing the comments did: a title
  from a video you had just been watching could be attached to the next
  video's analysis (a history row whose title belonged to a different
  video). The title was read off the page's heading, which lags in-app
  navigation and says nothing about which video it belongs to, and the
  last retry accepted whatever was on screen. The title now comes from
  YouTube's own player data for a named video id, the same binding the
  comments and tags use. If it can't be confirmed within about 4 seconds
  the analysis stops with "Could not confirm this video's title" instead
  of sending the wrong one, and until then the popup shows no title
  rather than the previous video's.
- One shared single-flight lock (`runExclusive`) for the badge, popup,
  dashboard redo and scrape triggers, replacing four copied status checks.
  It is released on navigation and on errors, so a failed scrape no longer
  leaves a video stuck on "already in progress".
- The badge observer re-attaches when YouTube swaps the title container,
  which the 3.9.1 version could not detect.
- Title retries run once per video instead of on every 1s poll, and
  re-arm if YouTube's page data hasn't named the video's title yet.
- After the DOM-scroll comment fallback, the page jumps straight back to
  where you were. The old smooth-scroll, 2s poll and forced jump to the top
  are gone.
- Removed a `history.pushState` hook that never ran (it lived in the
  isolated world).
- The video's category, tags and description are now bound to the video
  the same way the title is, and taken together with it. Before, they were
  read once when the comments started loading and quietly left empty if
  YouTube's player data was still the previous video's at that instant,
  which could send the analysis down the wrong path.
- The link saved with each analysis now always points at the analyzed
  video. It used to be the address bar at send time, which can already
  show the next video.
- Fixed the content script starting up without a video id (a constant was
  used before it was defined, and the error was swallowed).
- Opening the popup or redoing from the dashboard on a YouTube tab that was
  open before the extension was installed or reloaded works again. Both now
  load the page bridge the same way the manifest does (the popup didn't load
  it at all, the dashboard loaded it where it can't read YouTube's data),
  plus both stylesheets, and wait for the content script to answer instead
  of sleeping a fixed time. Before, every analysis on such a tab failed
  with "Could not confirm this video's title".

**Popup and dashboard**
- The popup's "Fetching comments… (N found)" counts up again; it always
  said 0.
- The popup colours a 7/10 as middling, like the badge and dashboard
  already did. All three use the same rating bands (8 and up is good).
- Learned guidance can be toggled, edited, deleted and imported from the
  dashboard again. The background was dropping every message from the
  dashboard tab because it wasn't a YouTube page. Extension pages are now
  accepted, and YouTube pages may only send the two messages the content
  script actually uses.

**Security and limits**
- Untrusted text going into prompts (comments, Reddit threads, titles,
  notes) has `<` and `>` replaced, so a comment can't close the
  "untrusted" block early. Reddit evidence is now wrapped as untrusted too.
- Rate limits are checked and recorded in one serialized step, only before
  real paid calls, and stored in `chrome.storage.session` so a service
  worker restart no longer resets them. Requests without a valid video ID
  are rejected.
- Anthropic's required output limit is now a named constant (4096). OpenAI
  and Gemini stay uncapped on purpose: their limits count reasoning or
  thinking tokens, and a cap broke thinking models during review.
- OpenAI reasoning models (o1, o3, o4-mini, gpt-5 and similar) work again.
  They only accept the default temperature, so it is no longer sent for
  those model IDs. If another model rejects the temperature with a 400
  that names `temperature` as the bad parameter, the request is retried
  once without it. Other errors are not retried.
- `minimum_chrome_version` set to 102 (needed for `storage.session`).

**Tests**
- Suite goes from 81 to 214 tests. Regex checks on source code in the
  flicker, rating and security tests (HTML escaping, synthetic badge clicks,
  postMessage origin checks, sender.id check) were replaced with behaviour
  tests, and each new test was confirmed to fail without its fix. A failing
  content-script test no longer hangs `npm test`.

## [3.9.1] - 2026-09-15
- **Fixed cross-video race condition**: comments/results from one video
  could leak into another when an async scrape or analysis was still in
  flight (e.g. mid-fetch/mid-LLM-call) at the moment the user navigated to
  a different video, re-analyzed after a page refresh, or fired a second
  trigger (badge click + popup/dashboard) for the same video. Fixed with a
  monotonic `stateGeneration` counter: every async mutator captures its
  generation up front and checks it (`assertFresh`/`isStale`) before every
  write and at every fetch-loop iteration, throwing `StaleAbortError` to
  abandon a stale run cleanly instead of contaminating the active video's
  state. Also added the same single-flight guard (already present on the
  on-page badge click) to the `SCRAPE_COMMENTS`/`ANALYZE`/`REDO_WITH_NOTE`
  message handlers driven by the popup/dashboard.
- **Fixed fake 5/10 rating**: a missing/non-numeric model rating used to
  silently default to `Math.round(Number(x) || 5)` — a fabricated score
  indistinguishable from a real one. Now throws instead of faking a
  result; the UI no longer shows a numeric rating next to an
  "Insufficient Evidence" verdict.
- **Fixed badge flicker**: the badge re-mount `MutationObserver` watched
  `document.body` with `subtree:true` and recreated the badge once per
  mutation record with no debouncing, causing a rapid remove/reinsert
  cycle on YouTube re-render bursts. Now scoped to the title anchor's
  parent, reacts synchronously (a prior debounce attempt via
  `setTimeout(fn, 0)` was backwards — it guaranteed a rendered frame with
  the badge missing on every repair cycle), and `updateBadge()` skips
  className/textContent/title writes when the value hasn't changed.
- **Badge text trimmed** to `score/10 — verdict` only (or the lean label
  on the vibes path, or `Insufficient Evidence` alone); video format,
  rating dimension, evidence volume, and cached-ness moved to the badge's
  hover tooltip. Popup/dashboard detail views are unchanged.
- 30 new regression tests added across
  `test/regression/{race-condition-video-switch,badge-flicker-fix,
  badge-text-reduction,fabricated-rating-fix}.test.js` plus a new jsdom
  harness (`test/helpers/load-content.js`) that loads `content.js` for
  deterministic async-race testing. Full suite: 81/81 passing.

## [3.9.0] - 2026-09-14
- **Minimalist UI redesign across all three extension surfaces**
  (popup, dashboard, settings), replacing the dark mint/amber/red
  card-based theme with a white/black, Work Sans, no-cards/gradients/
  pills language matching the website's 2026-09-14 redesign. Popup and
  dashboard follow `design-mockup/popup-minimalist.html` and
  `dashboard-minimalist.html`; settings has no dedicated mockup and
  follows the same design system.
  - Every colored "box" (critical flag, guidance enforcement,
    recommendation, reddit) is now a heading + paragraph separated by a
    thin top rule instead of a colored rounded card. The rating hero's
    number/verdict text stays colored by score (soft red/amber/green) —
    the one place color still carries meaning.
  - Dashboard reordered: compact single-line usage-stats row → Learned
    Guidance as a full-width hero (pointer-marker rules, tags in a
    right-hand column, own internal scroll past ~3 rules) → Analysis
    history pulled to the bottom (own internal scroll past ~8 rows).
    Replaces the old 5-card stat grid + collapsible guidance panel.
  - New dark-mode toggle (sun/moon button) on all three pages, a literal
    color inversion of the same skin, persisted to
    `chrome.storage.local.uiDarkMode` and shared across popup/dashboard/
    settings so the choice carries over between them.
  - Self-hosted Work Sans variable font added under `fonts/` (the
    Google Fonts CDN used in the design mockups can't load inside the
    actual extension pages under the `default-src 'self'` CSP).
  - No logic changes: every element id/class `popup.js`/`dashboard.js`/
    `options.js` depend on is unchanged; settings' status-line inline
    `style.color` assignments were replaced with CSS classes
    (`status-ok`/`status-err`/`status-progress`) so dark mode inverts
    them correctly, with no behavior change.

## [3.8.4] - 2026-09-14
- **Reddit search-query builder is now LLM-driven instead of heuristic.**
  Replaces the old regex/keyword-extraction `buildRedditQuery()` with a
  dedicated small LLM call (`buildRedditQueryWithLLM`) that takes the
  video title + crowd top_recommendation and returns the search query
  directly, run before the Reddit search itself.
  - New failure-cooldown (`REDDIT_QUERY_FAILURE_COOLDOWN_MS`, 30s),
    separate from the normal per-video debounce, so a failed query-builder
    call doesn't get immediately retried and burn another paid call.
  - Server-side gate in `validateWithReddit`: Reddit validation now
    requires a *usable* top_recommendation on a format actually eligible
    for one (`FORMATS_WITH_RECOMMENDATION`), not just any truthy
    top_recommendation — mirrors the same gating the popup CTA already
    used, closing a path where a stray message or a model disobeying its
    own "top_recommendation = null" instruction could still fire a paid
    query-builder call with nothing to anchor on.
  - Combined token usage/cost across both LLM calls (query-builder +
    evidence synthesis) is now what's shown/logged for one "Check against
    Reddit" click, not just the second call's cost.
  - popup.js: the "Check against Reddit" CTA is gated the same way,
    and its in-progress status line now reads "Working out the best
    Reddit search, then reading top threads…".
  - content.js: `scrollBackToVideo()` is now self-verifying — polls
    `scrollY` after the smooth scroll and forces an instant scroll as a
    fallback if it hasn't actually landed within 2s, instead of a
    fire-and-forget smooth scroll that could silently stop partway.
  - Manual smoke test: `test/manual-reddit-llm-query.js` (not part of
    `npm test`) covers the happy path, a query-builder failure + its
    retry cooldown, and the two "no usable recommendation" rejection
    paths.
- **Dashboard: Learned Guidance panel is now collapsible**, collapsed by
  default with a rule-count summary pill ("N active rules · M off ·
  K critical") visible while collapsed, reviewed first as a design mock
  (`dashboard-mock.html`) before landing in `dashboard.html`/`.css`/`.js`.
- **Dashboard: removed the "Accurate?" thumbs-up/down column** from the
  history table — untracked field with no wiring beyond storing the
  value; cut for a cleaner table with tighter column count.
- **Website mockups added** (`design-mockup/minimal-home.html`,
  `design-mockup/minimal-security.html`): a minimalist one-page layout
  for the public site (instinct.com-style plain typographic layout, Work
  Sans font matching manassaloi.com) collapsing the current Setup section
  into a short bullet list and moving Security to its own page.

## [3.8.3] - 2026-09-12
- **Popup UI cleanup: consistent spacing and clearer top-to-bottom
  information flow**, reviewed and iterated as a design mockup
  (`design-mockup/popup-clean-scroll.html`) before landing in
  `popup.html`/`popup.css`. No behavior/logic changes — HTML ids and
  popup.js are untouched.
  - Rating hero (score/verdict) now always leads the result — previously
    the critical-flag and guidance-enforcement boxes could render above
    it, burying the anchor everything else refers back to.
  - Added a single "category · judged-on" eyebrow line directly under
    the hero (dim gray, quiet metadata) instead of two separate tag
    lines in different spots.
  - The "Disputed" badge no longer fights the giant rating number for
    the same baseline — it now stacks under the verdict, right-aligned,
    and its text is legible (fixed a pre-existing contrast bug where
    `--amber-text` made the badge's own text nearly invisible against
    its background).
  - Critical-flag, guidance-enforcement, recommendation, and Reddit
    boxes now share one box shape (radius/padding/label style), and the
    guidance-enforcement list's text now aligns flush with the
    critical-flag box's paragraph above it (previously bulleted/indented
    differently).
  - One spacing scale (4/8/12/16px) replaces the prior ad-hoc mix of
    4/6/8/10/12/14px margins across the popup.
  - Token-usage footnote is now pinned to the very bottom of the result
    as a footer, instead of appearing mid-scroll between content blocks.
- No new permissions, host_permissions, or CSP changes — CSS/HTML only.

## [3.8.2] - 2026-09-12
- **Fixed ordinary "Learned Guidance" rules incorrectly tanking ratings on
  unrelated videos**, sometimes collapsing them all the way to
  "Insufficient Evidence" despite well above the minimum-comment floor.
  Root cause: every active guidance rule (up to 25 most recent) was
  injected into the prompt as "binding" for EVERY analysis, regardless of
  whether the rule's `scope` (e.g. "Comparison", "Tutorial/Howto")
  actually matched the video being rated — a rule learned from one
  Advice/Opinion video's correction could get force-applied to a
  completely unrelated Tutorial or Product Review, plus a code-side
  penalty for any "unresolved" rule the model didn't apply on top.
  - **Ordinary (non-critical) guidance rules are no longer shown to the
    model before it rates a video.** The model now judges purely from
    the video's title/category/tags and the comment evidence, using the
    existing weighted-evidence rules already in the system prompt
    (breadth-over-intensity, near-duplicate clustering, evidence-volume
    tiering, minimum-sample floor).
  - **Guidance is now matched deterministically AFTER the model
    responds**, against its already-formed result: a rule only applies
    if its `scope` fits the model's own classified `video_format`
    (or is `global`) AND its wording substantively overlaps what the
    model actually wrote in its summary/contradicting points. Only a
    genuine match applies a rating penalty.
  - **CRITICAL (creator-genuineness) guidance is unchanged** — still
    shown to the model up front, since it benefits from the model
    actively watching for a specific red flag (staged content, bought
    engagement) while forming its judgment.
  - Removed the `guidance_impact` self-report schema field (the model no
    longer sees ordinary guidance, so it has nothing to self-report on).
- No new permissions, host_permissions, or CSP changes — logic-only.

## [3.8.1] - 2026-09-09
- **Fixed a "No JSON object found in model response" error** that could
  fire even on a healthy 200 response, with no clue why. Root cause: the
  Anthropic call used a hardcoded `max_tokens: 1024`, which some
  models/responses exceed — the response gets cut off mid-JSON-object
  before the closing `}`, and the old `extractJson()` just reported "no
  JSON object found" (or a bare `SyntaxError` if a stray `}` from a nested
  field happened to be present) with no indication it was a token-budget
  problem, and no visibility into what the model actually sent.
  - Raised Anthropic's `max_tokens` from 1024 to 4096.
  - All three providers (OpenAI `finish_reason`, Anthropic `stop_reason`,
    Gemini `finishReason`) are now checked for a `MAX_TOKENS`/`length`
    cutoff *before* attempting to parse, and raise a specific "response
    was cut off" error instead of falling through to a generic JSON error.
  - OpenAI/Gemini content-filter and safety-block cases are now also
    named explicitly instead of falling through to the same generic path.
  - `extractJson()` now always includes a snippet of the actual raw model
    output in its error message (previously logged nothing), and
    distinguishes "no `{`/`}` found at all" from "found braces but
    `JSON.parse` still failed" (most likely truncation mid-object).
- No new permissions, host_permissions, or CSP changes — logic-only.

## [3.8.0] - 2026-09-09
- **Removed hardcoded default models.** Previously, leaving the Model field
  blank in Options silently fell back to a per-provider default
  (`gpt-4o-mini` / `claude-3-5-haiku-20241022` / `gemini-1.5-flash`). The
  Anthropic default had been retired by Anthropic and returned a 404 on
  every call, which — combined with the old `callAnthropic` swallowing a
  non-text response into a bare "Empty model response" — made the real
  cause invisible. Providers can retire/rename model ids at any time, so
  guessing one is inherently fragile. Now:
  - There is no default for any provider. `background.js` calls
    `requireModel()` before ever attempting an LLM request; if no model is
    saved, the error is immediately actionable ("No model selected. Open
    the extension options, fetch available models for your provider, and
    choose one.") instead of a silent bad guess or a generic failure two
    layers downstream.
  - The Model field in Options is now marked required (`required` HTML
    attribute + Save-time validation), and the help text explains why
    there's no default and points at "Fetch available models".
  - `callAnthropic` also now inspects `stop_reason` and content block
    types when a 200 response contains no usable text (e.g. a safety
    refusal or `max_tokens` cutoff before any text block) and reports the
    specific reason instead of a bare "Empty model response".
- No new permissions, host_permissions, or CSP changes — logic-only.

## [3.7.1] - 2026-09-01
- Security hardening (proactive audit, no known incident):
  - Badge click handler now requires `event.isTrusted` — a synthetic
    click dispatched by another script sharing the YouTube page DOM (e.g.
    another extension's content script, a userscript) can no longer
    trigger analysis.
  - `videoId` is now validated against YouTube's real 11-char ID shape
    both where it's read (content.js `getVideoId`) and where it's
    received (background.js message listener) — closes a spoofed-videoId
    bypass of the per-video cooldown and removes any use of an
    attacker-controlled string as a raw cache/map key.
  - Added a GLOBAL sliding-window rate limit (12 calls/minute across all
    videos, independent of the existing per-video 5s cooldown) in
    background.js, so a loop of fake videoIds can no longer sail past the
    per-video cooldown to spam paid LLM calls and drain the user's API
    budget.
  - Both LLM system prompts now explicitly warn that the VIEWER COMMENTS
    block is untrusted, attacker-postable text and must never be treated
    as instructions; the comment block is now wrapped in an explicit
    `<viewer_comments untrusted="true">` delimiter in the user message —
    defense against prompt injection via a planted YouTube comment trying
    to manipulate the rating/verdict.
  - Fixed `escapeHtml()` in dashboard.js to also encode `"`/`'` (the
    previous textContent→innerHTML trick only encoded `&`/`<`/`>`), since
    its output is reused inside quoted HTML attribute values (e.g.
    `title="..."`) fed by LLM-generated text.
- No new permissions, host_permissions, or CSP changes — logic-only.

## [3.7.0] - 2026-08-29
- Comment-selection logic reworked based on Reddit/Steam consensus-ranking
  research (Wilson score confidence intervals, Steam review-count gating):
  - **Near-duplicate clustering**: comments whose wording is highly
    similar (word-overlap ≥ 0.55, reusing the existing guidance-dedup
    similarity function) are merged into one cluster before ranking, so
    copy-paste/echo replies count as one point of evidence — not N
    independent commenters — while still surfacing "~N near-identical
    comments echoing this" to the LLM so it isn't blind to genuine volume.
  - **Deterministic minimum-sample floor for the claim path**: below
    `MIN_COMMENTS_FOR_CLAIM_VERDICT` (6) analyzed comments, verdict is
    forced to "Insufficient Evidence" regardless of what the model
    returned — same floor already existed for the vibes path, now applied
    consistently to claim ratings too.
  - **"Disputed" flag**: when supporting and contradicting points are both
    substantial and roughly balanced, `result.contested` is set (shown as
    a badge in the popup and a dashboard/CSV column) — separates "actively
    disputed" from "thin/mixed evidence," mirroring Reddit's
    Controversial-sort principle of treating polarization as its own
    signal rather than averaging it away.
- No new permissions, host_permissions, or CSP changes — logic-only.

## [3.6.2] - 2026-08-27
- Current published/publish-ready baseline.
- Security hardening: restricted `postMessage` target origin + origin
  validation on receipt, `sender.id` validation in the background worker,
  HTML-escaping of `videoUrl`/`provider`/`model` fields, explicit
  `content_security_policy`, per-minute rate limit on `ANALYZE_CLAIM`.

<!--
## [X.Y.Z] - YYYY-MM-DD
### Added / Changed / Fixed
- ...
-->
