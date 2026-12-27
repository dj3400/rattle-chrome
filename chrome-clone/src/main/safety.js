'use strict';

// Safe Browsing-style protection without Google's API key:
//  - a local blocklist refreshed from the public OpenPhish feed (URLs only; the
//    browser never sends the URLs you visit to a third party to check them),
//  - download protection for executable file types (quarantined and confirmed
//    in the browser before they appear in the Downloads folder).
// Pure Node module (only node:fs / node:path) so it can be unit tested.

const fs = require('node:fs');
const path = require('node:path');
const { readBoundedResponseBuffer, readFileWithinLimit } = require('./image-utils');

const FEED_URL = 'https://openphish.com/feed.txt';
const FEED_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const MAX_FEED_ENTRIES = 5000;
const MAX_FEED_BYTES = 4 * 1024 * 1024;

const DANGEROUS_EXTENSIONS = new Set([
  'exe', 'msi', 'msp', 'bat', 'cmd', 'com', 'scr', 'pif', 'cpl', 'hta',
  'vbs', 'vbe', 'wsf', 'wsh', 'ps1', 'psm1', 'jar', 'reg', 'lnk', 'dll',
  'iso', 'img', 'vhd', 'vhdx', 'apk', 'appx', 'msix', 'jse', 'mjs',
]);

function isDangerousFilename(filename) {
  const base = path.basename(String(filename || '')).replace(/[.\s]+$/g, '');
  const ext = path.extname(base).replace(/^\./, '').toLowerCase();
  return Boolean(ext) && DANGEROUS_EXTENSIONS.has(ext);
}

function normalizeMatchUrl(input) {
  try {
    const parsed = new URL(String(input || '').trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    const port = parsed.port ? `:${parsed.port}` : '';
    let pathname = parsed.pathname || '/';
    if (!pathname.startsWith('/')) pathname = `/${pathname}`;
    // Treat "/" and "" as the same URL; keep the rest of the path/search exact.
    return `${parsed.protocol}//${host}${port}${pathname}${parsed.search}`;
  } catch {
    return '';
  }
}

function parseThreatFeed(text) {
  const urls = [];
  const seen = new Set();
  for (const line of String(text || '').split(/\r?\n/)) {
    const value = line.trim();
    if (!value || value.startsWith('#')) continue;
    const normalized = normalizeMatchUrl(value);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    urls.push(normalized);
    if (urls.length >= MAX_FEED_ENTRIES) break;
  }
  return urls;
}

function buildThreatIndex(urls) {
  const set = new Set();
  for (const raw of Array.isArray(urls) ? urls : []) {
    const normalized = normalizeMatchUrl(raw);
    if (normalized) set.add(normalized);
  }
  return { urls: set };
}

function classifyUrl(url, index) {
  if (!index || !index.urls || typeof index.urls.has !== 'function') return null;
  const normalized = normalizeMatchUrl(url);
  if (!normalized) return null;
  // Check both the full URL and the same URL without its query string.
  if (index.urls.has(normalized)) return { reason: 'phishing', source: 'feed' };
  const withoutQuery = normalized.split('?')[0];
  if (withoutQuery !== normalized && index.urls.has(withoutQuery)) {
    return { reason: 'phishing', source: 'feed' };
  }
  return null;
}

function emptyThreatList() {
  return { updatedAt: 0, source: '', urls: [], index: buildThreatIndex([]) };
}

function loadThreatList(filePath, maxBytes = MAX_FEED_BYTES) {
  const empty = emptyThreatList();
  try {
    if (!filePath || !fs.existsSync(filePath)) return empty;
    const raw = readFileWithinLimit(filePath, maxBytes);
    if (!raw) return empty;
    const parsed = JSON.parse(raw.toString('utf8'));
    const urls = Array.isArray(parsed.urls)
      ? parsed.urls.map(normalizeMatchUrl).filter(Boolean).slice(0, MAX_FEED_ENTRIES)
      : [];
    return {
      updatedAt: Number(parsed.updatedAt) || 0,
      source: typeof parsed.source === 'string' ? parsed.source : '',
      urls,
      index: buildThreatIndex(urls),
    };
  } catch {
    return empty;
  }
}

function saveThreatList(filePath, { source = 'openphish', urls = [] } = {}) {
  const normalized = [];
  const seen = new Set();
  for (const raw of Array.isArray(urls) ? urls : []) {
    const value = normalizeMatchUrl(raw);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    normalized.push(value);
    if (normalized.length >= MAX_FEED_ENTRIES) break;
  }
  const data = { updatedAt: Date.now(), source, urls: normalized };
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
    fs.renameSync(tmp, filePath);
  } catch { /* cache is best effort */ }
  return {
    updatedAt: data.updatedAt,
    source: data.source,
    urls: normalized,
    index: buildThreatIndex(normalized),
  };
}

function shouldRefresh(meta, now = Date.now(), maxAgeMs = FEED_MAX_AGE_MS) {
  const updatedAt = Number(meta && meta.updatedAt) || 0;
  return !updatedAt || now - updatedAt > maxAgeMs || now < updatedAt - 5 * 60 * 1000;
}

async function fetchThreatFeed(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const url = options.url || FEED_URL;
  const maxBytes = options.maxBytes === undefined ? MAX_FEED_BYTES : options.maxBytes;
  const response = await fetchImpl(url, {
    signal: AbortSignal.timeout(options.timeoutMs || 10000),
    headers: { 'User-Agent': options.userAgent || undefined },
  });
  if (!response.ok) throw new Error(`Safe Browsing feed request failed (${response.status})`);
  const buffer = await readBoundedResponseBuffer(response, maxBytes);
  if (!buffer) throw new Error('Safe Browsing feed was too large or could not be read.');
  return parseThreatFeed(buffer.toString('utf8'));
}

module.exports = {
  FEED_URL,
  FEED_MAX_AGE_MS,
  DANGEROUS_EXTENSIONS,
  isDangerousFilename,
  normalizeMatchUrl,
  parseThreatFeed,
  buildThreatIndex,
  classifyUrl,
  emptyThreatList,
  loadThreatList,
  saveThreatList,
  shouldRefresh,
  fetchThreatFeed,
};
