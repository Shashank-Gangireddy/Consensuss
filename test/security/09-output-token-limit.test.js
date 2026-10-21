'use strict';
// Output-token caps: only Anthropic sets one (max_tokens is a required
// parameter there). OpenAI and Gemini send no cap: on reasoning / thinking
// models (OpenAI o-series/gpt-5, Gemini 2.5/3) the cap also counts
// reasoning/thinking tokens, so a fixed ceiling turns working analyses into
// MAX_TOKENS failures, and a large cap 400s on non-reasoning OpenAI models
// with lower output ceilings.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadBackground } = require('../helpers/load-background');

const OPENAI_OK = { ok: true, json: async () => ({ choices: [{ message: { content: '{"a":1}' }, finish_reason: 'stop' }], usage: {} }) };
const ANTHROPIC_OK = { ok: true, json: async () => ({ content: [{ type: 'text', text: '{"a":1}' }], stop_reason: 'end_turn', usage: {} }) };
const GEMINI_OK = { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: '{"a":1}' }] }, finishReason: 'STOP' }], usageMetadata: {} }) };

function capture(bg, response) {
  const bodies = [];
  bg.setFetch(async (url, opts) => { bodies.push(JSON.parse(opts.body)); return response; });
  return bodies;
}

test('output-limit: Anthropic sends the required max_tokens = 4096', async () => {
  const bg = loadBackground();
  const bodies = capture(bg, ANTHROPIC_OK);
  await bg.context.callAnthropic({ apiKey: 'k', model: 'claude' }, 's', 'u');
  assert.equal(bodies[0].max_tokens, 4096);
});

test('output-limit: OpenAI sends neither max_tokens nor max_completion_tokens', async () => {
  const bg = loadBackground();
  const bodies = capture(bg, OPENAI_OK);
  const out = await bg.context.callOpenAI({ apiKey: 'k', model: 'o3' }, 's', 'u');
  assert.deepEqual(out.result, { a: 1 });
  assert.equal(bodies.length, 1);
  assert.equal('max_tokens' in bodies[0], false);
  assert.equal('max_completion_tokens' in bodies[0], false);
});

test('output-limit: an OpenAI 400 is surfaced once, not retried', async () => {
  const bg = loadBackground();
  let n = 0;
  bg.setFetch(async () => { n++; return { ok: false, status: 400, text: async () => '{"error":{"message":"max_completion_tokens bad"}}' }; });
  await assert.rejects(() => bg.context.callOpenAI({ apiKey: 'k', model: 'x' }, 's', 'u'), /OpenAI API error 400/);
  assert.equal(n, 1);
});

test('output-limit: Gemini sends no generationConfig.maxOutputTokens', async () => {
  const bg = loadBackground();
  const bodies = capture(bg, GEMINI_OK);
  await bg.context.callGemini({ apiKey: 'k', model: 'gemini-2.5-pro' }, 's', 'u');
  assert.equal('maxOutputTokens' in (bodies[0].generationConfig || {}), false);
});

test('output-limit: the Reddit query-builder (shared provider fns) sends no Gemini cap either', async () => {
  const bg = loadBackground();
  const bodies = [];
  bg.setFetch(async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: '{"query":"q"}' }] }, finishReason: 'STOP' }], usageMetadata: {} }) };
  });
  await bg.context.buildRedditQueryWithLLM('t', { top_recommendation: 'r' }, { provider: 'gemini', apiKey: 'k', model: 'm' });
  assert.equal('maxOutputTokens' in (bodies[0].generationConfig || {}), false);
});

test('output-limit: truncation detection is kept (OpenAI finish_reason "length")', async () => {
  const bg = loadBackground();
  bg.setFetch(async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{"a":' }, finish_reason: 'length' }], usage: {} }) }));
  await assert.rejects(() => bg.context.callOpenAI({ apiKey: 'k', model: 'x' }, 's', 'u'), /cut off/);
});
