'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  resolveInput,
  toDisplayUrl,
  toTargetUrl,
  internalTitle,
  isInternalUrl,
  isWebUrl,
  keywordSearchResult,
  exactHistoryHostUrl,
  financeTickerFromQuery,
  sportsQueryFromText,
  knowledgeQueryCandidate,
  knowledgeTitleMatches,
  normalizeTypedUrl,
} = require('../src/shared/url');
const { Store } = require('../src/main/store');
const { parseCoreOutput, unescapeCoreField, CORE_INPUT_MAX_LENGTH, isCoreInputCacheable } = require('../src/shared/core-protocol');
const googleAccount = require('../src/main/google-account');
const extensionFiles = require('../src/main/extension-files');
const { evaluateExpression } = require('../src/shared/calculator');
const { rankLocalSuggestions, matchTier } = require('../src/shared/omnibox');
const { registerDefaultProtocols, registerWebFileAssociations, registerWindowsBrowserCapabilities, isWindowsDefaultBrowser, commandTargetsApp, parseRegistryValue, WEB_FILE_EXTENSIONS } = require('../src/main/default-browser');
const { createBoundedPromiseCache } = require('../src/main/bounded-promise-cache');
const { createLruCache } = require('../src/main/lru-cache');
const { calculateTabDropTarget } = require('../src/shared/tab-drop');
const { readBoundedResponseBuffer, readFileWithinLimit, captureImageDataUrl } = require('../src/main/image-utils');
const { saveFileName, saveRenderedPage } = require('../src/main/save-page');

test('tab drop geometry uses actual tab rectangles and clamps pinned regions', () => {
  const geometry = {
    point: { x: 150, y: 20 },
    strip: { left: 0, right: 500, top: 0, bottom: 40 },
    tabs: [
      { id: 'p1', left: 0, right: 48 },
      { id: 't1', left: 50, right: 290 },
      { id: 't2', left: 292, right: 500 },
    ],
  };
  assert.deepEqual(calculateTabDropTarget({ ...geometry, point: { x: 160, y: 20 } }), { index: 1, targetId: 't1', after: false });
  assert.deepEqual(calculateTabDropTarget({ ...geometry, point: { x: 280, y: 20 } }), { index: 2, targetId: 't2', after: false });
  assert.deepEqual(calculateTabDropTarget({ ...geometry, point: { x: 480, y: 20 } }), { index: 3, targetId: 't2', after: true });
  assert.deepEqual(calculateTabDropTarget({ ...geometry, point: { x: 495, y: 20 } }, { minIndex: 1, maxIndex: 2 }), { index: 2, targetId: 't2', after: false });
  assert.deepEqual(calculateTabDropTarget({ ...geometry, point: { x: 10, y: 20 } }, { minIndex: 1, maxIndex: 2 }), { index: 1, targetId: 't1', after: false });
  assert.equal(calculateTabDropTarget({ ...geometry, point: { x: 600, y: 20 } }), null);
  assert.deepEqual(calculateTabDropTarget({ ...geometry, tabs: [], point: { x: 200, y: 20 } }), { index: 0, targetId: null, after: false });
});

test('evaluateExpression powers the omnibox calculator entity', () => {
  assert.equal(evaluateExpression('2+2'), '4');
  assert.equal(evaluateExpression('2*3+4'), '10');
  assert.equal(evaluateExpression('(2+3)*4'), '20');
  assert.equal(evaluateExpression('10/4'), '2.5');
  assert.equal(evaluateExpression('2^10'), '1024');
  assert.equal(evaluateExpression('2^3^2'), '512', 'exponent is right-associative');
  assert.equal(evaluateExpression('sqrt(16)'), '4');
  assert.equal(evaluateExpression('-5+3'), '-2');
  assert.equal(evaluateExpression('3*-2'), '-6');
  assert.equal(evaluateExpression('0.1+0.2'), '0.3', 'float noise trimmed');
  assert.equal(evaluateExpression('2(3+4)'), '14', 'implicit multiplication');
  assert.equal(evaluateExpression('10%3'), '1');
  assert.equal(evaluateExpression('hello'), null);
  assert.equal(evaluateExpression('42'), null, 'bare numbers are not expressions');
  assert.equal(evaluateExpression('1/0'), null);
  assert.equal(evaluateExpression('2+'), null);
  assert.equal(evaluateExpression('sqrt(-1)'), null);
  assert.equal(evaluateExpression('(2+3'), null);
});

test('keywordSearchResult routes <engine-domain> queries to that search engine', () => {
  const templates = {
    google: 'https://www.google.com/search?q=',
    youtube: 'https://www.youtube.com/results?search_query=',
  };
  const yt = keywordSearchResult('youtube.com lofi beats', templates);
  assert.equal(yt.kind, 'search');
  assert.equal(yt.engine, 'youtube');
  assert.equal(yt.url, 'https://www.youtube.com/results?search_query=lofi%20beats');
  assert.equal(keywordSearchResult('google.com', templates), null, 'bare keyword without query is not a search');
  assert.equal(keywordSearchResult('notanengine.com cats', templates), null);
  assert.equal(keywordSearchResult('youtube.com cats', {}), null, 'missing template falls through');
});

test('exactHistoryHostUrl maps a lone token to a visited host (what-you-typed heuristic)', () => {
  const entries = [
    { url: 'https://www.youtube.com/watch?v=abc' },
    { url: 'https://mail.google.com/mail/u/0/' },
    { url: 'https://example.net/path' },
  ];
  assert.equal(exactHistoryHostUrl('youtube', entries), 'https://youtube.com/');
  assert.equal(exactHistoryHostUrl('YouTube', entries), 'https://youtube.com/', 'case-insensitive');
  assert.equal(exactHistoryHostUrl('mail', entries), 'https://mail.google.com/');
  assert.equal(exactHistoryHostUrl('example', entries), 'https://example.net/');
  assert.equal(exactHistoryHostUrl('notvisited', entries), null);
  assert.equal(exactHistoryHostUrl('youtube.com', entries), null, 'dotted input is resolved elsewhere');
  assert.equal(exactHistoryHostUrl('youtube cats', entries), null, 'multi-word input searches');
  assert.equal(exactHistoryHostUrl('youtube', []), null);
  assert.equal(exactHistoryHostUrl('youtube', [{ url: 'not a url' }]), null, 'bad rows are skipped');
});

test('financeTickerFromQuery recognizes finance entity triggers only', () => {
  assert.equal(financeTickerFromQuery('$AAPL'), 'AAPL');
  assert.equal(financeTickerFromQuery('$aapl'), 'AAPL');
  assert.equal(financeTickerFromQuery('AAPL stock'), 'AAPL');
  assert.equal(financeTickerFromQuery('price of MSFT'), 'MSFT');
  assert.equal(financeTickerFromQuery('MSFT'), 'MSFT', 'bare ALL-CAPS ticker');
  assert.equal(financeTickerFromQuery('cat'), null, 'lowercase words never trigger');
  assert.equal(financeTickerFromQuery('cat stock'), 'CAT', 'explicit stock suffix resolves the ticker');
  assert.equal(financeTickerFromQuery('weather dallas'), null);
  assert.equal(financeTickerFromQuery('hello world'), null);
  assert.equal(financeTickerFromQuery('TOOLONGTICKER'), null);
});

test('sportsQueryFromText recognizes sports entity triggers only', () => {
  assert.deepEqual(sportsQueryFromText('nba scores'), { league: 'nba', team: null });
  assert.deepEqual(sportsQueryFromText('Premier League results'), { league: 'eng.1', team: null });
  assert.deepEqual(sportsQueryFromText('lakers score'), { league: null, team: 'lakers' });
  assert.deepEqual(sportsQueryFromText('Cowboys game today'), { league: null, team: 'cowboys' });
  assert.equal(sportsQueryFromText('weather dallas'), null);
  assert.equal(sportsQueryFromText('what is the score'), null);
  assert.equal(sportsQueryFromText('nba'), null, 'bare league name is not a score query');
  assert.equal(sportsQueryFromText('best pizza near me'), null);
});

test('knowledge entity gates: candidate queries and exact-title matching', () => {
  assert.equal(knowledgeQueryCandidate('eiffel tower'), true);
  assert.equal(knowledgeQueryCandidate('Marie Curie'), true);
  assert.equal(knowledgeQueryCandidate('dallas'), true);
  assert.equal(knowledgeQueryCandidate('how to boil eggs'), false);
  assert.equal(knowledgeQueryCandidate('best pizza near me'), false);
  assert.equal(knowledgeQueryCandidate('what is the capital of france'), false);
  assert.equal(knowledgeQueryCandidate('weather dallas'), false);
  assert.equal(knowledgeQueryCandidate('a very long query with far too many words in it yes'), false);
  assert.equal(knowledgeTitleMatches('eiffel tower', 'Eiffel Tower'), true);
  assert.equal(knowledgeTitleMatches('mercury', 'Mercury (planet)'), true);
  assert.equal(knowledgeTitleMatches('dallas', 'Dallas'), true);
  assert.equal(knowledgeTitleMatches('dallas', 'Dallas Cowboys'), false, 'prefix-only titles do not match');
  assert.equal(knowledgeTitleMatches('', 'Eiffel Tower'), false);
});

test('resolveInput sends empty input to the New Tab page', () => {
  const result = resolveInput('   ');
  assert.equal(result.kind, 'internal');
  assert.equal(result.page, 'newtab');
  assert.equal(result.url, 'rattle://newtab/');
  assert.equal(result.displayUrl, 'chrome://newtab/');
});

test('resolveInput maps internal pages and keeps unknown chrome:// hosts explicit', () => {
  assert.equal(resolveInput('chrome://history').url, 'rattle://history/');
  assert.deepEqual(resolveInput('chrome://settings/privacy'), {
    kind: 'internal', page: 'settings', url: 'rattle://settings/privacy', displayUrl: 'chrome://settings/privacy', query: '',
  });
  assert.equal(resolveInput('chrome://settings/#privacy').url, 'rattle://settings/#privacy');
  assert.equal(resolveInput('chrome://downloads?q=1').url, 'rattle://downloads/?q=1');
  assert.equal(resolveInput('rattle://downloads').url, 'rattle://downloads/');
  assert.equal(resolveInput('CHROME://Bookmarks').page, 'bookmarks');
  assert.equal(resolveInput('about:newtab').page, 'newtab');
  assert.equal(resolveInput('about:blank/').page, 'newtab');
  const unknown = resolveInput('chrome://omnibox');
  assert.equal(unknown.page, 'unknown');
  assert.equal(unknown.url, 'rattle://unknown/?host=omnibox');
  assert.equal(unknown.displayUrl, 'chrome://omnibox/');
});

test('resolveInput preserves explicit web, file and view-source URLs', () => {
  assert.deepEqual(resolveInput('https://example.com/a?b=1#c'), {
    kind: 'url', page: '', url: 'https://example.com/a?b=1#c', displayUrl: 'https://example.com/a?b=1#c', query: '',
  });
  assert.equal(resolveInput('http://localhost:3000/x').url, 'http://localhost:3000/x');
  assert.equal(resolveInput('file:///C:/Users/test.html').url, 'file:///C:/Users/test.html');
  assert.equal(resolveInput('view-source:https://example.com').kind, 'url');
  assert.equal(resolveInput('ftp://example.com/file').kind, 'search');
});

test('resolveInput adds a scheme to bare hosts', () => {
  assert.equal(resolveInput('localhost:8080/test').url, 'http://localhost:8080/test');
  assert.equal(resolveInput('localhost:8080/test').displayUrl, 'localhost:8080/test');
  assert.equal(resolveInput('127.0.0.1:5000').url, 'http://127.0.0.1:5000');
  assert.equal(resolveInput('[::1]:8080').url, 'http://[::1]:8080');
  assert.equal(resolveInput('example.com').url, 'https://example.com');
  assert.equal(resolveInput('sub.example.co.uk/path?q=1').url, 'https://sub.example.co.uk/path?q=1');
  assert.equal(resolveInput('example.com:8080').url, 'https://example.com:8080');
});

test('resolveInput searches Google for ordinary text and ambiguous input', () => {
  assert.deepEqual(resolveInput('hello world'), {
    kind: 'search', page: '', url: 'https://www.google.com/search?q=hello%20world', displayUrl: 'hello world', query: 'hello world',
  });
  for (const input of ['user@example.com', '1.5', 'example', 'javascript:alert(1)', 'cute cats', 'ftp://example.com']) {
    assert.equal(resolveInput(input).kind, 'search', input);
  }
  assert.equal(resolveInput('café ☕').url, 'https://www.google.com/search?q=caf%C3%A9%20%E2%98%95');
});

test('display/target URL helpers round-trip internal pages', () => {
  assert.equal(toDisplayUrl('rattle://history/'), 'chrome://history/');
  assert.equal(toDisplayUrl('rattle://settings/privacy?x=1#privacy'), 'chrome://settings/privacy?x=1#privacy');
  assert.equal(toDisplayUrl('https://example.com/'), 'https://example.com/');
  assert.equal(toTargetUrl('chrome://settings/privacy'), 'rattle://settings/privacy');
  assert.equal(toTargetUrl('chrome://settings/#privacy'), 'rattle://settings/#privacy');
  assert.equal(toTargetUrl('chrome://madeup'), 'rattle://unknown/?host=madeup');
  assert.equal(toTargetUrl('chrome://MadeUp'), 'rattle://unknown/?host=MadeUp');
  assert.equal(internalTitle('rattle://downloads/'), 'Downloads');
  assert.equal(internalTitle('https://example.com/'), '');
  assert.equal(isInternalUrl('rattle://newtab/'), true);
  assert.equal(isWebUrl('https://example.com/'), true);
  assert.equal(isWebUrl('file:///C:/x'), false);
  assert.equal(normalizeTypedUrl('javascript:alert(1)'), 'rattle://newtab/');
  assert.equal(normalizeTypedUrl('https://example.com/'), 'https://example.com/');
});

function makeStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-chrome-test-'));
  const file = path.join(dir, 'profile.json');
  return { store: new Store(file), dir, file };
}

test('core helper cache accepts bounded input and skips oversized Windows command lines', () => {
  assert.equal(CORE_INPUT_MAX_LENGTH, 8192);
  assert.equal(isCoreInputCacheable('example.com'), true);
  assert.equal(isCoreInputCacheable('x'.repeat(CORE_INPUT_MAX_LENGTH)), true);
  assert.equal(isCoreInputCacheable('x'.repeat(CORE_INPUT_MAX_LENGTH + 1)), false);
  assert.equal(isCoreInputCacheable(null), false);
  assert.equal(isCoreInputCacheable(42), false);
});

test('core protocol parser keeps trailing empty fields and unescapes TSV values', () => {
  assert.deepEqual(parseCoreOutput('url\t\thttps://example.com/a\texample.com/a\t\n'), {
    kind: 'url', page: '', url: 'https://example.com/a', displayUrl: 'example.com/a', query: '',
  });
  const search = parseCoreOutput('search\t\thttps://www.google.com/search?q=a%5Cb\thello\\world\thello\\world\n');
  assert.equal(search.displayUrl, 'hello\\world');
  assert.equal(search.query, 'hello\\world');
  assert.equal(parseCoreOutput('search\t\thttps://x/\ta\\tb\\nc\\rd\ta\\tb\\nc\\rd').query, 'a\tb\nc\rd');
  assert.equal(parseCoreOutput('too\tfew\tfields'), null);
  assert.equal(parseCoreOutput('too\tmany\tfields\there\tnow\textra'), null);
  assert.equal(parseCoreOutput(''), null);
  assert.equal(unescapeCoreField('a\\\\b\\tc'), 'a\\b\tc');
});

test('store: settings are sanitized and persisted', () => {
  const { store, file, dir } = makeStore();
  try {
    assert.equal(store.settings.theme, 'system');
    assert.equal(store.settings.startup, 'newtab');
    assert.equal(store.settings.restoreTabs, false);
    store.updateSettings({ theme: 'neon', startup: 'bogus', bookmarksBar: false });
    assert.equal(store.settings.theme, 'system');
    assert.equal(store.settings.startup, 'newtab');
    assert.equal(store.settings.bookmarksBar, false);
    store.updateSettings({ theme: 'dark', startup: 'continue' });
    store.saveNow();
    const reloaded = new Store(file);
    assert.equal(reloaded.settings.theme, 'dark');
    assert.equal(reloaded.settings.startup, 'continue');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: legacy Continue startup migrates to New Tab while preserving the previous session', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-chrome-test-'));
  const file = path.join(dir, 'profile.json');
  try {
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      settings: { startup: 'continue', restoreTabs: true },
      session: {
        tabs: [
          { url: 'https://www.netflix.com/browse', title: 'Netflix' },
          { url: 'https://www.youtube.com/watch?v=abc', title: 'YouTube' },
        ],
        activeIndex: 1,
        closed: [],
      },
    }));
    const migrated = new Store(file);
    assert.equal(migrated.settings.startup, 'newtab');
    assert.equal(migrated.settings.restoreTabs, false);
    assert.equal(migrated.data.startupMigrated, true);
    assert.equal(migrated.data.session.tabs.length, 2);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.settings.startup, 'newtab');
    assert.equal(saved.session.tabs[0].url, 'https://www.netflix.com/browse');
    // An explicit Continue choice after the one-time migration is respected.
    migrated.updateSettings({ startup: 'continue', restoreTabs: true });
    migrated.saveNow();
    const explicit = new Store(file);
    assert.equal(explicit.settings.startup, 'continue');
    assert.equal(explicit.settings.restoreTabs, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: oversized history and bookmark queries are not retained in caches', () => {
  const { store, dir } = makeStore();
  try {
    const oversized = 'x'.repeat(10000);
    assert.deepEqual(store.searchHistory(oversized), []);
    assert.deepEqual(store.searchBookmarks(oversized), []);
    assert.equal(store._historyQueryCache.size, 0);
    assert.equal(store._bookmarkQueryCache.size, 0);
    store.searchHistory('ordinary');
    store.searchBookmarks('ordinary');
    assert.equal(store._historyQueryCache.size, 1);
    assert.equal(store._bookmarkQueryCache.size, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: history deduplicates, orders by recency, searches and removes', () => {
  const { store, dir } = makeStore();
  try {
    store.addHistory('https://example.com/a', 'Alpha page');
    store.addHistory('https://example.org/b', 'Beta page');
    store.addHistory('https://example.com/a', 'Alpha page updated');
    store.addHistory('javascript:alert(1)', 'ignored');
    store.addHistory('file:///C:/x', 'ignored');
    assert.equal(store.data.history.length, 2);
    const alpha = store.data.history.find((entry) => entry.url === 'https://example.com/a');
    assert.equal(alpha.visitCount, 2);
    assert.equal(alpha.title, 'Alpha page updated');
    const mostRecent = [...store.data.history].sort((a, b) => b.lastVisitTime - a.lastVisitTime)[0];
    assert.equal(mostRecent.url, 'https://example.com/a');
    assert.equal(store.searchHistory('beta')[0].url, 'https://example.org/b');
    assert.equal(store.searchHistory('alpha page')[0].url, 'https://example.com/a');
    store.updateHistoryTitle('https://example.org/b', 'Beta renamed');
    assert.equal(store.data.history.find((entry) => entry.url === 'https://example.org/b').title, 'Beta renamed');
    assert.equal(store.searchHistory('renamed')[0].url, 'https://example.org/b');
    assert.equal(store.searchHistory('beta page').length, 0, 'cached history search invalidates on title update');
    // Frecency: within the same match tier, a frequently-visited page ranks
    // above a newer single-visit page (Chrome-style omnibox scoring).
    store.addHistory('https://frequent.example.net/wiki', 'Wiki frequent');
    store.addHistory('https://rare.example.net/wiki', 'Wiki rare');
    for (let i = 0; i < 40; i += 1) store.addHistory('https://frequent.example.net/wiki', 'Wiki frequent');
    assert.equal(store.searchHistory('wiki')[0].url, 'https://frequent.example.net/wiki', 'frecency ranks frequent visits first');
    store.removeHistory(store.data.history.filter((e) => e.url.includes('example.net')).map((e) => e.id));
    store.removeHistory([alpha.id]);
    assert.equal(store.data.history.length, 1);
    store.clearHistory();
    assert.equal(store.data.history.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('omnibox local ranking combines history and bookmarks by match and frecency', () => {
  const now = Date.UTC(2026, 0, 15);
  const history = [
    { url: 'https://weak.example.net/', title: 'Weak history', visitCount: 1, lastVisitTime: now - 100000 },
    { url: 'https://strong.example.net/', title: 'Strong history', visitCount: 30, lastVisitTime: now - 100000 },
    { url: 'https://duplicate.example.net/', title: 'Duplicate history', visitCount: 2, lastVisitTime: now - 100000 },
  ];
  const bookmarks = [
    { url: 'https://bookmark.example.net/', title: 'Bookmark match', dateAdded: now - 100000 },
    { url: 'https://duplicate.example.net/', title: 'Duplicate bookmark', dateAdded: now - 100000 },
  ];
  const ranked = rankLocalSuggestions('example', history, bookmarks, 10, now);
  assert.equal(ranked[0].url, 'https://strong.example.net/', 'frequent history wins within a match tier');
  assert(ranked.some((entry) => entry.source === 'bookmark'), 'bookmarks participate in the same ranking');
  assert.equal(ranked.filter((entry) => entry.url === 'https://duplicate.example.net/').length, 1, 'duplicate URL is emitted once');
  assert.equal(matchTier('alpha beta', { url: 'https://example.net/', title: 'Beta alpha' }), 1, 'all-token match is supported');
  assert.equal(matchTier('missing', history[0]), 0, 'non-matches are excluded');
  assert.equal(rankLocalSuggestions('example', history, bookmarks, 1, now).length, 1, 'limit is bounded');
});

test('store: media engagement counts base domains incrementally', () => {
  const { store, dir, file } = makeStore();
  try {
    assert.equal(store.isMediaEngagedBase('example.com'), false);
    store.addHistory('https://www.example.com/one', 'One');
    store.addHistory('https://example.com/two', 'Two');
    store.addHistory('https://www.example.com/one', 'One again');
    assert.equal(store.isMediaEngagedBase('example.com'), false, 'repeat visits do not inflate unique-URL engagement');
    store.addHistory('https://example.com/three', 'Three');
    assert.equal(store.isMediaEngagedBase('example.com'), true);
    const removed = store.data.history.find((entry) => entry.url === 'https://example.com/three');
    store.removeHistory([removed.id]);
    assert.equal(store.isMediaEngagedBase('example.com'), false);
    store.addHistory('https://example.com/three', 'Three again');
    assert.equal(store.isMediaEngagedBase('example.com'), true);
    store.clearHistory();
    assert.equal(store.isMediaEngagedBase('example.com'), false);
    // Reloading rebuilds the same engagement counts from persisted history.
    store.addHistory('https://video.example/a', 'A');
    store.addHistory('https://video.example/b', 'B');
    store.addHistory('https://video.example/c', 'C');
    store.saveNow();
    const reloaded = new Store(file);
    assert.equal(reloaded.isMediaEngagedBase('video.example'), true);
    const removedReloaded = reloaded.data.history.find((entry) => entry.url === 'https://video.example/c');
    reloaded.removeHistory([removedReloaded.id]);
    assert.equal(reloaded.isMediaEngagedBase('video.example'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: bookmarks add, deduplicate, update, search and remove', () => {
  const { store, dir } = makeStore();
  try {
    const first = store.addBookmark({ url: 'https://example.com/a', title: 'Alpha' });
    const again = store.addBookmark({ url: 'https://example.com/a', title: 'Alpha 2' });
    assert.equal(first.id, again.id);
    assert.equal(store.data.bookmarks.length, 1);
    assert.equal(again.title, 'Alpha 2');
    assert.throws(() => store.addBookmark({ url: 'javascript:alert(1)', title: 'bad' }));
    store.addBookmark({ url: 'https://example.org/b', title: 'Beta' });
    assert.equal(store.searchBookmarks('beta').length, 1);
    assert.equal(store.searchBookmarks('alpha')[0].url, 'https://example.com/a');
    store.updateBookmark(first.id, { title: 'Alpha Prime', url: 'https://example.com/prime' });
    assert.equal(store.findBookmark('https://example.com/prime').title, 'Alpha Prime');
    assert.equal(store.searchBookmarks('prime')[0].url, 'https://example.com/prime', 'cached bookmark search invalidates on edit');
    assert.equal(store.searchBookmarks('alpha')[0].url, 'https://example.com/prime');
    assert.throws(() => store.updateBookmark(first.id, { title: 'Should Not Apply', url: 'javascript:alert(1)' }), /Cannot bookmark/);
    assert.equal(store.findBookmark('https://example.com/prime').title, 'Alpha Prime', 'rejected edit leaves title and URL untouched');
    store.removeBookmark(first.id);
    assert.equal(store.findBookmark('https://example.com/prime'), null);
    assert.equal(store.data.bookmarks.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: reading list add, deduplicate, mark read and remove', () => {
  const { store, dir } = makeStore();
  try {
    const first = store.addReadingListItem({ url: 'https://example.com/a', title: 'Alpha' });
    const again = store.addReadingListItem({ url: 'https://example.com/a', title: 'Alpha 2' });
    assert.equal(first.id, again.id);
    assert.equal(store.data.readingList.length, 1);
    assert.equal(again.title, 'Alpha 2');
    assert.throws(() => store.addReadingListItem({ url: 'javascript:alert(1)', title: 'bad' }), /Cannot add/);
    assert.equal(store.updateReadingListItem(first.id, { read: true }).read, true);
    assert.equal(store.updateReadingListItem('missing', { read: true }), null);
    store.removeReadingListItem(first.id);
    assert.equal(store.data.readingList.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('extension files: incremental replace updates, adds, removes and skips unchanged files', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-ext-files-'));
  const src = path.join(root, 'src');
  const dest = path.join(root, 'dest');
  try {
    fs.mkdirSync(path.join(src, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(src, 'manifest.json'), '{"manifest_version":3,"name":"Fixture","version":"1"}');
    fs.writeFileSync(path.join(src, 'keep.js'), 'same');
    fs.writeFileSync(path.join(src, 'change.js'), 'old');
    fs.writeFileSync(path.join(src, 'sub', 'remove.js'), 'gone');
    extensionFiles.replaceDirFromSource(src, dest);
    assert.equal(fs.readFileSync(path.join(dest, 'change.js'), 'utf8'), 'old');
    assert.equal(fs.existsSync(path.join(dest, 'sub', 'remove.js')), true);
    const keepStat = fs.statSync(path.join(dest, 'keep.js'));
    fs.writeFileSync(path.join(src, 'change.js'), 'new');
    fs.rmSync(path.join(src, 'sub', 'remove.js'));
    fs.writeFileSync(path.join(src, 'added.js'), 'added');
    extensionFiles.replaceDirFromSource(src, dest);
    assert.equal(fs.readFileSync(path.join(dest, 'change.js'), 'utf8'), 'new');
    assert.equal(fs.readFileSync(path.join(dest, 'added.js'), 'utf8'), 'added');
    assert.equal(fs.existsSync(path.join(dest, 'sub', 'remove.js')), false);
    assert.equal(fs.statSync(path.join(dest, 'keep.js')).mtimeMs, keepStat.mtimeMs, 'unchanged file is not rewritten');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('extension files: same-size same-mtime content change is still replaced', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-ext-atomic-'));
  const src = path.join(root, 'src');
  const dest = path.join(root, 'dest');
  try {
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'manifest.json'), '{"manifest_version":3,"name":"Fixture","version":"1"}');
    const loader = path.join(src, 'service-worker-loader.js');
    const fixed = new Date('1980-01-01T00:00:00.000Z');
    fs.writeFileSync(loader, "import './assets/sw-old.js';\n");
    fs.utimesSync(loader, fixed, fixed);
    extensionFiles.replaceDirFromSource(src, dest);
    assert.equal(fs.readFileSync(path.join(dest, 'service-worker-loader.js'), 'utf8'), "import './assets/sw-old.js';\n");
    // Simulate a Chrome extension update with the same byte length and the
    // fixed package timestamp, exactly like real Chrome Web Store packages.
    fs.writeFileSync(loader, "import './assets/sw-new.js';\n");
    fs.utimesSync(loader, fixed, fixed);
    extensionFiles.replaceDirFromSource(src, dest);
    assert.equal(fs.readFileSync(path.join(dest, 'service-worker-loader.js'), 'utf8'), "import './assets/sw-new.js';\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('extension files: health check catches a stale service worker loader import', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-ext-health-'));
  const dir = path.join(root, 'ext');
  try {
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
      manifest_version: 3,
      name: 'Fixture',
      version: '1',
      background: { service_worker: 'rattle-sw.js', type: 'module' },
    }));
    fs.writeFileSync(path.join(dir, 'rattle-sw.js'), "import './rattle-sw-shim.js';\nimport './service-worker-loader.js';\n");
    fs.writeFileSync(path.join(dir, 'rattle-sw-shim.js'), '// shim\n');
    fs.writeFileSync(path.join(dir, 'service-worker-loader.js'), "import './assets/service-worker.ts-new.js';\n");
    fs.writeFileSync(path.join(dir, 'assets', 'service-worker.ts-new.js'), '// worker\n');
    assert.equal(extensionFiles.verifyExtensionFiles(dir), true);
    fs.writeFileSync(path.join(dir, 'service-worker-loader.js'), "import './assets/service-worker.ts-old.js';\n");
    assert.equal(extensionFiles.verifyExtensionFiles(dir), false, 'missing imported worker asset is detected');
    assert.equal(extensionFiles.sourceDirStamp(dir).length > 0, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('extension files: health check skips large worker reads', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-ext-large-worker-'));
  const dir = path.join(root, 'ext');
  const worker = path.join(dir, 'worker.js');
  const originalReadFileSync = fs.readFileSync;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
      manifest_version: 3,
      name: 'Large worker fixture',
      version: '1',
      background: { service_worker: 'worker.js' },
    }));
    fs.writeFileSync(worker, Buffer.alloc(256 * 1024 + 1, 120));
    fs.readFileSync = function (file, ...args) {
      if (path.resolve(String(file)) === worker) throw new Error('large worker must not be read');
      return originalReadFileSync.call(this, file, ...args);
    };
    try {
      assert.equal(extensionFiles.verifyExtensionFiles(dir), true);
    } finally {
      fs.readFileSync = originalReadFileSync;
    }
  } finally {
    fs.readFileSync = originalReadFileSync;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('extension worker bridge: storage.session is isolated per extension', async () => {
  const { ExtensionWorkerBridge } = require('../src/main/extension-worker-bridge');
  const bridge = new ExtensionWorkerBridge({ handlers: {} });
  await bridge.handleSessionStorage('ext-a', 'storage.session.set', [{ token: 'alpha', n: 2 }]);
  assert.deepEqual(await bridge.handleSessionStorage('ext-a', 'storage.session.get', [null]), { token: 'alpha', n: 2 });
  assert.deepEqual(await bridge.handleSessionStorage('ext-a', 'storage.session.get', [['token']]), { token: 'alpha' });
  assert.deepEqual(await bridge.handleSessionStorage('ext-b', 'storage.session.get', [null]), {});
  await bridge.handleSessionStorage('ext-a', 'storage.session.remove', [['token']]);
  assert.deepEqual(await bridge.handleSessionStorage('ext-a', 'storage.session.get', [null]), { n: 2 });
  await bridge.handleSessionStorage('ext-a', 'storage.session.clear', []);
  assert.deepEqual(await bridge.handleSessionStorage('ext-a', 'storage.session.get', [null]), {});
  await bridge.handleSessionStorage('ext-a', 'storage.session.set', [{ token: 'again' }]);
  bridge.clearRuntimeState('ext-a');
  assert.deepEqual(await bridge.handleSessionStorage('ext-a', 'storage.session.get', [null]), {});
});

test('extension worker bridge: filtered broadcasts only reach permitted runtimes', () => {
  const { ExtensionWorkerBridge } = require('../src/main/extension-worker-bridge');
  const bridge = new ExtensionWorkerBridge({ handlers: {} });
  const sent = [];
  const makeState = (runtimeId) => ({
    runtimeId,
    worker: { send: (channel, payload) => sent.push({ runtimeId, channel, payload }) },
  });
  bridge.workersByVersion.set(1, makeState('ext-a'));
  bridge.workersByVersion.set(2, makeState('ext-b'));
  bridge.broadcastFiltered('cookies.onChanged', (runtimeId) => runtimeId === 'ext-a', { removed: false });
  assert.equal(sent.length, 1, 'unpermitted runtimes receive no cookie event');
  assert.equal(sent[0].runtimeId, 'ext-a');
  assert.equal(sent[0].channel, 'rattle-ext-event');
  assert.deepEqual(sent[0].payload.args, [{ removed: false }]);
  bridge.broadcastFiltered('downloads.onCreated', (runtimeId) => runtimeId === 'ext-a', { id: 7 });
  assert.equal(sent.length, 2, 'unpermitted runtimes receive no download event');
  assert.equal(sent[1].channel, 'rattle-ext-event');
  assert.deepEqual(sent[1].payload.args, [{ id: 7 }]);
});

test('extension compat: cookies permission is preserved without an unknown native permission', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-cookie-permission-'));
  const dir = path.join(root, 'ext');
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
      manifest_version: 3,
      name: 'Cookie Permission Fixture',
      version: '1.0',
      permissions: ['tabs', 'cookies'],
    }));
    const { prepareExtension, readManifest, readDeclaredPermissions } = require('../src/main/extension-compat');
    assert.equal(prepareExtension(dir), true);
    let manifest = readManifest(dir);
    assert.deepEqual(manifest.permissions, ['tabs']);
    assert(!Object.prototype.hasOwnProperty.call(manifest, '__rattle_permissions'));
    assert.deepEqual(readDeclaredPermissions(dir), ['tabs', 'cookies']);
    assert(fs.readFileSync(path.join(dir, 'rattle-permissions.js'), 'utf8').includes('globalThis.__rattleDeclaredPermissions'));
    assert.equal(prepareExtension(dir), true, 'preparation is idempotent');
    manifest = readManifest(dir);
    assert.deepEqual(manifest.permissions, ['tabs']);
    assert(!Object.prototype.hasOwnProperty.call(manifest, '__rattle_permissions'));
    assert.deepEqual(readDeclaredPermissions(dir), ['tabs', 'cookies']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('extension host permissions match Chrome URL patterns, subdomains, paths, and ports', () => {
  const { hostPermissionMatches, cookieDomainUrl, cookieHasHostPermission } = require('../src/main/extension-compat');
  assert.equal(hostPermissionMatches('<all_urls>', 'https://example.com/path'), true);
  assert.equal(hostPermissionMatches('<all_urls>', 'chrome://settings/'), false);
  assert.equal(hostPermissionMatches('https://*.example.com/*', 'https://example.com/'), true);
  assert.equal(hostPermissionMatches('https://*.example.com/*', 'https://sub.example.com/a?b=1'), true);
  assert.equal(hostPermissionMatches('https://*.example.com/*', 'https://notexample.com/'), false);
  assert.equal(hostPermissionMatches('http://127.0.0.1/*', 'http://127.0.0.1:8080/path'), true);
  assert.equal(hostPermissionMatches('https://example.com/*', 'http://example.com/path'), false);
  assert.equal(hostPermissionMatches('https://example.com/private/*', 'https://example.com/public/'), false);
  assert.equal(hostPermissionMatches('', 'https://example.com/'), false);
  assert.equal(cookieDomainUrl({ domain: '.example.com', secure: true }), 'https://example.com/');
  assert.equal(cookieDomainUrl({ domain: 'example.com', secure: false }), 'http://example.com/');
  assert.equal(cookieHasHostPermission(['https://*.example.com/*'], { domain: '.example.com', secure: true }), true);
  assert.equal(cookieHasHostPermission(['https://*.example.com/*'], { domain: '.example.com', secure: false }), false);
  assert.equal(cookieHasHostPermission(['https://example.com/private/*'], { domain: 'example.com', secure: true }), false);
  assert.equal(cookieHasHostPermission([], { domain: 'example.com', secure: true }), false);
});

test('extension compat: legacy wrappers retain the original worker while adding permission declarations', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-legacy-wrapper-'));
  const dir = path.join(root, 'ext');
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
      manifest_version: 3,
      name: 'Legacy Wrapper Fixture',
      version: '1.0',
      permissions: ['tabs', 'cookies'],
      background: { service_worker: 'rattle-sw.0123456789.js' },
    }));
    fs.writeFileSync(path.join(dir, 'sw.js'), '// original worker\n');
    fs.writeFileSync(path.join(dir, 'rattle-sw.0123456789.js'), "importScripts('./rattle-sw-shim.js');\nimportScripts('./sw.js');\n// old wrapper\n");
    const { prepareExtension, readManifest } = require('../src/main/extension-compat');
    assert.equal(prepareExtension(dir), true);
    const metadata = JSON.parse(fs.readFileSync(path.join(dir, '.rattle-compat.json'), 'utf8'));
    assert.equal(metadata.originalServiceWorker, 'sw.js');
    const manifest = readManifest(dir);
    assert.equal(manifest.background.service_worker, metadata.wrapperPath);
    assert(!Object.prototype.hasOwnProperty.call(manifest, '__rattle_permissions'));
    const wrapper = fs.readFileSync(path.join(dir, manifest.background.service_worker), 'utf8');
    assert(wrapper.indexOf('rattle-permissions.js') < wrapper.indexOf('rattle-sw-shim.js'));
    assert(wrapper.includes("importScripts('./sw.js')"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('extension worker bridge: clearing runtime detaches workers and drops late responses', async () => {
  const { EventEmitter } = require('node:events');
  const { ExtensionWorkerBridge } = require('../src/main/extension-worker-bridge');
  const bridge = new ExtensionWorkerBridge({ handlers: { ping: () => 'pong' } });
  const workers = new Map();
  const makeWorker = (runtimeId) => ({
    scope: `chrome-extension://${runtimeId}/`,
    ipc: new EventEmitter(),
    sent: [],
    send(_channel, payload) { this.sent.push(payload); },
  });
  const workerA = makeWorker('ext-a');
  const workerB = makeWorker('ext-b');
  workers.set(1, workerA);
  workers.set(2, workerB);
  bridge.session = {
    serviceWorkers: {
      getWorkerFromVersionID: (versionId) => workers.get(versionId),
      getAllRunning: () => ({}),
    },
  };
  const stateA = bridge.attachWorker(1);
  const stateB = bridge.attachWorker(2);
  await bridge.handleSessionStorage('ext-a', 'storage.session.set', [{ token: 'old' }]);
  const lateResponse = bridge.handleRequest(stateA, { id: 1, method: 'ping', args: [] });
  bridge.clearRuntimeState('ext-a');
  await lateResponse;
  assert.equal(bridge.workersByVersion.has(1), false);
  assert.equal(bridge.workerByRuntime.has('ext-a'), false);
  assert.equal(bridge.workersByVersion.has(2), true);
  assert.equal(bridge.workerByRuntime.has('ext-b'), true);
  assert.equal(workerA.ipc.listenerCount('rattle-ext-api-request'), 0);
  assert.equal(workerA.sent.length, 0, 'a request already in flight cannot respond after detachment');
  assert.deepEqual(await bridge.handleSessionStorage('ext-a', 'storage.session.get', [null]), {});
  await bridge.handleRequest(stateB, { id: 2, method: 'ping', args: [] });
  assert.equal(workerB.sent.length, 1, 'other extensions remain connected');
  assert.equal(stateB.detached, undefined);
});

test('extension worker bridge: tracks installed sessions weakly and only once', () => {
  const { ExtensionWorkerBridge } = require('../src/main/extension-worker-bridge');
  const bridge = new ExtensionWorkerBridge({ handlers: {} });
  let listeners = 0;
  const session = {
    serviceWorkers: {
      on() { listeners += 1; },
      getAllRunning() { return {}; },
    },
  };
  bridge.install(session);
  bridge.install(session);
  assert.equal(listeners, 2, 'the two service-worker listeners are installed once');
  assert.equal(bridge.installedSessions.has(session), true);
  assert.ok(bridge.installedSessions instanceof WeakSet, 'session tracking does not strongly retain replaced sessions');
});

test('extension worker bridge: rejects Object.prototype method names', async () => {
  const { ExtensionWorkerBridge } = require('../src/main/extension-worker-bridge');
  const responses = [];
  const state = {
    runtimeId: 'ext-a',
    worker: { send: (_channel, payload) => responses.push(payload) },
    ipcListeners: [],
  };
  const bridge = new ExtensionWorkerBridge({ handlers: { ping: () => 'pong' } });
  await bridge.handleRequest(state, { id: 1, method: 'ping', args: [] });
  assert.equal(responses[0].result, 'pong');
  await bridge.handleRequest(state, { id: 2, method: 'toString', args: [] });
  assert.match(responses[1].error, /Unsupported extension API method/);
  await bridge.handleRequest(state, { id: 3, method: 'constructor', args: [] });
  assert.match(responses[2].error, /Unsupported extension API method/);
});

test('dnr: runtime rule fingerprint hashes rule contents, not just lengths', () => {
  const { runtimeRulesFingerprint } = require('../src/main/dnr-engine');
  const make = (urlFilter, requestDomains) => [{
    id: 1,
    priority: 1,
    action: { type: 'block' },
    condition: { urlFilter, requestDomains, resourceTypes: ['script'] },
  }];
  const baseline = runtimeRulesFingerprint('dynamic', make('||ads1.example^', ['site.example']));
  assert.notEqual(
    runtimeRulesFingerprint('dynamic', make('||ads2.example^', ['site.example'])),
    baseline,
    'same-length urlFilter content change must invalidate the snapshot',
  );
  assert.notEqual(
    runtimeRulesFingerprint('dynamic', make('||ads1.example^', ['sitz.example'])),
    baseline,
    'same-length domain content change must invalidate the snapshot',
  );
  assert.notEqual(runtimeRulesFingerprint('session', make('||ads1.example^', ['site.example'])), baseline);
  assert.equal(runtimeRulesFingerprint('dynamic', make('||ads1.example^', ['site.example'])), baseline);
});

test('dnr: request context is reused across header phases for the same request id', () => {
  const { DnrEngine } = require('../src/main/dnr-engine');
  const engine = new DnrEngine({ partition: 'persist:test', preloadPath: '' });
  const details = {
    id: 42,
    url: 'https://Example.com/a.js',
    method: 'GET',
    resourceType: 'script',
    initiatorOrigin: 'https://site.test',
  };
  const first = engine.contextForRequest(details);
  const second = engine.contextForRequest({ ...details, method: 'GET' });
  assert.equal(first, second, 'same request id + URL reuses the parsed context');
  assert.equal(first.host, 'example.com');
  const changed = engine.contextForRequest({ ...details, url: 'https://other.example/b.js' });
  assert.notEqual(first, changed, 'a changed URL never reuses a stale context');
  assert.equal(changed.host, 'other.example');
  const a = engine.contextForRequest({ url: details.url, resourceType: 'script' });
  const b = engine.contextForRequest({ url: details.url, resourceType: 'script' });
  assert.notEqual(a, b, 'requests without an id are not cached');
});

test('dnr: worker wait timeout removes empty waiter state', async () => {
  const { DnrEngine } = require('../src/main/dnr-engine');
  const engine = new DnrEngine({ partition: 'persist:test', preloadPath: '' });
  const result = await engine.waitForWorker({ runtimeId: 'ext-timeout' }, 5);
  assert.equal(result, null);
  assert.equal(engine.workerWaiters.size, 0);
});

test('dnr: stale refreshes cannot resume after extension replacement', async () => {
  const { DnrEngine } = require('../src/main/dnr-engine');
  const engine = new DnrEngine({ partition: 'persist:test', preloadPath: '' });
  const oldExtension = {
    runtimeId: 'ext-replaced',
    manifest: { background: { service_worker: 'worker.js' } },
    loadedAt: Date.now(),
    workerBroken: false,
    enabledRulesetIds: new Set(),
    manifestRuleResources: new Map(),
    staticRuleSets: new Map(),
  };
  engine.extensions.set(oldExtension.runtimeId, oldExtension);
  let releaseWorker;
  const workerReady = new Promise((resolve) => { releaseWorker = resolve; });
  engine.waitForWorker = () => workerReady;
  const oldRefresh = engine.refreshExtension(oldExtension);
  assert.equal(oldExtension.refreshRunning, true, 'the in-flight refresh starts before replacement');
  const newExtension = { runtimeId: oldExtension.runtimeId };
  engine.extensions.set(oldExtension.runtimeId, newExtension);
  let staleBridgeQueries = 0;
  engine.queryExtensionState = async () => { staleBridgeQueries += 1; return null; };
  releaseWorker(null);
  assert.equal(await oldRefresh, undefined);
  assert.equal(staleBridgeQueries, 0, 'a stale worker result cannot open or query the fallback bridge');
  assert.equal(oldExtension.refreshRunning, false, 'the stale refresh settles without rescheduling');
  assert.equal(newExtension.refreshRunning, undefined, 'the replacement is not mutated by the stale refresh');
  assert.equal(await engine.queryWorkerState(oldExtension), null, 'a stale query cannot inspect the replacement worker');
  engine.scheduleRefresh(oldExtension, 0);
  assert.equal(oldExtension.refreshTimer, undefined, 'stale instances cannot schedule new refresh timers');
});

test('dnr: stale static compilation cannot rebuild a replaced extension', async () => {
  const { DnrEngine } = require('../src/main/dnr-engine');
  const engine = new DnrEngine({ partition: 'persist:test', preloadPath: '' });
  const oldExtension = {
    runtimeId: 'ext-static-replaced',
    enabledRulesetIds: new Set(['rules']),
    disabledRulesetIds: new Map(),
    manifestRuleResources: new Map([['rules', { id: 'rules', path: 'rules.json' }]]),
    staticRuleSets: new Map(),
  };
  engine.extensions.set(oldExtension.runtimeId, oldExtension);
  engine.staticFingerprint = () => 'fingerprint';
  let releaseCompile;
  const compiling = new Promise((resolve) => { releaseCompile = resolve; });
  engine.compileStaticRuleset = () => compiling;
  let rebuilds = 0;
  engine.rebuildActive = () => { rebuilds += 1; };
  const syncing = engine.syncStaticRuleSets(oldExtension);
  const replacement = { runtimeId: oldExtension.runtimeId };
  engine.extensions.set(oldExtension.runtimeId, replacement);
  releaseCompile({ id: 1 });
  await syncing;
  assert.equal(oldExtension.staticRuleSets.size, 0, 'a removed extension does not retain late compiled rules');
  assert.equal(rebuilds, 0, 'a stale compilation cannot rebuild the active ruleset set');
  assert.equal(engine.extensions.get(oldExtension.runtimeId), replacement);
});

test('dnr: old worker events cannot refresh a replacement extension', () => {
  const { EventEmitter } = require('node:events');
  const { DnrEngine } = require('../src/main/dnr-engine');
  const engine = new DnrEngine({ partition: 'persist:test', preloadPath: '' });
  const oldExtension = { runtimeId: 'ext-worker-replaced', workerState: null };
  engine.extensions.set(oldExtension.runtimeId, oldExtension);
  const worker = {
    scope: `chrome-extension://${oldExtension.runtimeId}/`,
    ipc: new EventEmitter(),
  };
  engine.session = { serviceWorkers: { getWorkerFromVersionID: () => worker } };
  let scheduled = 0;
  engine.scheduleRefresh = () => { scheduled += 1; };
  engine.attachWorker(7);
  const replacement = { runtimeId: oldExtension.runtimeId, workerState: null };
  engine.extensions.set(oldExtension.runtimeId, replacement);
  scheduled = 0;
  worker.ipc.emit('rattle-dnr-registered');
  worker.ipc.emit('rattle-dnr-changed', {}, 'other', null);
  assert.equal(scheduled, 0, 'queued events from the old worker are ignored after replacement');
});

test('extension compat: webNavigation URL filters are honored', () => {
  const vm = require('node:vm');
  const { SHIM_FILES } = require('../src/main/extension-compat');
  const event = () => ({ addListener() {}, removeListener() {}, hasListener() { return false; } });
  const context = {
    chrome: {
      runtime: {
        id: 'testext',
        onMessage: event(),
        onConnect: event(),
        onInstalled: event(),
        onStartup: event(),
        getManifest() { return { manifest_version: 3 }; },
        getURL(value) { return `chrome-extension://testext/${value}`; },
        sendMessage() { return Promise.resolve(); },
      },
      storage: { local: { get() {}, set() {} }, session: { get() {}, set() {} } },
      tabs: {}, windows: {}, downloads: {}, action: {},
      i18n: { getMessage() { return ''; } },
    },
    console, setTimeout, clearTimeout, setInterval, clearInterval, Promise, URL, URLSearchParams, TextEncoder, TextDecoder,
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(SHIM_FILES['rattle-sw-shim.js'], context, { filename: 'rattle-sw-shim.js' });
  const seen = [];
  const allSeen = [];
  context.chrome.webNavigation.onCommitted.addListener((details) => seen.push(details.url), {
    url: [{ hostContains: 'example.com' }],
  });
  context.chrome.webNavigation.onCommitted.addListener((details) => allSeen.push(details.url));
  context.chrome.webNavigation.onCommitted._emit({ url: 'https://example.com/allowed' });
  context.chrome.webNavigation.onCommitted._emit({ url: 'https://other.test/blocked' });
  assert.deepEqual(seen, ['https://example.com/allowed']);
  assert.deepEqual(allSeen, ['https://example.com/allowed', 'https://other.test/blocked']);
});

test('extension compat: restored workers do not synthesize onInstalled', async () => {
  const vm = require('node:vm');
  const { SHIM_FILES } = require('../src/main/extension-compat');
  const run = async (restored) => {
    const event = () => ({ addListener() {}, removeListener() {}, hasListener() { return false; } });
    const storage = { gets: 0, sets: 0 };
    const context = {
      chrome: {
        runtime: {
          id: 'testext',
          onMessage: event(),
          onConnect: event(),
          onInstalled: event(),
          onStartup: event(),
          getManifest() { return { manifest_version: 3 }; },
          getURL(value) { return `chrome-extension://testext/${value}`; },
          sendMessage() { return Promise.resolve(); },
        },
        storage: { local: {
          get(_keys, callback) { storage.gets += 1; if (callback) callback({}); },
          set() { storage.sets += 1; },
        }, session: { get() {}, set() {} } },
        tabs: {}, windows: {}, downloads: {}, action: {},
        i18n: { getMessage() { return ''; } },
      },
      __rattleExtBridge: {
        invoke(method) { return Promise.resolve(method === 'runtime.isRestored' ? restored : undefined); },
      },
      console, setTimeout, clearTimeout, setInterval, clearInterval, Promise, URL, URLSearchParams, TextEncoder, TextDecoder,
    };
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(SHIM_FILES['rattle-sw-shim.js'], context, { filename: 'rattle-sw-shim.js' });
    let installed = 0;
    context.chrome.runtime.onInstalled.addListener(() => { installed += 1; });
    await new Promise((resolve) => setTimeout(resolve, 250));
    return { installed, ...storage };
  };
  const restored = await run(true);
  assert.equal(restored.installed, 0);
  assert.equal(restored.gets, 0);
  const fresh = await run(false);
  assert.equal(fresh.installed, 1);
  assert.equal(fresh.gets, 1);
  assert.equal(fresh.sets, 1);
});

test('webNavigation URL filters implement Chrome component and network matching', () => {
  const { webNavigationEventFilterMatches: matches } = require('../src/main/web-navigation-filter');
  const match = (url, ...filters) => matches({ url: filters }, { url });
  const navigationUrl = 'https://www.example.com/webhp?sourceid=chrome-instant&ie=UTF-8&ion=1#fragment';

  assert.equal(match(navigationUrl, { hostEquals: 'www.example.com' }), true);
  assert.equal(match(navigationUrl, { hostEquals: 'example.com' }), false);
  assert.equal(match(navigationUrl, { hostPrefix: 'www' }), true);
  assert.equal(match(navigationUrl, { hostPrefix: 'example.com' }), false);
  assert.equal(match(navigationUrl, { hostSuffix: '.example.com' }), true);
  assert.equal(match(navigationUrl, { hostContains: '.example.' }), true);
  assert.equal(match(navigationUrl, { hostContains: 'com.' }), false);
  assert.equal(match(navigationUrl, { pathEquals: '/webhp' }), true);
  assert.equal(match(navigationUrl, { pathEquals: 'webhp' }), false);
  assert.equal(match(navigationUrl, { pathPrefix: '/web' }), true);
  assert.equal(match(navigationUrl, { pathSuffix: 'webhp' }), true);
  assert.equal(match(navigationUrl, { queryEquals: 'sourceid=chrome-instant&ie=UTF-8&ion=1' }), true);
  assert.equal(match(navigationUrl, { queryEquals: '?sourceid=chrome-instant&ie=UTF-8&ion=1' }), true);
  assert.equal(match(navigationUrl, { queryEquals: 'ie=UTF-8' }), true);
  assert.equal(match(navigationUrl, { queryPrefix: 'ie' }), true);
  assert.equal(match(navigationUrl, { queryPrefix: 'UTF' }), false);
  assert.equal(match(navigationUrl, { querySuffix: 'ion=1' }), true);
  assert.equal(match(navigationUrl, { queryContains: 'ie=UTF' }), true);

  assert.equal(match(navigationUrl, { hostSuffix: 'example.com', pathPrefix: '/web' }), true);
  assert.equal(match(navigationUrl, { hostSuffix: 'example.com', pathPrefix: '/other' }), false);
  assert.equal(matches({ url: [{ hostSuffix: 'other.test' }, { hostSuffix: 'example.com' }] }, { url: navigationUrl }), true);
  assert.equal(matches({ url: [{ hostSuffix: 'other.test' }] }, { url: navigationUrl }), false);

  const normalizedUrl = 'https://user:pass@example.com:443/path?x=1#fragment';
  assert.equal(match(normalizedUrl, { urlEquals: 'https://example.com/path?x=1' }), true);
  assert.equal(match(normalizedUrl, { urlEquals: 'https://example.com/path?x=1#fragment' }), false);
  assert.equal(match(normalizedUrl, { urlContains: ':443' }), false);
  assert.equal(match('https://example.com:8443/path', { urlContains: ':8443' }), true);
  assert.equal(match(normalizedUrl, { urlMatches: 'x=1$' }), true);
  assert.equal(match('https://example.com/path', { urlMatches: '\\Ahttps://example\\.com/' }), true);
  assert.equal(match('https://example.com/path', { urlMatches: '/path\\z' }), true);
  assert.equal(match('https://example.com/', { urlMatches: '(?i)^HTTPS://EXAMPLE\\.COM/' }), true);
  assert.equal(match('https://example.com/', { urlMatches: '\\Qhttps://example.com/\\E' }), true);
  assert.equal(match('https://example.com/', { urlMatches: '^(?=https)' }), false);
  assert.equal(match(normalizedUrl, { originAndPathMatches: '^https://example\\.com/path$' }), true);
  assert.equal(match(normalizedUrl, { originAndPathMatches: 'x=1' }), false);

  assert.equal(match('https://example.com/', { schemes: ['https'] }), true);
  assert.equal(match('https://example.com/', { schemes: ['http'] }), false);
  assert.equal(match('https://example.com/', { ports: [443] }), true);
  assert.equal(match('https://example.com/', { ports: [[400, 500]] }), true);
  assert.equal(match('https://example.com/', { ports: [80] }), false);
  assert.equal(match('https://example.com:8443/', { ports: [[8000, 9000]] }), true);
  assert.equal(match('foo://example.com/', { ports: [-1] }), true);
  assert.equal(match('foo://example.com/', { ports: [80] }), false);

  assert.equal(match('http://192.168.1.42/', { cidrBlocks: ['192.168.1.0/24'] }), true);
  assert.equal(match('http://192.168.1.42/', { cidrBlocks: ['192.168.2.0/24'] }), false);
  assert.equal(match('http://[2001:db8::1]/', { cidrBlocks: ['2001:db8::/32'] }), true);
  assert.equal(match('http://[2001:db8::1]/', { cidrBlocks: ['2001:db9::/32'] }), false);
  assert.equal(match('http://[::ffff:192.0.2.1]/', { cidrBlocks: ['::ffff:192.0.2.0/120'] }), true);
  assert.equal(match('https://example.com/', { cidrBlocks: ['0.0.0.0/0'] }), false);
  assert.equal(match('https://example.com/', { urlMatches: '[' }), false);
  assert.equal(matches({}, { url: 'https://example.com/' }), true);
  assert.equal(matches({ url: 'not-an-array' }, { url: 'https://example.com/' }), false);
  assert.equal(matches({ url: [{ hostEquals: 'example.com' }] }, { url: 'not a url' }), false);
});

test('extension compat: webNavigation frame queries track relayed frames', async () => {
  const vm = require('node:vm');
  const { SHIM_FILES } = require('../src/main/extension-compat');
  const event = () => ({ addListener() {}, removeListener() {}, hasListener() { return false; } });
  const context = {
    chrome: {
      runtime: {
        id: 'testext',
        onMessage: event(),
        onConnect: event(),
        onInstalled: event(),
        onStartup: event(),
        getManifest() { return { manifest_version: 3 }; },
        getURL(value) { return `chrome-extension://testext/${value}`; },
        sendMessage() { return Promise.resolve(); },
      },
      storage: { local: { get() {}, set() {} }, session: { get() {}, set() {} } },
      tabs: {}, windows: {}, downloads: {}, action: {},
      i18n: { getMessage() { return ''; } },
    },
    console, setTimeout, clearTimeout, setInterval, clearInterval, Promise, URL, URLSearchParams, TextEncoder, TextDecoder,
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(SHIM_FILES['rattle-sw-shim.js'], context, { filename: 'rattle-sw-shim.js' });
  const top = { tabId: 7, frameId: 0, parentFrameId: -1, url: 'https://example.com/', documentId: 'doc-top' };
  const subframe = { tabId: 7, frameId: 2, parentFrameId: 0, url: 'https://example.com/frame', documentId: 'doc-sub' };
  context.chrome.webNavigation.onCommitted._emit(top);
  context.chrome.webNavigation.onCommitted._emit(subframe);
  const frame = await context.chrome.webNavigation.getFrame({ tabId: 7, frameId: 2 });
  const allFrames = await context.chrome.webNavigation.getAllFrames({ tabId: 7 });
  assert.equal(frame && frame.url, subframe.url);
  assert.equal(allFrames.length, 2);
  assert.equal((await context.chrome.webNavigation.getAllFrames({})).length, 0);
  const replacement = { ...top, url: 'https://example.com/replacement', documentId: 'doc-replacement' };
  context.chrome.webNavigation.onCommitted._emit(replacement);
  const replacementFrames = await context.chrome.webNavigation.getAllFrames({ tabId: 7 });
  assert.equal(replacementFrames.length, 1);
  assert.equal(replacementFrames[0].url, replacement.url);
  assert.equal(await context.chrome.webNavigation.getFrame({ tabId: 7, frameId: 99 }), null);
  const callbackFrame = await new Promise((resolve) => {
    const result = context.chrome.webNavigation.getFrame({ tabId: 7 }, resolve);
    assert.equal(result, undefined);
  });
  assert.equal(callbackFrame.url, replacement.url);
  assert.equal((await context.chrome.webNavigation.getFrame({ documentId: 'doc-replacement' })).url, replacement.url);
  context.chrome.webNavigation.onErrorOccurred._emit({ ...replacement, url: 'https://example.com/error' });
  assert.equal((await context.chrome.webNavigation.getFrame({ tabId: 7, frameId: 0 })).errorOccurred, true);
  context.chrome.webNavigation.onCommitted._emit(replacement);
  assert.equal((await context.chrome.webNavigation.getFrame({ tabId: 7, frameId: 0 })).errorOccurred, false);
});

test('extension compat: periodic alarms fire repeatedly', async () => {
  const vm = require('node:vm');
  const { SHIM_FILES } = require('../src/main/extension-compat');
  const event = () => ({ addListener() {}, removeListener() {}, hasListener() { return false; } });
  const context = {
    chrome: {
      runtime: {
        id: 'testext',
        onMessage: event(),
        onConnect: event(),
        onInstalled: event(),
        onStartup: event(),
        getManifest() { return { manifest_version: 3 }; },
        getURL(value) { return `chrome-extension://testext/${value}`; },
        sendMessage() { return Promise.resolve(); },
      },
      storage: { local: { get() {}, set() {} }, session: { get() {}, set() {} } },
      tabs: {}, windows: {}, downloads: {}, action: {},
      i18n: { getMessage() { return ''; } },
    },
    console, setTimeout, clearTimeout, setInterval, clearInterval, Promise, URL, URLSearchParams, TextEncoder, TextDecoder,
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(SHIM_FILES['rattle-sw-shim.js'], context, { filename: 'rattle-sw-shim.js' });
  let hits = 0;
  context.chrome.alarms.onAlarm.addListener((alarm) => {
    hits += 1;
    if (hits >= 3) context.chrome.alarms.clear(alarm.name);
  });
  context.chrome.alarms.create('periodic-test', { delayInMinutes: 0.0001, periodInMinutes: 0.0001 });
  await new Promise((resolve) => setTimeout(resolve, 90));
  context.chrome.alarms.clear('periodic-test');
  assert.ok(hits >= 2, `expected the periodic alarm to fire at least twice, got ${hits}`);
});

test('google suggestions handle valid, aborted and oversized responses', async () => {
  const { EventEmitter } = require('node:events');
  const { googleSuggest, parseSuggestionBody } = require('../src/main/google-suggest');
  assert.deepEqual(parseSuggestionBody(JSON.stringify(['query', ['one', 4, 'two']])), ['one', 'two']);
  assert.deepEqual(parseSuggestionBody('{'), []);
  const makeFixture = () => {
    const request = new EventEmitter();
    request.destroy = () => { request.destroyed = true; };
    const response = new EventEmitter();
    response.setEncoding = () => {};
    const client = {
      get: (_url, _options, callback) => {
        queueMicrotask(() => callback(response));
        return request;
      },
    };
    return { request, response, client };
  };
  const responseReady = () => new Promise((resolve) => setImmediate(resolve));
  const settle = (promise) => Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 300)),
  ]);

  const valid = makeFixture();
  const validPending = googleSuggest('query', { httpsClient: valid.client });
  await responseReady();
  valid.response.emit('data', JSON.stringify(['query', ['one', 'two']]));
  valid.response.emit('end');
  assert.deepEqual(await settle(validPending), ['one', 'two']);

  const aborted = makeFixture();
  const abortedPending = googleSuggest('query', { httpsClient: aborted.client });
  await responseReady();
  aborted.response.emit('aborted');
  assert.deepEqual(await settle(abortedPending), [], 'an aborted response must not leave the IPC request pending');

  const oversized = makeFixture();
  const oversizedPending = googleSuggest('query', { httpsClient: oversized.client });
  await responseReady();
  oversized.response.emit('data', 'x'.repeat(64 * 1024 + 1));
  assert.deepEqual(await settle(oversizedPending), []);
  assert.equal(oversized.request.destroyed, true);
});

test('store: favicon updates no longer invalidate bookmark collections', () => {
  const { store, dir } = makeStore();
  try {
    const beforeCollections = store.collectionsVersion;
    assert.equal(store.setFavicon('example.com', 'data:image/png;base64,iVBORw0KGgo='), true);
    assert.equal(store.faviconsVersion, 1);
    assert.equal(store.collectionsVersion, beforeCollections);
    assert.equal(store.setFavicon('example.com', 'data:image/png;base64,iVBORw0KGgo='), false);
    assert.equal(store.faviconsVersion, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('save page: creates safe HTML filenames and saves rendered DOM', async () => {
  assert.equal(saveFileName('A/B', 'https://example.com/'), 'A_B.html');
  assert.equal(saveFileName('CON', 'https://example.com/'), 'page.html');
  assert.equal(saveFileName('', 'https://example.com/'), 'page.html');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-save-page-'));
  try {
    const destination = path.join(dir, 'saved.html');
    const html = '<!DOCTYPE html>\\n<html><head><title>Rendered</title></head><body><p>current DOM</p></body></html>';
    let script = '';
    const webContents = {
      async executeJavaScript(source) { script = source; return html; },
    };
    let dialogCalls = 0;
    const result = await saveRenderedPage(webContents, {
      window: {},
      defaultPath: path.join(dir, 'Rendered.html'),
      dialog: {
        async showSaveDialog(_window, options) {
          dialogCalls += 1;
          assert.equal(options.title, 'Save page as');
          assert.deepEqual(options.filters, [{ name: 'HTML', extensions: ['html', 'htm'] }]);
          return { canceled: false, filePath: destination };
        },
      },
    });
    assert.equal(dialogCalls, 1);
    assert.equal(result.saved, true);
    assert.equal(result.bytes, Buffer.byteLength(html));
    assert.equal(fs.readFileSync(destination, 'utf8'), html);
    assert(script.includes('document.documentElement.outerHTML'), 'the current DOM is serialized');

    const cancelled = await saveRenderedPage(webContents, {
      window: {},
      dialog: { async showSaveDialog() { return { canceled: true }; } },
    });
    assert.deepEqual(cancelled, { saved: false, canceled: true });

    const automated = path.join(dir, 'automated.html');
    await saveRenderedPage(webContents, {
      filePath: automated,
      dialog: { async showSaveDialog() { throw new Error('dialog must not open'); } },
    });
    assert.equal(fs.readFileSync(automated, 'utf8'), html, 'automation path bypasses only the dialog');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: downloads track progress, clear keeps active items', () => {
  const { store, dir } = makeStore();
  try {
    const done = store.addDownload({ filename: 'a.txt', url: 'https://example.com/a.txt', path: 'C:/tmp/a.txt', totalBytes: 100 });
    const active = store.addDownload({ filename: 'b.bin', url: 'https://example.com/b.bin', path: 'C:/tmp/b.bin', totalBytes: 500 });
    store.updateDownload(done.id, { state: 'completed', receivedBytes: 100, endTime: Date.now() });
    store.updateDownload(active.id, { receivedBytes: 50 });
    assert.equal(store.data.downloads.length, 2);
    assert.equal(store.data.downloads.find((item) => item.id === active.id).state, 'progressing');
    store.clearDownloads();
    assert.deepEqual(store.data.downloads.map((item) => item.id), [active.id]);
    store.removeDownload(active.id);
    assert.equal(store.data.downloads.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: download metadata survives persistence', () => {
  const { store, dir, file } = makeStore();
  try {
    const record = store.addDownload({
      filename: 'meta.txt',
      url: 'https://example.com/start',
      finalUrl: 'https://example.com/final',
      mime: 'text/plain',
      canResume: true,
      byExtensionId: 'extension-id',
      byExtensionName: 'Extension name',
      dangerAccepted: true,
    });
    assert.equal(record.canResume, true);
    store.updateDownload(record.id, { canResume: false });
    store.saveNow();
    const reloaded = new Store(file);
    const saved = reloaded.data.downloads.find((item) => item.id === record.id);
    assert.equal(saved.finalUrl, 'https://example.com/final');
    assert.equal(saved.mime, 'text/plain');
    assert.equal(saved.canResume, false);
    assert.equal(saved.byExtensionId, 'extension-id');
    assert.equal(saved.byExtensionName, 'Extension name');
    assert.equal(saved.dangerAccepted, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: downloads left in progress from a previous run load as interrupted', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-chrome-test-'));
  try {
    const file = path.join(dir, 'profile.json');
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      settings: {},
      downloads: [
        { id: 'd1', filename: 'partial.bin', url: 'https://example.com/partial.bin', path: 'C:/tmp/partial.bin', state: 'progressing', totalBytes: 1000, receivedBytes: 400, startTime: Date.now() - 1000, endTime: 0, paused: true },
        { id: 'd2', filename: 'done.txt', url: 'https://example.com/done.txt', path: 'C:/tmp/done.txt', state: 'completed', totalBytes: 10, receivedBytes: 10, startTime: Date.now() - 5000, endTime: Date.now() - 4000, paused: false },
      ],
    }), 'utf8');
    const store = new Store(file);
    const partial = store.data.downloads.find((item) => item.id === 'd1');
    assert.equal(partial.state, 'interrupted');
    assert.equal(partial.paused, false);
    assert.ok(partial.endTime > 0);
    assert.equal(store.data.downloads.find((item) => item.id === 'd2').state, 'completed');
    store.clearDownloads();
    assert.deepEqual(store.data.downloads, [], 'interrupted and finished downloads are cleared; none stay stuck as active');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: shortcuts and session persistence', () => {
  const { store, file, dir } = makeStore();
  try {
    const shortcut = store.addShortcut({ title: 'Wikipedia', url: 'https://wikipedia.org' });
    assert.equal(shortcut.title, 'Wikipedia');
    store.addShortcut({ title: 'Example', url: 'https://example.com' });
    store.addShortcut({ title: 'Wikipedia again', url: 'https://wikipedia.org' });
    assert.equal(store.data.shortcuts.filter((item) => item.url === 'https://wikipedia.org').length, 1);
    store.removeShortcut('https://example.com');
    assert.equal(store.data.shortcuts.some((item) => item.url === 'https://example.com'), false);

    store.saveSession({
      tabs: [
        { url: 'https://example.com/a', title: 'A', pinned: true, history: { entries: [{ url: 'https://example.com/', title: 'Home' }, { url: 'https://example.com/a', title: 'A' }], index: 1 } },
        { url: 'javascript:alert(1)', title: 'bad' },
        { url: 'rattle://history/', title: 'History', history: { entries: [{ url: 'https://x.example/' }], index: 9 } },
        { url: 'rattle://unknown/?host=x', title: 'Unknown' },
      ],
      activeIndex: 2,
      closed: [{ url: 'https://example.org/', title: 'Closed' }],
    });
    store.saveNow();
    const reloaded = new Store(file);
    assert.deepEqual(reloaded.data.session.tabs.map((tab) => tab.url), ['https://example.com/a', 'rattle://history/', 'rattle://newtab/']);
    assert.equal(reloaded.data.session.tabs[0].pinned, true);
    assert.deepEqual(reloaded.data.session.tabs[0].history, { entries: [{ url: 'https://example.com/', title: 'Home' }, { url: 'https://example.com/a', title: 'A' }], index: 1 });
    assert.equal(reloaded.data.session.tabs[1].history, undefined);
    assert.equal(reloaded.data.session.activeIndex, 2);
    assert.equal(reloaded.data.session.closed[0].url, 'https://example.org/');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('google account: parses signed-out and signed-in ListAccounts responses', () => {
  assert.deepEqual(googleAccount.parseListAccounts('window.parent.postMessage(\'\\x5b\\x22gaia.l.a.r\\x22,\\x5b\\x5d\\x5d\', \'https:\\/\\/accounts.google.com\');'), []);
  const signedIn = '["gaia.l.a.r",[["gaia.l.a",1234567890123,"Ada Lovelace","ada@example.com","//lh3.googleusercontent.com/a/avatar",1,1,0]]]';
  const accounts = googleAccount.parseListAccounts(signedIn);
  assert.equal(accounts.length, 1);
  assert.deepEqual(accounts[0], {
    gaiaId: '1234567890123',
    email: 'ada@example.com',
    name: 'Ada Lovelace',
    picture: 'https://lh3.googleusercontent.com/a/avatar',
    primary: true,
  });
  const wrapped = `<!DOCTYPE html><script>window.parent.postMessage('${signedIn.replace(/"/g, '\\x22')}', 'https:\\/\\/accounts.google.com');</script>`;
  assert.equal(googleAccount.firstAccount(wrapped).email, 'ada@example.com');
  assert.equal(googleAccount.firstAccount('not json'), null);
});

test('google account: bounded ListAccounts reads cancel oversized bodies', async () => {
  const payload = '["gaia.l.a.r",[["gaia.l.a",1234567890123,"Ada","ada@example.com","",1,1,0]]]';
  const normal = await googleAccount.readListAccountsResponse(
    new Response(payload, { status: 200 }),
  );
  assert.equal(normal.accounts[0].email, 'ada@example.com');
  assert.equal(normal.read, true);
  assert.equal(normal.bytes, Buffer.byteLength(payload));

  let textCalled = false;
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from(payload.padEnd(128, ' '))); },
    cancel() { cancelled = true; },
  });
  const response = new Response(body, { status: 200 });
  response.text = async () => { textCalled = true; return payload; };
  const oversized = await googleAccount.readListAccountsResponse(response, { maxBytes: 64 });
  assert.equal(textCalled, false, 'response.text() must not allocate an unbounded body');
  assert.equal(cancelled, true, 'the oversized response body is cancelled');
  assert.equal(oversized.read, false);
  assert.equal(oversized.bytes, 0);
  assert.deepEqual(oversized.accounts, []);
});

test('store: persists the signed-in Google account profile summary', () => {
  const { store, file, dir } = makeStore();
  try {
    assert.equal(store.data.account, null);
    store.setAccount({
      gaiaId: '1234567890123',
      email: 'ada@example.com',
      name: 'Ada Lovelace',
      picture: 'https://lh3.googleusercontent.com/a/avatar',
      signedInAt: 100,
      lastCheckedAt: 200,
    });
    store.saveNow();
    const reloaded = new Store(file);
    assert.equal(reloaded.data.account.email, 'ada@example.com');
    assert.equal(reloaded.data.account.name, 'Ada Lovelace');
    assert.equal(reloaded.account, undefined);
    assert.equal(reloaded.snapshot().account.email, 'ada@example.com');
    reloaded.setAccount({ email: 'not-an-email' });
    assert.equal(reloaded.data.account, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: corrupt profile files fall back to defaults', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-chrome-test-'));
  try {
    const file = path.join(dir, 'profile.json');
    fs.writeFileSync(file, '{not valid json', 'utf8');
    const store = new Store(file);
    assert.equal(store.settings.theme, 'system');
    assert.deepEqual(store.data.bookmarks, []);
    assert.equal(store.data.history.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('synchronous LRU cache evicts old values and refreshes cache hits', () => {
  const cache = createLruCache(2);
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.get('a'), 1);
  cache.set('c', 3);
  assert.equal(cache.size, 2);
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.get('c'), 3);
  cache.set('a', 4);
  assert.equal(cache.size, 2);
  assert.equal(cache.get('a'), 4);
  cache.delete('a');
  assert.equal(cache.get('a'), undefined);
  assert.equal(cache.size, 1);
  assert.equal(cache.get('c'), 3);
  cache.clear();
  assert.equal(cache.size, 0);
});

test('synchronous LRU cache enforces a byte budget without caching oversized values', () => {
  const cache = createLruCache(4, { maxBytes: 10, byteSize: (value) => value.bytes });
  cache.set('a', { bytes: 6 });
  cache.set('b', { bytes: 6 });
  assert.equal(cache.get('a'), undefined, 'the least recently used entry is evicted to fit the byte budget');
  assert.equal(cache.get('b').bytes, 6);
  assert.equal(cache.bytes, 6);
  cache.set('c', { bytes: 4 });
  assert.equal(cache.get('b').bytes, 6);
  assert.equal(cache.get('c').bytes, 4);
  cache.set('huge', { bytes: 11 });
  assert.equal(cache.get('huge'), undefined, 'an individually oversized value is not retained');
  assert.equal(cache.get('b').bytes, 6, 'an oversized value does not flush unrelated cache entries');
  assert.equal(cache.get('c').bytes, 4);
  assert.equal(cache.bytes, 10);
  cache.set('b', { bytes: 2 });
  assert.equal(cache.get('b').bytes, 2, 'replacement values update their byte cost');
  assert.equal(cache.size, 2);
  assert.equal(cache.bytes, 6);
  cache.delete('b');
  assert.equal(cache.size, 1);
  assert.equal(cache.bytes, 4);
  assert.equal(cache.get('c').bytes, 4);
  cache.clear();
  assert.equal(cache.size, 0);
  assert.equal(cache.bytes, 0);
});

test('bounded promise cache deduplicates reads and evicts the least recently used entry', async () => {
  let loads = 0;
  const cache = createBoundedPromiseCache(2, async (key) => { loads += 1; return key; });
  const first = cache.get('a');
  const second = cache.get('b');
  assert.strictEqual(cache.get('a'), first);
  const third = cache.get('c');
  assert.equal(cache.size, 2);
  assert.strictEqual(cache.get('a'), first);
  assert.strictEqual(cache.get('c'), third);
  const secondAgain = cache.get('b');
  assert.notStrictEqual(secondAgain, second);
  await Promise.all([first, second, third, secondAgain]);
  assert.equal(loads, 4);
  assert.equal(cache.size, 2);
});

test('bounded promise cache ignores stale rejections after an entry is evicted', async () => {
  let rejectOld;
  const cache = createBoundedPromiseCache(1, (key) => new Promise((resolve, reject) => {
    if (key === 'old') rejectOld = reject;
    else resolve(key);
  }));
  const old = cache.get('old');
  const current = cache.get('current');
  rejectOld(new Error('old read failed'));
  await assert.rejects(old, /old read failed/);
  assert.equal(await current, 'current');
  assert.equal(cache.size, 1);
  assert.strictEqual(cache.get('current'), current);
});

test('default browser web file associations use per-user classes without UserChoice writes', () => {
  const calls = [];
  const options = {
    platform: 'win32', executablePath: 'C:\\Browser\\electron.exe', defaultApp: true, appRoot: 'C:\\Browser\\app',
    run: (file, args) => calls.push([file, args]),
  };
  assert.deepEqual(registerWebFileAssociations(options), WEB_FILE_EXTENSIONS);
  assert.equal(calls.length, WEB_FILE_EXTENSIONS.length + 1);
  assert.deepEqual(calls[0], ['reg.exe', [
    'add', 'HKCU\\Software\\Classes\\RattleChromeWebDocument\\shell\\open\\command',
    '/ve', '/t', 'REG_SZ', '/d', '"C:\\Browser\\electron.exe" "C:\\Browser\\app" "%1"', '/f',
  ]]);
  assert.deepEqual(calls[1], ['reg.exe', [
    'add', 'HKCU\\Software\\Classes\\.html', '/ve', '/t', 'REG_SZ', '/d', 'RattleChromeWebDocument', '/f',
  ]]);
  assert.equal(calls.some(([, args]) => args.some((arg) => arg.includes('UserChoice'))), false);
  calls.length = 0;
  registerWebFileAssociations({ ...options, executablePath: 'C:\\Browser\\Rattle Chrome.exe', defaultApp: false });
  assert.equal(calls[0][1].some((arg) => arg.includes('"C:\\Browser\\Rattle Chrome.exe" "%1"')), true);
  calls.length = 0;
  assert.deepEqual(registerWebFileAssociations({ ...options, platform: 'linux' }), []);
  assert.equal(calls.length, 0);
});

test('Windows browser capabilities advertise Rattle without writing UserChoice', () => {
  const calls = [];
  const options = {
    platform: 'win32', executablePath: 'C:\\Browser\\Rattle Chrome.exe', defaultApp: false,
    run: (file, args) => calls.push([file, args]),
  };
  assert.equal(registerWindowsBrowserCapabilities(options), true);
  const args = calls.map(([, values]) => values);
  assert(args.some((values) => values.includes('HKCU\\Software\\RegisteredApplications') && values.includes('Rattle Chrome')));
  assert(args.some((values) => values.includes('HKCU\\Software\\Clients\\StartMenuInternet\\Rattle Chrome\\Capabilities\\URLAssociations') && values.includes('http') && values.includes('RattleChromeWebDocument')));
  assert(args.some((values) => values.includes('HKCU\\Software\\Clients\\StartMenuInternet\\Rattle Chrome\\Capabilities\\FileAssociations') && values.includes('.html') && values.includes('RattleChromeWebDocument')));
  assert(args.some((values) => values.includes('HKCU\\Software\\Clients\\StartMenuInternet\\Rattle Chrome\\shell\\open\\command') && values.includes('"C:\\Browser\\Rattle Chrome.exe"')));
  assert.equal(calls.some(([, values]) => values.some((value) => String(value).includes('UserChoice'))), false);
  calls.length = 0;
  assert.equal(registerWindowsBrowserCapabilities({ ...options, platform: 'linux' }), false);
  assert.equal(calls.length, 0);
});

test('default browser protocol registration handles development and packaged Windows apps', () => {
  const calls = [];
  const app = { setAsDefaultProtocolClient: (...args) => { calls.push(args); return true; } };
  registerDefaultProtocols(app, {
    platform: 'win32', executablePath: 'C:\\Browser\\electron.exe', defaultApp: true, appRoot: 'C:\\Browser\\app',
  });
  assert.deepEqual(calls, [
    ['http', 'C:\\Browser\\electron.exe', ['C:\\Browser\\app']],
    ['https', 'C:\\Browser\\electron.exe', ['C:\\Browser\\app']],
  ]);
  calls.length = 0;
  registerDefaultProtocols(app, {
    platform: 'win32', executablePath: 'C:\\Browser\\Rattle Chrome.exe', defaultApp: false, appRoot: 'C:\\Browser\\app',
  });
  assert.deepEqual(calls, [
    ['http', 'C:\\Browser\\Rattle Chrome.exe', []],
    ['https', 'C:\\Browser\\Rattle Chrome.exe', []],
  ]);
  calls.length = 0;
  registerDefaultProtocols(app, { platform: 'linux', executablePath: '/opt/rattle' });
  assert.deepEqual(calls, [['http'], ['https']]);
});

test('Windows default browser parsing and command matching verify the actual app', () => {
  const output = '\r\nHKEY_CURRENT_USER\\Software\\Test\r\n    ProgId    REG_SZ    RattleChromeWebDocument\r\n';
  assert.equal(parseRegistryValue(output, 'ProgId'), 'RattleChromeWebDocument');
  assert.equal(parseRegistryValue(output, 'Hash'), null);
  const options = {
    executablePath: 'C:\\Browser\\electron.exe', defaultApp: true, appRoot: 'C:\\Browser\\app',
  };
  assert.equal(commandTargetsApp('"C:\\Browser\\electron.exe" "C:\\Browser\\app" "%1"', options), true);
  assert.equal(commandTargetsApp('"C:\\Browser\\electron.exe" "C:\\Browser\\other" "%1"', options), false);
  assert.equal(commandTargetsApp('"C:\\Other\\electron.exe" "C:\\Browser\\app" "%1"', options), false);
  assert.equal(commandTargetsApp('"C:\\Browser\\electron.exe" "C:\\Browser\\app-other" "%1"', options), false);
  assert.equal(commandTargetsApp('"C:\\Browser\\Rattle Chrome.exe" "%1"', {
    executablePath: 'C:\\Browser\\Rattle Chrome.exe', defaultApp: false,
  }), true, 'packaged executable paths with spaces match');
});

test('Windows default browser status requires both explicit UserChoice commands to match Rattle', () => {
  const choiceRoot = 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations';
  const options = {
    platform: 'win32', executablePath: 'C:\\Browser\\electron.exe', defaultApp: true, appRoot: 'C:\\Browser\\app',
  };
  const values = new Map();
  const read = (key, valueName) => values.get(`${key}|${valueName}`) || null;
  for (const protocol of ['http', 'https']) {
    values.set(`${choiceRoot}\\${protocol}\\UserChoice|ProgId`, 'RattleChromeWebDocument');
  }
  values.set('HKCU\\Software\\Classes\\RattleChromeWebDocument\\shell\\open\\command|(Default)', '"C:\\Browser\\electron.exe" "C:\\Browser\\app" "%1"');
  assert.equal(isWindowsDefaultBrowser({ ...options, read }), true);

  values.set(`${choiceRoot}\\https\\UserChoice|ProgId`, 'MSEdgeHTM');
  values.set('HKCU\\Software\\Classes\\http\\shell\\open\\command|(Default)', '"C:\\Browser\\electron.exe" "C:\\Browser\\app" "%1"');
  assert.equal(isWindowsDefaultBrowser({ ...options, read }), false, 'an explicit Edge choice is not overridden by protocol registration');
  values.set(`${choiceRoot}\\https\\UserChoice|ProgId`, 'RattleChromeWebDocument');
  values.set('HKCU\\Software\\Classes\\RattleChromeWebDocument\\shell\\open\\command|(Default)', '"C:\\Browser\\electron.exe" "C:\\Browser\\other" "%1"');
  assert.equal(isWindowsDefaultBrowser({ ...options, read }), false, 'a different development app is rejected');
  values.delete(`${choiceRoot}\\https\\UserChoice|ProgId`);
  assert.equal(isWindowsDefaultBrowser({ ...options, read }), false, 'a missing explicit choice is not assumed');
  assert.equal(isWindowsDefaultBrowser({ ...options, platform: 'linux', read: () => { throw new Error('must not query'); } }), false);
});

test('extension capture conversion emits PNG and JPEG data URLs', () => {
  const png = { toDataURL: () => 'data:image/png;base64,UE5H' };
  assert.equal(captureImageDataUrl(png), 'data:image/png;base64,UE5H');
  let quality = null;
  const jpeg = { toJPEG(value) { quality = value; return Buffer.from('jpeg'); } };
  assert.equal(captureImageDataUrl(jpeg, { format: 'jpeg', quality: 80 }), `data:image/jpeg;base64,${Buffer.from('jpeg').toString('base64')}`);
  assert.equal(quality, 80);
  captureImageDataUrl(jpeg, { format: 'jpeg', quality: 150 });
  assert.equal(quality, 100, 'JPEG quality is clamped to Chrome’s range');
  assert.throws(() => captureImageDataUrl(png, { format: 'webp' }), /Unsupported capture format/);
  assert.throws(() => captureImageDataUrl(null), /No captured image/);
});

test('bounded image file reads reject oversized files before reading them', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-image-file-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const small = path.join(dir, 'small.png');
  const empty = path.join(dir, 'empty.png');
  const large = path.join(dir, 'large.png');
  fs.writeFileSync(small, Buffer.from([1, 2, 3]));
  fs.writeFileSync(empty, Buffer.alloc(0));
  fs.writeFileSync(large, Buffer.alloc(5, 1));
  assert.deepEqual(readFileWithinLimit(small, 3), Buffer.from([1, 2, 3]));
  assert.equal(readFileWithinLimit(empty, 3).length, 0);

  const originalReadSync = fs.readSync;
  let reads = 0;
  fs.readSync = (...args) => {
    reads += 1;
    return originalReadSync.apply(fs, args);
  };
  try {
    assert.equal(readFileWithinLimit(large, 4), null);
    assert.equal(reads, 0, 'an oversized file must be rejected from its stat size');
  } finally {
    fs.readSync = originalReadSync;
  }
  assert.equal(readFileWithinLimit(dir, 4), null, 'directories are not image files');
});

test('bounded response reader streams image bytes without arrayBuffer', async () => {
  const chunks = [Buffer.from('ab'), Buffer.from('cde')];
  let index = 0;
  let cancelled = false;
  let released = false;
  let arrayBufferCalled = false;
  const response = {
    headers: { get: (name) => name.toLowerCase() === 'content-length' ? '5' : null },
    body: {
      getReader() {
        return {
          async read() {
            if (index >= chunks.length) return { done: true };
            return { done: false, value: chunks[index++] };
          },
          async cancel() { cancelled = true; },
          releaseLock() { released = true; },
        };
      },
      async cancel() { cancelled = true; },
    },
    async arrayBuffer() {
      arrayBufferCalled = true;
      throw new Error('arrayBuffer must not be used');
    },
  };
  const result = await readBoundedResponseBuffer(response, 5);
  assert.deepEqual(result, Buffer.from('abcde'));
  assert.equal(arrayBufferCalled, false);
  assert.equal(cancelled, false);
  assert.equal(released, true);
});

test('bounded response reader cancels oversized bodies and rejects non-streaming responses', async () => {
  const chunks = [Buffer.from('ab'), Buffer.from('cdef')];
  let index = 0;
  let cancelled = false;
  let arrayBufferCalled = false;
  const response = {
    headers: { get: () => null },
    body: {
      getReader() {
        return {
          async read() {
            if (index >= chunks.length) return { done: true };
            return { done: false, value: chunks[index++] };
          },
          async cancel() { cancelled = true; },
          releaseLock() {},
        };
      },
      async cancel() { cancelled = true; },
    },
    async arrayBuffer() {
      arrayBufferCalled = true;
      return new ArrayBuffer(100);
    },
  };
  assert.equal(await readBoundedResponseBuffer(response, 4), null);
  assert.equal(cancelled, true);
  assert.equal(arrayBufferCalled, false);

  let declaredReaderCalled = false;
  const declared = {
    headers: { get: () => '5' },
    body: {
      getReader() { declaredReaderCalled = true; throw new Error('should not read'); },
      async cancel() { cancelled = true; },
    },
  };
  assert.equal(await readBoundedResponseBuffer(declared, 4), null);
  assert.equal(declaredReaderCalled, false);

  const nonStreaming = {
    headers: { get: () => null },
    body: null,
    async arrayBuffer() {
      arrayBufferCalled = true;
      return new ArrayBuffer(100);
    },
  };
  assert.equal(await readBoundedResponseBuffer(nonStreaming, 4), null);
  assert.equal(arrayBufferCalled, false);
});

test('discardTabView guards live-connection sites in the main discard path', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
  const start = src.indexOf('  discardTabView(tab, reason');
  assert.ok(start > 0, 'discardTabView exists');
  const body = src.slice(start, start + 800);
  assert.match(body, /isLiveConnectionTabUrl\(tab\.actualUrl \|\| tab\.url\)\) return false;/);
});

test('screen-share picker: getDisplayMedia handler shows a picker, not a silent screen pick', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
  // The handler must route through showDisplayMediaPicker (user consent required),
  // not silently pick the first screen.
  const handler = src.indexOf('setDisplayMediaRequestHandler');
  assert.ok(handler > 0, 'setDisplayMediaRequestHandler exists');
  const block = src.slice(handler, handler + 400);
  assert.match(block, /showDisplayMediaPicker\(request, callback\)/);
  // No silent first-screen pick may remain.
  assert.doesNotMatch(block, /sources\[0\]/);
});

test('screen-share picker: picker requests thumbnails and tabs, never silently selects', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
  const start = src.indexOf('function showDisplayMediaPicker');
  assert.ok(start > 0, 'showDisplayMediaPicker exists');
  const body = src.slice(start, start + 3200);
  assert.match(body, /desktopCapturer\.getSources/);
  assert.match(body, /thumbnailSize/);
  assert.match(body, /types:\s*\['screen',\s*'window'\]/);
  // Tab capture is offered alongside screens/windows.
  assert.match(body, /controller\.tabs/);
  // The picker must be shown to the user, not auto-confirmed.
  assert.match(body, /showDisplayMediaPicker\(req/);
});

test('screen-share picker: settle builds screen/window/tab streams and tracks active shares', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
  const start = src.indexOf('function settleDisplayMediaRequest');
  assert.ok(start > 0, 'settleDisplayMediaRequest exists');
  const body = src.slice(start, start + 3000);
  // Tab capture uses the tab frame; screen/window capture uses the source id.
  assert.match(body, /choice\.type === 'tab'/);
  assert.match(body, /tab\.wc\.mainFrame/);
  assert.match(body, /choice\.sourceId/);
  // Windows loopback system audio is supported.
  assert.match(body, /loopback/);
  // Active shares are tracked for stop/restart.
  assert.match(body, /activeScreenShares\.set/);
  // Denial passes null to the callback (no silent capture).
  assert.match(body, /callback\(null\)/);
});

test('screen-share picker: preload and IPC expose decision and stop controls', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const preload = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload', 'shell-preload.js'), 'utf8');
  assert.match(preload, /displayMediaDecision/);
  assert.match(preload, /stopScreenShare/);
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
  assert.match(src, /shell:display-media-decision/);
  assert.match(src, /shell:stop-screen-share/);
});

test('pointer lock: silently granted like Chrome (no chip kills transient activation)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
  const start = src.indexOf('const silentPermissions = new Set([');
  assert.ok(start > 0, 'silentPermissions set exists');
  const block = src.slice(start, start + 1200);
  assert.match(block, /'pointerLock'/);
  // decidePermission must short-circuit silent permissions before any chip.
  const decideStart = src.indexOf('const decidePermission =');
  assert.ok(decideStart > 0, 'decidePermission exists');
  const decide = src.slice(decideStart, decideStart + 500);
  assert.match(decide, /silentPermissions\.has\(permission\)/);
  assert.match(decide, /callback\(true\)/);
});

test('screen-share picker: renderer wires the picker into the command dispatch', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const app = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
  assert.match(app, /ui:display-media-picker/);
  assert.match(app, /showScreenSharePicker/);
  assert.match(app, /confirmScreenShare/);
  assert.match(app, /api\.displayMediaDecision/);
});
