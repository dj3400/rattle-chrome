'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const translate = require('../src/main/translate');

test('supported languages and names', () => {
  assert.equal(translate.isSupportedLanguage('es'), true);
  assert.equal(translate.isSupportedLanguage('zh-CN'), true);
  assert.equal(translate.isSupportedLanguage('xx'), false);
  assert.equal(translate.languageName('fr'), 'French');
  assert.equal(translate.languageName('zz'), 'zz');
});

test('buildTranslateUrl encodes query and target, honours endpoint override', () => {
  const url = new URL(translate.buildTranslateUrl('Hello & goodbye', 'de', 'auto', 'http://127.0.0.1:9/translate'));
  assert.equal(url.origin, 'http://127.0.0.1:9');
  assert.equal(url.pathname, '/translate');
  assert.equal(url.searchParams.get('q'), 'Hello & goodbye');
  assert.equal(url.searchParams.get('tl'), 'de');
  assert.equal(url.searchParams.get('sl'), 'auto');
  assert.equal(url.searchParams.get('client'), 'gtx');
  assert.equal(url.searchParams.get('dt'), 't');
  const defaultUrl = translate.buildTranslateUrl('hi', 'es');
  assert.match(defaultUrl, /^https:\/\/translate\.googleapis\.com\/translate_a\/single\?/);
});

test('parseTranslateResponse joins segments and reads detected language', () => {
  const parsed = translate.parseTranslateResponse([[['Hola ', 'Hello ', null], ['mundo', 'world', null]], null, 'en']);
  assert.equal(parsed.text, 'Hola mundo');
  assert.equal(parsed.detected, 'en');
  assert.throws(() => translate.parseTranslateResponse('not json'), /invalid JSON/);
  assert.throws(() => translate.parseTranslateResponse({}), /Unexpected response/);
});

test('translateText uses injected fetch and validates response', async () => {
  let requested = '';
  const fetchImpl = async (url) => {
    requested = url;
    return new Response(JSON.stringify([[['Bonjour', 'Hello', null]], null, 'en']), { status: 200 });
  };
  const result = await translate.translateText('Hello', 'fr', { fetchImpl, endpoint: 'http://mock/translate' });
  assert.equal(result.text, 'Bonjour');
  assert.match(requested, /tl=fr/);
  await assert.rejects(() => translate.translateText('Hello', 'zz', { fetchImpl }), /Unsupported language/);
  const failing = async () => new Response('{}', { status: 503 });
  await assert.rejects(() => translate.translateText('Hello', 'fr', { fetchImpl: failing }), /failed \(503\)/);
});

test('translateTexts preserves order and limits concurrency', async () => {
  let active = 0;
  let peak = 0;
  let calls = 0;
  const fetchImpl = async (url) => {
    active += 1;
    peak = Math.max(peak, active);
    calls += 1;
    const q = new URL(url).searchParams.get('q');
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return new Response(JSON.stringify([[[`[${q}]`, q, null]]]), { status: 200 });
  };
  const out = await translate.translateTexts(['a', 'b', 'c', 'd', 'e'], 'es', {
    fetchImpl,
    endpoint: 'http://mock/translate',
    concurrency: 2,
  });
  assert.deepEqual(out, ['[a]', '[b]', '[c]', '[d]', '[e]']);
  assert.equal(calls, 5);
  assert.ok(peak <= 2);
});

test('translateText streams with a byte cap and never uses response.json() for oversized bodies', async () => {
  let jsonCalled = false;
  let cancelled = false;
  const payload = JSON.stringify([[[['x'.repeat(100), 'x', null]]]]);
  const body = new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from(payload)); },
    cancel() { cancelled = true; },
  });
  const response = new Response(body, { status: 200 });
  response.json = async () => {
    jsonCalled = true;
    return [[['must not be returned', 'x', null]]];
  };
  await assert.rejects(
    () => translate.translateText('Hello', 'fr', {
      fetchImpl: async () => response,
      endpoint: 'http://mock/translate',
      maxBytes: 64,
    }),
    /too large|could not be read/i,
  );
  assert.equal(jsonCalled, false, 'response.json() must not allocate an unbounded body');
  assert.equal(cancelled, true, 'the oversized response body is cancelled');
});

test('translateTexts fails cleanly when a request fails', async () => {
  const fetchImpl = async () => new Response('{}', { status: 500 });
  await assert.rejects(() => translate.translateTexts(['a', 'b'], 'es', { fetchImpl, endpoint: 'http://mock/t' }), /500/);
});
