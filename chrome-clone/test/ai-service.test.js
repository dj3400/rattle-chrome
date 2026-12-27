'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ai = require('../src/main/ai-service');

test('sanitizeConfig applies defaults and rejects bad endpoints', () => {
  assert.deepEqual(ai.sanitizeConfig(null), { provider: 'gemini', endpoint: '', model: ai.GEMINI_DEFAULT_MODEL });
  assert.deepEqual(ai.sanitizeConfig({ provider: 'openai', model: '  ', endpoint: 'javascript:alert(1)' }), {
    provider: 'openai', endpoint: '', model: ai.OPENAI_DEFAULT_MODEL,
  });
  assert.deepEqual(ai.sanitizeConfig({ provider: 'other', endpoint: 'http://127.0.0.1:9/v1/chat', model: ' test-model ' }), {
    provider: 'gemini', endpoint: 'http://127.0.0.1:9/v1/chat', model: 'test-model',
  });
});

test('normalizeMessages validates roles and content', () => {
  assert.deepEqual(ai.normalizeMessages([{ role: 'user', content: ' hi ' }, { role: 'system', content: 'x' }, { role: 'assistant', content: '' }]), [
    { role: 'user', content: 'hi' },
    { role: 'user', content: 'x' },
  ]);
  assert.throws(() => ai.normalizeMessages([]), /Enter a message/);
});

test('buildChatRequest builds Gemini and OpenAI requests', () => {
  const gemini = ai.buildChatRequest({ provider: 'gemini', model: 'gemini-test', endpoint: '' }, [{ role: 'user', content: 'Hello' }], 'secret-key');
  assert.match(gemini.url, /\/models\/gemini-test:generateContent$/);
  assert.equal(gemini.headers['x-goog-api-key'], 'secret-key');
  assert.equal(gemini.url.includes('secret-key'), false);
  assert.equal(gemini.body.contents[0].role, 'user');
  assert.equal(gemini.body.contents[0].parts[0].text, 'Hello');
  assert.ok(gemini.body.systemInstruction.parts[0].text.length > 0);

  const openai = ai.buildChatRequest({ provider: 'openai', model: 'local-model', endpoint: 'http://127.0.0.1:9/v1/chat/completions' }, [{ role: 'assistant', content: 'Hi' }, { role: 'user', content: 'Again' }], 'k');
  assert.equal(openai.url, 'http://127.0.0.1:9/v1/chat/completions');
  assert.equal(openai.headers.Authorization, 'Bearer k');
  assert.equal(openai.body.messages[0].role, 'system');
  assert.equal(openai.body.messages[1].role, 'assistant');
  assert.equal(openai.body.messages[2].content, 'Again');
  assert.throws(() => ai.buildChatRequest({ provider: 'gemini' }, [{ role: 'user', content: 'x' }], ''), /API key/);
});

test('parseAiResponse extracts answers and surfaces API errors', () => {
  assert.equal(ai.parseAiResponse('gemini', { candidates: [{ content: { parts: [{ text: 'Hel' }, { text: 'lo' }] } }] }), 'Hello');
  assert.equal(ai.parseAiResponse('openai', { choices: [{ message: { content: ' Hi there ' } }] }), 'Hi there');
  assert.throws(() => ai.parseAiResponse('gemini', { promptFeedback: { blockReason: 'SAFETY' } }), /blocked \(SAFETY\)/);
  assert.throws(() => ai.parseAiResponse('openai', { error: { message: 'bad key' } }), /bad key/);
  assert.throws(() => ai.parseAiResponse('gemini', { candidates: [] }), /no answer/);
});

test('sendChat posts the request and parses the response', async () => {
  let captured = null;
  const fetchImpl = async (url, init) => {
    captured = { url, init };
    return new Response(JSON.stringify({ choices: [{ message: { content: 'Local reply' } }] }), { status: 200 });
  };
  const answer = await ai.sendChat(
    { provider: 'openai', endpoint: 'http://127.0.0.1:9/v1/chat/completions', model: 'mock' },
    [{ role: 'user', content: 'ping' }],
    'test-key',
    { fetchImpl }
  );
  assert.equal(answer, 'Local reply');
  assert.equal(captured.init.method, 'POST');
  assert.equal(captured.init.headers.Authorization, 'Bearer test-key');
  assert.equal(JSON.parse(captured.init.body).messages.at(-1).content, 'ping');
});

test('sendChat streams with a byte cap and never uses response.json() for oversized bodies', async () => {
  let jsonCalled = false;
  let cancelled = false;
  const payload = JSON.stringify({ choices: [{ message: { content: 'x'.repeat(100) } }] });
  const body = new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from(payload)); },
    cancel() { cancelled = true; },
  });
  const response = new Response(body, { status: 200 });
  response.json = async () => {
    jsonCalled = true;
    return { choices: [{ message: { content: 'must not be returned' } }] };
  };
  await assert.rejects(
    () => ai.sendChat(
      { provider: 'openai', endpoint: 'http://127.0.0.1:9/v1/chat/completions', model: 'mock' },
      [{ role: 'user', content: 'ping' }],
      'test-key',
      { fetchImpl: async () => response, maxBytes: 64 },
    ),
    /too large|could not be read/i,
  );
  assert.equal(jsonCalled, false, 'response.json() must not allocate an unbounded body');
  assert.equal(cancelled, true, 'the oversized response body is cancelled');
});

test('sendChat reports HTTP and network failures', async () => {
  const failing = async () => new Response(JSON.stringify({ error: { message: 'invalid api key' } }), { status: 401 });
  await assert.rejects(
    () => ai.sendChat({ provider: 'gemini' }, [{ role: 'user', content: 'x' }], 'k', { fetchImpl: failing }),
    /invalid api key/
  );
  const network = async () => { throw new Error('connect ECONNREFUSED'); };
  await assert.rejects(
    () => ai.sendChat({ provider: 'gemini' }, [{ role: 'user', content: 'x' }], 'k', { fetchImpl: network }),
    /ECONNREFUSED/
  );
});
