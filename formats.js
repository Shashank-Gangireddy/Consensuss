// formats.js — single source of truth for per-format recommendation rules.
// Loaded by background.js (importScripts) and popup.html (<script>).
// test/regression/format-rules-consistency.test.js keeps this in sync with
// the PART 2 prompt in background.js's buildPrompt().
globalThis.CONSENSUS_FORMATS = Object.freeze({
  // Prompt says "top_recommendation = null (not applicable)".
  NO_RECOMMENDATION: new Set(['Explainer/Concept', 'Outcome/Result Claim']),
  // Prompt actively asks for a pick, so an empty one means "no consensus found".
  RECOMMENDATION_EXPECTED: new Set(['Comparison', 'List/Roundup', 'Review',
    'Bug Fix / Patch / Troubleshooting', 'Tutorial/Howto', 'Advice/Opinion']),
});

globalThis.hasUsableRecommendation = r =>
  !!r && typeof r.top_recommendation === 'string' && r.top_recommendation.trim() !== '' &&
  !globalThis.CONSENSUS_FORMATS.NO_RECOMMENDATION.has(r.video_format);
