'use strict';

/**
 * Omnibox input resolution.
 *
 * This is the JavaScript twin of rattle-core/src/core.rs. Both sides are kept
 * behaviourally identical and share test vectors (test/rattle-parity.test.js).
 */

const INTERNAL_PAGES = new Map([
  ['newtab', 'newtab'],
  ['new-tab-page', 'newtab'],
  ['history', 'history'],
  ['downloads', 'downloads'],
  ['bookmarks', 'bookmarks'],
  ['reading-list', 'reading-list'],
  ['settings', 'settings'],
  ['extensions', 'extensions'],
  ['version', 'version'],
  ['password-manager', 'passwords'],
  ['passwords', 'passwords'],
  ['ai-mode', 'ai-mode'],
  ['safe-browsing', 'safe-browsing'],
  ['task-manager', 'task-manager'],
  ['print', 'print'],
  ['save-page', 'save-page'],
  ['lens', 'lens'],
]);

const INTERNAL_TITLES = {
  newtab: 'New Tab',
  history: 'History',
  downloads: 'Downloads',
  bookmarks: 'Bookmarks',
  'reading-list': 'Reading list',
  settings: 'Settings',
  extensions: 'Extensions',
  version: 'Version',
  'password-manager': 'Password Manager',
  passwords: 'Password Manager',
  'ai-mode': 'AI Mode',
  'safe-browsing': 'Safety warning',
  'task-manager': 'Task Manager',
  print: 'Print',
  'save-page': 'Save page',
  lens: 'Search with Google Lens',
};

const INTERNAL_HOSTS = Object.keys(INTERNAL_TITLES);

function internalSuffix(suffix) {
  if (!suffix) return '/';
  return suffix.startsWith('/') ? suffix : `/${suffix}`;
}

function internalPage(host, suffix = '') {
  const lower = String(host || '').toLowerCase();
  const page = INTERNAL_PAGES.get(lower) || 'unknown';
  const ending = internalSuffix(suffix);
  const target = page === 'unknown'
    ? `rattle://unknown/?host=${encodeURIComponent(host)}`
    : `rattle://${page}${ending}`;
  return {
    kind: 'internal',
    page,
    url: target,
    displayUrl: page === 'unknown' ? `chrome://${host}/` : `chrome://${lower}${ending}`,
    query: '',
  };
}

function searchResult(query) {
  return {
    kind: 'search',
    page: '',
    url: `https://www.google.com/search?q=${encodeURIComponent(query)}`,
    displayUrl: query,
    query,
  };
}

function isIpv4(hostPort) {
  const host = hostPort.replace(/:\d+$/, '');
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

function looksLikeHost(hostPort) {
  // Strip port and optional trailing dot.
  let host = hostPort.replace(/:\d+$/, '').replace(/\.$/, '');
  if (!host || host.length > 253) return false;
  if (host.startsWith('[') && host.endsWith(']')) return true; // IPv6
  if (host.toLowerCase() === 'localhost') return true;
  if (isIpv4(host)) return true;
  const labels = host.split('.');
  if (labels.length < 2) return false;
  if (!labels.every((label) => /^[A-Za-z0-9_-]{1,63}$/.test(label))) return false;
  const tld = labels[labels.length - 1];
  return /^[A-Za-z]{2,63}$/.test(tld) || /^xn--[A-Za-z0-9-]{2,}$/i.test(tld);
}

function resolveInput(rawInput) {
  const input = String(rawInput == null ? '' : rawInput).trim();
  if (!input) {
    return internalPage('newtab');
  }

  // Internal pages: chrome://, rattle://, about:newtab / about:blank.
  let internalMatch = /^(?:chrome|rattle):\/\/([^/?#]+)/i.exec(input);
  if (internalMatch) {
    const host = internalMatch[1].toLowerCase();
    return internalPage(host, input.slice(internalMatch[0].length));
  }
  if (/^about:newtab\/?$/i.test(input) || /^about:blank\/?$/i.test(input)) {
    return internalPage('newtab');
  }

  // Explicit scheme.
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(input);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme === 'http' || scheme === 'https' || scheme === 'file' || scheme === 'view-source') {
      return { kind: 'url', page: '', url: input, displayUrl: input, query: '' };
    }
    return searchResult(input);
  }

  // file: and view-source: without slashes.
  if (/^file:/i.test(input) || /^view-source:/i.test(input)) {
    return { kind: 'url', page: '', url: input, displayUrl: input, query: '' };
  }

  // No whitespace and looks like a host: default scheme.
  if (!/\s/.test(input)) {
    const authority = input.split(/[/?#]/, 1)[0];
    if (!authority.includes('@') && looksLikeHost(authority)) {
      const bareLocal = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(authority);
      const target = `${bareLocal || isIpv4(authority) ? 'http' : 'https'}://${input}`;
      return { kind: 'url', page: '', url: target, displayUrl: input, query: '' };
    }
  }

  return searchResult(input);
}

function toDisplayUrl(url) {
  const value = String(url || '');
  const m = /^rattle:\/\/([^/?#]+)([\s\S]*)$/i.exec(value);
  if (!m) return value;
  const host = m[1].toLowerCase();
  if (host === 'unknown') return 'chrome://unknown/';
  return `chrome://${host}${internalSuffix(m[2])}`;
}

function toTargetUrl(url) {
  const value = String(url || '');
  const m = /^chrome:\/\/([^/?#]+)([\s\S]*)$/i.exec(value);
  if (!m) return value;
  return internalPage(m[1], m[2]).url;
}

function internalTitle(url) {
  const m = /^rattle:\/\/([^/?#]+)/i.exec(String(url || ''));
  if (!m) return '';
  return INTERNAL_TITLES[m[1].toLowerCase()] || 'Untitled';
}

function isInternalUrl(url) {
  return /^rattle:\/\//i.test(String(url || ''));
}

function isWebUrl(url) {
  return /^https?:\/\//i.test(String(url || ''));
}

function normalizeTypedUrl(url) {
  // Used when restoring sessions: only allow safe schemes.
  const value = String(url || '');
  return /^(https?:|file:|rattle:|view-source:)/i.test(value) ? value : 'rattle://newtab/';
}

// Chrome-style omnibox search-engine keywords: `<domain><space>query`
// searches that engine. This is main-process wrapper behaviour (like the
// engine templates), not part of the parity-tested resolver twin.
const SEARCH_ENGINE_KEYWORDS = new Map([
  ['google.com', 'google'],
  ['bing.com', 'bing'],
  ['duckduckgo.com', 'duckduckgo'],
  ['yahoo.com', 'yahoo'],
  ['ecosia.org', 'ecosia'],
  ['brave.com', 'brave'],
  ['youtube.com', 'youtube'],
  ['wikipedia.org', 'wikipedia'],
  ['amazon.com', 'amazon'],
]);

function keywordSearchResult(text, templates) {
  const trimmed = String(text || '').trim();
  const spaceAt = trimmed.indexOf(' ');
  if (spaceAt <= 0) return null;
  const engine = SEARCH_ENGINE_KEYWORDS.get(trimmed.slice(0, spaceAt).toLowerCase());
  if (!engine || !templates || !templates[engine]) return null;
  const query = trimmed.slice(spaceAt + 1).trim();
  if (!query) return null;
  return {
    kind: 'search',
    page: '',
    url: `${templates[engine]}${encodeURIComponent(query)}`,
    displayUrl: query,
    query,
    engine,
  };
}

// Chrome "what you typed" host heuristic: a single token that is exactly
// the first label of a visited host (typing `youtube` after visiting
// youtube.com) navigates to that host instead of searching. `entries` are
// history rows ({ url }); returns the bare-host URL or null.
function exactHistoryHostUrl(text, entries) {
  const token = String(text == null ? '' : text).trim().toLowerCase();
  if (!token || /\s/.test(token) || token.includes('.') || token.includes('/') || token.includes(':')) return null;
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(token)) return null;
  for (const entry of entries || []) {
    let host;
    try { host = new URL(entry && entry.url).hostname.toLowerCase(); } catch { continue; }
    const bare = host.replace(/^www\./, '');
    const labels = bare.split('.');
    if (labels.length >= 2 && labels[0] === token) return `https://${bare}/`;
  }
  return null;
}

// Finance entity trigger: `$AAPL`, `AAPL stock`, `price of AAPL`, or a bare
// ALL-CAPS 1-6 letter token (Chrome shows a quote card for tickers). Returns
// the uppercase ticker or null. Lowercase bare words never trigger, so plain
// searches like `cat` are left alone.
function financeTickerFromQuery(text) {
  const q = String(text == null ? '' : text).trim();
  if (!q || q.length > 40) return null;
  let m = /^\$([A-Za-z]{1,6})$/.exec(q);
  if (m) return m[1].toUpperCase();
  m = /^(?:price|value) of \$?([A-Za-z]{1,6})$/i.exec(q);
  if (m) return m[1].toUpperCase();
  m = /^\$?([A-Za-z]{1,6})\s+(?:stock|shares|share price)$/i.exec(q);
  if (m) return m[1].toUpperCase();
  if (/^[A-Z]{1,6}$/.test(q)) return q;
  return null;
}

// Sports entity trigger: `<league> scores`, `<team> score`, `<team> results`,
// `<team> game today`. Returns { league, team } (either may be null) or null
// when the text is an ordinary search. League aliases map to ESPN slugs.
const SPORTS_LEAGUE_ALIASES = {
  nba: 'nba', nfl: 'nfl', mlb: 'mlb', nhl: 'nhl', wnba: 'wnba',
  'premier league': 'eng.1', epl: 'eng.1', soccer: 'eng.1',
};
function sportsQueryFromText(text) {
  const q = String(text == null ? '' : text).trim().toLowerCase().replace(/\s+/g, ' ');
  if (!q || q.length > 60) return null;
  let m = /^(nba|nfl|mlb|nhl|wnba|premier league|epl|soccer)\s+(scores|score|results|games|schedule)$/.exec(q);
  if (m) return { league: SPORTS_LEAGUE_ALIASES[m[1]], team: null };
  m = /^(.{2,40}?)\s+(score|results|game today|game)$/.exec(q);
  if (m) {
    const team = m[1].trim();
    if (/^(what|when|where|how|the|a|an)$/.test(team.split(' ')[0])) return null;
    if (Object.prototype.hasOwnProperty.call(SPORTS_LEAGUE_ALIASES, team)) return null;
    return { league: null, team };
  }
  return null;
}

// Knowledge-graph entity gate: Chrome shows a Wikipedia-style card when the
// query names a known entity. Candidate queries are short noun phrases —
// question/how-to/generic searches are excluded, and the top Wikipedia
// result title must match the query exactly (or as a title prefix).
const KNOWLEDGE_BLOCKED_FIRST_WORDS = new Set([
  'how', 'what', 'why', 'when', 'where', 'who', 'which', 'best', 'cheap',
  'near', 'weather', 'price', 'buy', 'sell', 'jobs', 'news', 'today',
  'can', 'do', 'does', 'is', 'are',
]);
function knowledgeQueryCandidate(text) {
  const q = String(text == null ? '' : text).trim().toLowerCase().replace(/\s+/g, ' ');
  if (!q || q.length > 60) return false;
  if (q.includes('?')) return false;
  const words = q.split(' ');
  if (words.length > 6) return false;
  if (KNOWLEDGE_BLOCKED_FIRST_WORDS.has(words[0])) return false;
  return true;
}
function knowledgeTitleMatches(query, title) {
  const q = String(query || '').trim().toLowerCase();
  const t = String(title || '').trim().toLowerCase();
  if (!q || !t) return false;
  // Exact title, or the disambiguated form (e.g. query `mercury` matching
  // `Mercury (planet)` only when it is the top result).
  return t === q || t.startsWith(`${q} (`);
}

module.exports = {
  knowledgeQueryCandidate,
  knowledgeTitleMatches,
  sportsQueryFromText,
  financeTickerFromQuery,
  exactHistoryHostUrl,
  INTERNAL_HOSTS,
  INTERNAL_TITLES,
  internalPage,
  internalTitle,
  isInternalUrl,
  isWebUrl,
  keywordSearchResult,
  normalizeTypedUrl,
  resolveInput,
  toDisplayUrl,
  toTargetUrl,
};
