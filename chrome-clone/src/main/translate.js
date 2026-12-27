'use strict';

// Page translation helper. Uses the public Google Translate web endpoint
// (translate.googleapis.com) that Chrome's own translate feature talks to,
// without any API key. Tests can point RATTLE_TRANSLATE_ENDPOINT at a local
// mock server.

const LANGUAGES = [
  { code: 'en', name: 'English' },
  { code: 'es', name: 'Spanish' },
  { code: 'fr', name: 'French' },
  { code: 'de', name: 'German' },
  { code: 'it', name: 'Italian' },
  { code: 'pt', name: 'Portuguese' },
  { code: 'ru', name: 'Russian' },
  { code: 'ja', name: 'Japanese' },
  { code: 'ko', name: 'Korean' },
  { code: 'zh-CN', name: 'Chinese (Simplified)' },
  { code: 'ar', name: 'Arabic' },
  { code: 'hi', name: 'Hindi' },
];

const DEFAULT_ENDPOINT = 'https://translate.googleapis.com/translate_a/single';
const { readBoundedResponseBuffer } = require('./image-utils');

const DEFAULT_TRANSLATE_MAX_BYTES = 4 * 1024 * 1024;

function languageName(code) {
  const match = LANGUAGES.find((item) => item.code === String(code || '').toLowerCase()
    || item.code.toLowerCase() === String(code || '').toLowerCase());
  return match ? match.name : String(code || '');
}

function isSupportedLanguage(code) {
  const value = String(code || '');
  return LANGUAGES.some((item) => item.code === value);
}

function buildTranslateUrl(text, target, source = 'auto', endpoint = '') {
  const base = endpoint || process.env.RATTLE_TRANSLATE_ENDPOINT || DEFAULT_ENDPOINT;
  const params = new URLSearchParams({
    client: 'gtx',
    sl: source || 'auto',
    tl: target,
    dt: 't',
    q: String(text == null ? '' : text),
  });
  return base.includes('?') ? `${base}&${params.toString()}` : `${base}?${params.toString()}`;
}

function parseTranslateResponse(raw) {
  let data = raw;
  if (typeof raw === 'string') {
    try { data = JSON.parse(raw); } catch { throw new Error('Translate service returned invalid JSON'); }
  }
  if (!Array.isArray(data) || !Array.isArray(data[0])) {
    throw new Error('Unexpected response from the translate service');
  }
  const parts = [];
  for (const segment of data[0]) {
    if (Array.isArray(segment) && typeof segment[0] === 'string') parts.push(segment[0]);
  }
  return {
    text: parts.join(''),
    detected: typeof data[2] === 'string' ? data[2] : '',
  };
}

async function translateText(text, target, options = {}) {
  const maxBytes = options.maxBytes === undefined ? DEFAULT_TRANSLATE_MAX_BYTES : options.maxBytes;
  const source = String(text == null ? '' : text);
  if (!source.trim()) return { text: source, detected: '' };
  if (!isSupportedLanguage(target)) throw new Error(`Unsupported language: ${target}`);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const endpoint = options.endpoint || '';
  const url = buildTranslateUrl(source, target, options.source || 'auto', endpoint);
  const response = await fetchImpl(url, {
    signal: AbortSignal.timeout(options.timeoutMs || 8000),
    headers: { 'User-Agent': options.userAgent || undefined },
  });
  if (!response.ok) throw new Error(`Translate request failed (${response.status})`);
  const buffer = await readBoundedResponseBuffer(response, maxBytes);
  if (!buffer) throw new Error('Translate response was too large or could not be read.');
  let data;
  try { data = JSON.parse(buffer.toString('utf8')); } catch { throw new Error('Translate service returned invalid JSON'); }
  return parseTranslateResponse(data);
}

async function translateTexts(texts, target, options = {}) {
  const list = Array.isArray(texts) ? texts : [];
  const results = new Array(list.length).fill('');
  const concurrency = Math.max(1, Math.min(8, Number(options.concurrency) || 4));
  let cursor = 0;
  let failed = null;
  async function worker() {
    while (cursor < list.length && !failed) {
      const index = cursor;
      cursor += 1;
      try {
        const result = await translateText(list[index], target, options);
        results[index] = result.text;
        if (typeof options.onProgress === 'function') {
          try { options.onProgress(index + 1, list.length); } catch { /* ignore */ }
        }
      } catch (error) {
        failed = error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, () => worker()));
  if (failed) throw failed;
  return results;
}

module.exports = {
  LANGUAGES,
  DEFAULT_ENDPOINT,
  languageName,
  isSupportedLanguage,
  buildTranslateUrl,
  parseTranslateResponse,
  translateText,
  translateTexts,
};
