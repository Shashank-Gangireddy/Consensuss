'use strict';
// Task 13 — every provider request carries the same output-token ceiling.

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

test('output-limit: OpenAI sends max_completion_tokens = 4096 (and not the deprecated max_tokens)', async () => {
  const bg = loadBackground();
  const bodies = capture(bg, OPENAI_OK);
  await bg.context.callOpenAI({ apiKey: 'k', model: 'gpt-4o-mini' }, 's', 'u');
  assert.equal(bodies[0].max_completion_tokens, 4096);
  assert.equal('max_tokens' in bodies[0], false);
});

test('output-limit: OpenAI falls back to max_tokens once if the API rejects max_completion_tokens', async () => {
  const bg = loadBackground();
  const bodies = [];
  bg.setFetch(async (url, opts) => {
    const body = JSON.parse(opts.body);
    bodies.push(body);
    if ('max_completion_tokens' in body) {
      return { ok: false, status: 400, text: async () => JSON.stringify({ error: { message: "Unrecognized request argument supplied: max_completion_tokens", param: 'max_completion_tokens' } }) };
    }
    return OPENAI_OK;
  });
  const out = await bg.context.callOpenAI({ apiKey: 'k', model: 'legacy' }, 's', 'u');
  assert.deepEqual(out.result, { a: 1 });
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].max_tokens, 4096);
  assert.equal('max_completion_tokens' in bodies[1], false);
});

test('output-limit: an unrelated OpenAI 400 is not retried', async () => {
  const bg = loadBackground();
  let n = 0;
  bg.setFetch(async () => { n++; return { ok: false, status: 400, text: async () => '{"error":{"message":"Invalid model"}}' }; });
  await assert.rejects(() => bg.context.callOpenAI({ apiKey: 'k', model: 'x' }, 's', 'u'), /OpenAI API error 400/);
  assert.equal(n, 1);
});

test('output-limit: Anthropic sends max_tokens = 4096', async () => {
  const bg = loadBackground();
  const bodies = capture(bg, ANTHROPIC_OK);
  await bg.context.callAnthropic({ apiKey: 'k', model: 'claude' }, 's', 'u');
  assert.equal(bodies[0].max_tokens, 4096);
});

test('output-limit: Gemini sends generationConfig.maxOutputTokens = 4096', async () => {
  const bg = loadBackground();
  const bodies = capture(bg, GEMINI_OK);
  await bg.context.callGemini({ apiKey: 'k', model: 'gemini' }, 's', 'u');
  assert.equal(bodies[0].generationConfig.maxOutputTokens, 4096);
});

test('output-limit: the Reddit query-builder call carries the same limit (goes through the shared provider functions)', async () => {
  const bg = loadBackground();
  const bodies = [];
  bg.setFetch(async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: '{"query":"q"}' }] }, finishReason: 'STOP' }], usageMetadata: {} }) };
  });
  await bg.context.buildRedditQueryWithLLM('t', { top_recommendation: 'r' }, { provider: 'gemini', apiKey: 'k', model: 'm' });
  assert.equal(bodies[0].generationConfig.maxOutputTokens, 4096);
});
