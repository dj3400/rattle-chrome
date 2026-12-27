'use strict';

const https = require('node:https');

const MAX_SUGGESTION_BODY_BYTES = 64 * 1024;

function parseSuggestionBody(body) {
  try {
    const parsed = JSON.parse(body);
    return Array.isArray(parsed[1])
      ? parsed[1].filter((suggestion) => typeof suggestion === 'string').slice(0, 6)
      : [];
  } catch {
    return [];
  }
}

function googleSuggest(query, options = {}) {
  const client = options.httpsClient || https;
  const url = `https://suggestqueries.google.com/complete/search?client=chrome&hl=en&q=${encodeURIComponent(query)}`;
  return new Promise((resolve) => {
    let settled = false;
    let guard = null;
    let req = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (guard) clearTimeout(guard);
      resolve(value);
    };
    const destroyRequest = () => {
      if (!req) return;
      try { req.destroy(); } catch { /* request may already be closed */ }
    };
    try {
      req = client.get(url, {
        timeout: 1400,
        headers: { 'User-Agent': options.userAgent || 'RattleChrome/1.0' },
      }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (settled) return;
          body += chunk;
          if (Buffer.byteLength(body, 'utf8') > MAX_SUGGESTION_BODY_BYTES) {
            finish([]);
            destroyRequest();
          }
        });
        res.on('end', () => {
          if (!settled) finish(parseSuggestionBody(body));
        });
        // An aborted response can end without either `end` or `error`.
        res.on('aborted', () => finish([]));
        res.on('error', () => finish([]));
      });
      req.on('timeout', () => {
        finish([]);
        destroyRequest();
      });
      req.on('error', () => finish([]));
      if (!settled) {
        // Socket timeouts do not cover DNS resolution or a stalled connect.
        guard = setTimeout(() => {
          finish([]);
          destroyRequest();
        }, 1800);
        if (guard.unref) guard.unref();
      }
    } catch {
      finish([]);
    }
  });
}

module.exports = { googleSuggest, parseSuggestionBody };
