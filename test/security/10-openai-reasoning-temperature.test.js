'use strict';
// OpenAI reasoning models (o-series, gpt-5 family) reject any non-default
// temperature on Chat Completions with a 400 whose structured error has
// param === 'temperature'. callOpenAI omits temperature for known reasoning
// IDs and, as a safety net for future models, retries exactly once without
// it when a 400 names temperature as the offending param.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadBackground } = require('../helpers/load-background');

const KEY = 'sk-test-SECRET-key-123';

function okResponse(usage = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 }, finish = 'stop', content = '{"a":1}') {
  return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content }, finish_reason: finish }], usage }) };
}

function err400(param, message = 'bad value') {
  const body = JSON.stringify({ error: { message, type: 'invalid_request_error', param, code: 'unsupported_value' } });
  return { ok: false, status: 400, text: async () => body };
}

const TEMP_400 = () => err400('temperature', "Unsupported value: 'temperature' does not support 0.2 with this model. Only the default (1) value is supported.");

function scripted(bg, responses) {
  const bodies = [];
  bg.setFetch(async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    const r = responses[Math.min(bodies.length - 1, responses.length - 1)];
    return typeof r === 'function' ? r() : r;
  });
  return bodies;
}

for (const model of ['o4-mini', 'o3', 'o1', 'gpt-5', 'gpt-5-mini']) {
  test(`openai-reasoning: ${model} request body omits temperature`, async () => {
    const bg = loadBackground();
    const bodies = scripted(bg, [okResponse()]);
    const out = await bg.context.callOpenAI({ apiKey: KEY, model }, 's', 'u');
    assert.deepEqual(out.result, { a: 1 });
    assert.equal(bodies.length, 1);
    assert.equal('temperature' in bodies[0], false);
  });
}

test('openai-reasoning: gpt-4o keeps temperature 0.2', async () => {
  const bg = loadBackground();
  const bodies = scripted(bg, [okResponse()]);
  await bg.context.callOpenAI({ apiKey: KEY, model: 'gpt-4o' }, 's', 'u');
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].temperature, 0.2);
});

test('openai-reasoning: a 400 with param "temperature" retries exactly once without it and succeeds', async () => {
  const bg = loadBackground();
  const bodies = scripted(bg, [TEMP_400, okResponse({ prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 })]);
  const out = await bg.context.callOpenAI({ apiKey: KEY, model: 'future-model-x' }, 's', 'u');
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].temperature, 0.2);
  assert.equal('temperature' in bodies[1], false);
  // Everything else is unchanged on the retry.
  assert.deepEqual({ ...bodies[0], temperature: undefined }, { ...bodies[1], temperature: undefined });
  assert.deepEqual(out.result, { a: 1 });
  // Usage comes from the retried (successful) response.
  assert.deepEqual(JSON.parse(JSON.stringify(out.usage)), { promptTokens: 5, completionTokens: 3, totalTokens: 8 });
});

test('openai-reasoning: truncation detection still applies to the retried response', async () => {
  const bg = loadBackground();
  const bodies = scripted(bg, [TEMP_400, okResponse({}, 'length', '{"a":')]);
  await assert.rejects(() => bg.context.callOpenAI({ apiKey: KEY, model: 'future-model-x' }, 's', 'u'), /cut off/);
  assert.equal(bodies.length, 2);
});

test('openai-reasoning: a 400 naming a different param is not retried', async () => {
  const bg = loadBackground();
  const bodies = scripted(bg, [err400('response_format'), okResponse()]);
  await assert.rejects(() => bg.context.callOpenAI({ apiKey: KEY, model: 'gpt-4o' }, 's', 'u'), /OpenAI API error 400/);
  assert.equal(bodies.length, 1);
});

test('openai-reasoning: a 400 that only mentions temperature in the message (no param) is not retried', async () => {
  const bg = loadBackground();
  const bodies = scripted(bg, [err400(null, 'temperature is wrong'), okResponse()]);
  await assert.rejects(() => bg.context.callOpenAI({ apiKey: KEY, model: 'gpt-4o' }, 's', 'u'), /OpenAI API error 400/);
  assert.equal(bodies.length, 1);
});

test('openai-reasoning: a second 400 after the retry is surfaced, no third attempt', async () => {
  const bg = loadBackground();
  const bodies = scripted(bg, [TEMP_400, () => err400('messages', 'second failure')]);
  await assert.rejects(
    () => bg.context.callOpenAI({ apiKey: KEY, model: 'future-model-x' }, 's', 'u'),
    (e) => {
      assert.match(e.message, /OpenAI API error 400/);
      assert.match(e.message, /second failure/);
      assert.equal(e.message.includes(KEY), false);
      return true;
    }
  );
  assert.equal(bodies.length, 2);
});

test('openai-reasoning: a non-JSON 400 body is surfaced without retry', async () => {
  const bg = loadBackground();
  const bodies = scripted(bg, [{ ok: false, status: 400, text: async () => '<html>bad</html>' }, okResponse()]);
  await assert.rejects(() => bg.context.callOpenAI({ apiKey: KEY, model: 'gpt-4o' }, 's', 'u'), /OpenAI API error 400: <html>bad<\/html>/);
  assert.equal(bodies.length, 1);
});

test('openai-reasoning: errors never contain the API key', async () => {
  const bg = loadBackground();
  scripted(bg, [TEMP_400, TEMP_400]);
  await assert.rejects(
    () => bg.context.callOpenAI({ apiKey: KEY, model: 'gpt-4o' }, 's', 'u'),
    (e) => { assert.equal(e.message.includes(KEY), false); return true; }
  );
});
