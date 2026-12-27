'use strict';

// "AI Mode" chat backend. This is a bring-your-own-key client for Google Gemini
// (generativelanguage.googleapis.com) or any OpenAI-compatible Chat Completions
// endpoint. No API key is bundled; the key is stored encrypted by main.js.

const GEMINI_DEFAULT_MODEL = 'gemini-2.5-flash';
const OPENAI_DEFAULT_MODEL = 'gpt-4o-mini';
const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';
const OPENAI_ENDPOINT = 'https://api.openai.com/v1/chat/completions';
const { readBoundedResponseBuffer } = require('./image-utils');

const DEFAULT_AI_MAX_BYTES = 4 * 1024 * 1024;

const DEFAULT_CONFIG = {
  provider: 'gemini',
  endpoint: '',
  model: GEMINI_DEFAULT_MODEL,
};

function sanitizeConfig(input) {
  const source = input && typeof input === 'object' ? input : {};
  const provider = source.provider === 'openai' ? 'openai' : 'gemini';
  let endpoint = typeof source.endpoint === 'string' ? source.endpoint.trim() : '';
  if (endpoint) {
    try {
      const parsed = new URL(endpoint);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') endpoint = '';
      else endpoint = endpoint.slice(0, 500);
    } catch {
      endpoint = '';
    }
  }
  let model = typeof source.model === 'string' ? source.model.trim().slice(0, 120) : '';
  if (!model) model = provider === 'openai' ? OPENAI_DEFAULT_MODEL : GEMINI_DEFAULT_MODEL;
  return { provider, endpoint, model };
}

function normalizeMessages(messages) {
  const list = [];
  for (const message of Array.isArray(messages) ? messages.slice(-24) : []) {
    if (!message || typeof message !== 'object') continue;
    const role = message.role === 'assistant' ? 'assistant' : 'user';
    const content = typeof message.content === 'string' ? message.content.trim().slice(0, 12000) : '';
    if (!content) continue;
    list.push({ role, content });
  }
  if (list.length === 0) throw new Error('Enter a message to send.');
  return list;
}

function buildChatRequest(config, messages, apiKey, options = {}) {
  const cfg = sanitizeConfig(config);
  const key = String(apiKey || '').trim();
  if (!key) throw new Error('Add an API key in AI Mode settings first.');
  const list = normalizeMessages(messages);
  const temperature = Number.isFinite(options.temperature) ? options.temperature : 0.7;
  const system = typeof options.system === 'string' && options.system.trim()
    ? options.system.trim()
    : 'You are AI Mode in Rattle Chrome, a helpful, concise assistant. Answer clearly and do not claim to browse the web unless the user supplies the page content.';

  if (cfg.provider === 'openai') {
    const url = cfg.endpoint || OPENAI_ENDPOINT;
    const body = {
      model: cfg.model,
      temperature,
      messages: [{ role: 'system', content: system }, ...list],
    };
    return {
      provider: 'openai',
      url,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body,
    };
  }

  // Gemini generateContent. A custom endpoint, when supplied, replaces the
  // default URL; the key is sent as a header (never in the URL).
  const endpoint = cfg.endpoint
    || `${GEMINI_ENDPOINT}/${encodeURIComponent(cfg.model)}:generateContent`;
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: list.map((message) => ({
      role: message.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: message.content }],
    })),
    generationConfig: { temperature },
  };
  return {
    provider: 'gemini',
    url: endpoint,
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': key,
    },
    body,
  };
}

function parseAiResponse(provider, data) {
  const json = typeof data === 'string' ? JSON.parse(data) : data;
  if (!json || typeof json !== 'object') throw new Error('AI service returned an empty response.');
  if (json.error) {
    const message = json.error.message || (typeof json.error === 'string' ? json.error : 'AI service error');
    throw new Error(message);
  }
  if (provider === 'openai') {
    const choice = Array.isArray(json.choices) ? json.choices[0] : null;
    const content = choice && choice.message ? choice.message.content : '';
    if (typeof content === 'string' && content.trim()) return content.trim();
    throw new Error('AI service returned no answer.');
  }
  const candidate = Array.isArray(json.candidates) ? json.candidates[0] : null;
  const parts = candidate && candidate.content && Array.isArray(candidate.content.parts) ? candidate.content.parts : [];
  const text = parts.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('').trim();
  if (text) return text;
  if (json.promptFeedback && json.promptFeedback.blockReason) {
    throw new Error(`The request was blocked (${json.promptFeedback.blockReason}).`);
  }
  throw new Error('AI service returned no answer.');
}

async function sendChat(config, messages, apiKey, options = {}) {
  const maxBytes = options.maxBytes === undefined ? DEFAULT_AI_MAX_BYTES : options.maxBytes;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const request = buildChatRequest(config, messages, apiKey, options);
  const response = await fetchImpl(request.url, {
    method: 'POST',
    headers: request.headers,
    body: JSON.stringify(request.body),
    signal: AbortSignal.timeout(options.timeoutMs || 60000),
  });
  const buffer = await readBoundedResponseBuffer(response, maxBytes);
  let data = null;
  if (buffer) {
    try { data = JSON.parse(buffer.toString('utf8')); } catch { data = null; }
  }
  if (!response.ok) {
    const detail = data && data.error && (data.error.message || data.error.status);
    throw new Error(detail || `AI request failed (${response.status})`);
  }
  if (!buffer) throw new Error('AI response was too large or could not be read.');
  return parseAiResponse(request.provider, data);
}

module.exports = {
  DEFAULT_CONFIG,
  GEMINI_DEFAULT_MODEL,
  OPENAI_DEFAULT_MODEL,
  sanitizeConfig,
  normalizeMessages,
  buildChatRequest,
  parseAiResponse,
  sendChat,
};
