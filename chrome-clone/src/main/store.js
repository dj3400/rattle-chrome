'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SEARCH_ENGINES = new Set(['google', 'bing', 'duckduckgo', 'yahoo', 'ecosia', 'brave']);
const LANGUAGES = new Set(['en', 'es', 'fr', 'de', 'it', 'pt', 'ru', 'ja', 'zh-CN', 'ko', 'ar', 'hi']);
const BOOLEAN_DEFAULT_FALSE = ['showHomeButton', 'askWhereToSave', 'energySaver', 'doNotTrack', 'restoreTabs', 'chromeSyncWriteEnabled', 'reduceMotion'];
// Entry-count limits alone do not bound memory: a query key can be megabytes.
const SEARCH_QUERY_CACHE_MAX_LENGTH = 512;

const BOOLEAN_DEFAULT_TRUE = [
  'bookmarksBar', 'chromeSyncEnabled', 'memorySaver',
  'safeBrowsing', 'offerToTranslate', 'autofillPayments', 'autofillAddresses', 'offerToSavePasswords',
  'hardwareAcceleration', 'aiEnabled', 'spellCheckerEnabled',
];

const DEFAULT_SETTINGS = Object.freeze({
  theme: 'system', // system | light | dark
  bookmarksBar: true,
  homepage: 'chrome://newtab/',
  searchEngine: 'google',
  startup: 'newtab', // continue | newtab | pages
  restoreTabs: false,
  startupPages: [],
  showHomeButton: false,
  defaultZoom: 1,
  downloadDirectory: '',
  askWhereToSave: false,
  updateFeed: '',
  chromeSyncEnabled: true,
  // Two-way bookmark write-back into the installed Chrome profile. OFF by
  // default: Chrome profile files are treated as read-only during import.
  chromeSyncWriteEnabled: false,
  memorySaver: true,
  energySaver: false,
  safeBrowsing: true,
  doNotTrack: false,
  offerToTranslate: true,
  language: 'en',
  autofillPayments: true,
  autofillAddresses: true,
  offerToSavePasswords: true,
  hardwareAcceleration: true,
  aiEnabled: true,
  spellCheckerEnabled: true,
  reduceMotion: false,
});

function sanitizeSettings(settings) {
  if (!settings || typeof settings !== 'object') return settings;
  if (!['system', 'light', 'dark'].includes(settings.theme)) settings.theme = 'system';
  if (!['continue', 'newtab', 'pages'].includes(settings.startup)) settings.startup = 'newtab';
  if (typeof settings.homepage !== 'string' || !/^(https?:|chrome:|rattle:|file:)/i.test(settings.homepage.trim())) {
    settings.homepage = 'chrome://newtab/';
  } else {
    settings.homepage = settings.homepage.trim();
  }
  if (!SEARCH_ENGINES.has(settings.searchEngine)) settings.searchEngine = 'google';
  if (!LANGUAGES.has(settings.language)) settings.language = 'en';
  const zoom = Number(settings.defaultZoom);
  settings.defaultZoom = Number.isFinite(zoom) && zoom >= 0.25 && zoom <= 5
    ? Math.round(zoom * 100) / 100
    : 1;
  const pages = Array.isArray(settings.startupPages) ? settings.startupPages : [];
  const seen = new Set();
  settings.startupPages = [];
  for (const page of pages) {
    if (typeof page !== 'string') continue;
    const value = page.trim();
    if (!/^(https?:|chrome:|rattle:|file:)/i.test(value) || seen.has(value)) continue;
    seen.add(value);
    settings.startupPages.push(value);
    if (settings.startupPages.length >= 20) break;
  }
  if (typeof settings.downloadDirectory !== 'string') settings.downloadDirectory = '';
  if (typeof settings.updateFeed !== 'string') settings.updateFeed = '';
  for (const key of BOOLEAN_DEFAULT_FALSE) {
    settings[key] = settings[key] === true || settings[key] === 'true';
  }
  for (const key of BOOLEAN_DEFAULT_TRUE) {
    settings[key] = settings[key] !== false && settings[key] !== 'false';
  }
  return settings;
}

let lastStamp = 0;
function stampTime() {
  const now = Date.now();
  lastStamp = now > lastStamp ? now : lastStamp + 1;
  return lastStamp;
}

function defaultSyncTombstones() {
  return { bookmarks: {}, extensions: {} };
}

function defaultState() {
  return {
    version: 1,
    settings: { ...DEFAULT_SETTINGS },
    bookmarks: [],
    readingList: [],
    autofillProfiles: [],
    history: [],
    downloads: [],
    extensions: [],
    shortcuts: [
      { title: 'Web Store', url: 'https://chromewebstore.google.com/' },
    ],
    session: { tabs: [], activeIndex: 0, closed: [] },
    favicons: {},
    zoomLevels: {},
    ai: require('./ai-service').sanitizeConfig({}),
    account: null,
    sync: { lastSyncedAt: 0, lastResult: '', accountHash: '' },
    syncTombstones: defaultSyncTombstones(),
  };
}

function makeId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

function sanitizeUrl(url) {
  const value = String(url || '');
  return /^(https?:|file:|rattle:|view-source:)/i.test(value) ? value : null;
}

// Autofill address profiles: plain contact data (no secrets), whitelisted
// string fields only. Cap matches Chrome's practical limits.
const AUTOFILL_PROFILE_FIELDS = ['label', 'name', 'street', 'street2', 'city', 'state', 'zip', 'country', 'email', 'phone'];
function sanitizeAutofillProfile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = { id: typeof raw.id === 'string' && raw.id ? raw.id.slice(0, 80) : makeId('addr') };
  for (const field of AUTOFILL_PROFILE_FIELDS) {
    out[field] = String(raw[field] == null ? '' : raw[field]).replace(/\s+/g, ' ').trim().slice(0, 200);
  }
  if (!out.street && !out.name && !out.email) return null;
  out.createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now();
  return out;
}

class Store {
  constructor(filePath, options = {}) {
    this.filePath = filePath;
    this._initialParsed = options && options.parsed && typeof options.parsed === 'object' ? options.parsed : null;
    this.data = defaultState();
    this._saveTimer = null;
    this._writeSeq = 0;
    this._asyncWriteInFlight = false;
    this._asyncDirty = false;
    // Bumped whenever bookmarks change so the shell can avoid re-sending
    // those collections on every tab/navigation update.
    this.collectionsVersion = 0;
    // Favicons have their own version so fetching an icon never re-sends the
    // whole bookmark list to the shell or internal pages.
    this.faviconsVersion = 0;
    // Incremental history/bookmark indexes keep per-navigation and
    // per-keystroke work O(1)/O(log n) instead of scanning the whole profile.
    this.historyVersion = 0;
    this.downloadsVersion = 0;
    this._historyNewest = 0;
    this._historyByUrl = null;
    this._historySorted = null;
    this._historySortedVersion = -1;
    this._bookmarkByUrl = null;
    this._bookmarkIndexVersion = -1;
    // Incremental base-domain visit counts for media engagement (autoplay).
    this._mediaEngagementCounts = null;
    const initialParsed = this._initialParsed;
    this._initialParsed = null;
    this.load(initialParsed);
  }

  _mediaBaseForUrl(url) {
    try {
      const host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
      return host.split('.').slice(-2).join('.');
    } catch {
      return '';
    }
  }

  _ensureMediaEngagement() {
    if (this._mediaEngagementCounts) return this._mediaEngagementCounts;
    const counts = new Map();
    for (const entry of this.data.history || []) {
      const base = entry && typeof entry.url === 'string' ? this._mediaBaseForUrl(entry.url) : '';
      if (!base) continue;
      counts.set(base, (counts.get(base) || 0) + 1);
    }
    this._mediaEngagementCounts = counts;
    return counts;
  }

  _adjustMediaEngagement(url, delta) {
    const base = typeof url === 'string' ? this._mediaBaseForUrl(url) : '';
    if (!base) return;
    const counts = this._ensureMediaEngagement();
    const next = (counts.get(base) || 0) + delta;
    if (next > 0) counts.set(base, next);
    else counts.delete(base);
  }

  isMediaEngagedBase(base) {
    if (!base) return false;
    const counts = this._ensureMediaEngagement();
    return (counts.get(base) || 0) >= 3;
  }

  _resetHistoryIndex() {
    const byUrl = new Map();
    let newest = 0;
    for (const entry of this.data.history || []) {
      if (!entry || typeof entry.url !== 'string') continue;
      if (!byUrl.has(entry.url)) byUrl.set(entry.url, entry);
      const time = Number(entry.lastVisitTime) || 0;
      if (time > newest) newest = time;
    }
    this._historyByUrl = byUrl;
    this._historyNewest = newest;
    this._historySorted = null;
    this._historySortedVersion = -1;
    this._historySearch = null;
    this._historySearchVersion = -1;
    this._historyQueryCache = new Map();
    this._historyQueryCacheVersion = -1;
  }

  _historyIndex() {
    if (!this._historyByUrl) this._resetHistoryIndex();
    return this._historyByUrl;
  }

  _invalidateHistory() {
    this._historyByUrl = null;
    this._historySearch = null;
    this._historySearchVersion = -1;
    this._historySorted = null;
    this._historySortedVersion = -1;
    this._historySearch = null;
    this._historySearchVersion = -1;
    this._historyQueryCache = new Map();
    this._historyQueryCacheVersion = -1;
    this.historyVersion += 1;
  }

  _resetBookmarkIndex() {
    this._bookmarkByUrl = null;
    this._bookmarkIndexVersion = -1;
    this._bookmarkSearch = null;
    this._bookmarkSearchVersion = -1;
    this._bookmarkQueryCache = new Map();
    this._bookmarkQueryCacheVersion = -1;
  }

  load(initialParsed = null) {
    try {
      let parsed = initialParsed;
      if (!parsed) {
        const raw = fs.readFileSync(this.filePath, 'utf8');
        parsed = JSON.parse(raw);
      }
      const base = defaultState();
      const settings = { ...base.settings, ...(parsed.settings || {}) };
      // The old shared-folder (OneDrive/Dropbox) sync settings are no longer
      // used; bookmarks and extensions sync directly with the installed
      // Google Chrome profile.
      delete settings.syncEnabled;
      delete settings.syncDirectory;
      sanitizeSettings(settings);
      this.data = {
        ...base,
        ...parsed,
        settings,
        bookmarks: Array.isArray(parsed.bookmarks) ? parsed.bookmarks : [],
        readingList: Array.isArray(parsed.readingList) ? parsed.readingList : [],
        autofillProfiles: (Array.isArray(parsed.autofillProfiles) ? parsed.autofillProfiles : []).map(sanitizeAutofillProfile).filter(Boolean).slice(0, 20),
        history: Array.isArray(parsed.history) ? parsed.history : [],
        downloads: Array.isArray(parsed.downloads) ? parsed.downloads : [],
        extensions: Array.isArray(parsed.extensions) ? parsed.extensions : [],
        shortcuts: Array.isArray(parsed.shortcuts) ? parsed.shortcuts : base.shortcuts,
        session: { ...base.session, ...(parsed.session || {}) },
        favicons: {},
        zoomLevels: {},
        ai: require('./ai-service').sanitizeConfig(parsed.ai || {}),
        account: require('./google-account').sanitizeAccount(parsed.account),
        // Legacy shared-folder sync metadata is intentionally dropped; sync
        // state now lives in chrome-sync-state.json (direct Chrome profile).
        sync: { lastSyncedAt: 0, lastResult: '', accountHash: '' },
        syncTombstones: defaultSyncTombstones(),
      };
      const parsedTombstones = parsed.syncTombstones && typeof parsed.syncTombstones === 'object'
        ? parsed.syncTombstones
        : {};
      const restoreTombstones = (input, checkKey) => {
        const out = {};
        if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
        let count = 0;
        for (const [key, value] of Object.entries(input)) {
          if (!checkKey(key)) continue;
          const ts = Number(value);
          if (!Number.isFinite(ts) || ts <= 0) continue;
          out[key] = Math.floor(ts);
          count += 1;
          if (count >= 5000) break;
        }
        return out;
      };
      this.data.syncTombstones = {
        bookmarks: restoreTombstones(parsedTombstones.bookmarks, (url) => /^(https?:|file:|rattle:|view-source:)/i.test(url)),
        extensions: restoreTombstones(parsedTombstones.extensions, (id) => /^[a-p]{32}$/.test(id)),
      };
      // Older builds treated "Continue where you left off" as the automatic
      // startup behavior and auto-opened every previous tab. Match desktop
      // Chrome instead: open the Google New Tab page and keep the previous
      // session behind the top-right Restore prompt. Explicit choices made
      // after this migration (startupMigrated marker) are respected.
      const savedSessionTabs = Array.isArray(this.data.session.tabs) ? this.data.session.tabs : [];
      const hasRestorableTabs = savedSessionTabs.some((tab) => tab
        && typeof tab.url === 'string'
        && tab.url
        && !/^rattle:\/\/newtab\/?$/i.test(tab.url));
      if (parsed.startupMigrated !== true && hasRestorableTabs && settings.startup === 'continue') {
        settings.startup = 'newtab';
        settings.restoreTabs = false;
        this.data.startupMigrated = true;
        this._startupMigrated = true;
      }
      // Real favicons cached from sites the user actually visited (or from the
      // site's own /favicon.ico). Only small image data URLs are accepted.
      if (parsed.favicons && typeof parsed.favicons === 'object' && !Array.isArray(parsed.favicons)) {
        for (const [host, entry] of Object.entries(parsed.favicons)) {
          const data = entry && typeof entry.data === 'string' ? entry.data : '';
          if (!/^[a-z0-9.-]+$/i.test(host) || !/^data:image\//i.test(data) || data.length > 32000) continue;
          this.data.favicons[host.toLowerCase()] = { data, time: Number(entry.time) || 0 };
        }
      }
      // Per-origin zoom levels (Chrome remembers zoom per site).
      if (parsed.zoomLevels && typeof parsed.zoomLevels === 'object' && !Array.isArray(parsed.zoomLevels)) {
        for (const [origin, factor] of Object.entries(parsed.zoomLevels)) {
          const value = Number(factor);
          if (/^(https?|file):/i.test(origin) && Number.isFinite(value) && value >= 0.25 && value <= 5) {
            this.data.zoomLevels[origin] = Math.round(value * 100) / 100;
          }
        }
      }
      // A download that was still in progress when the app last exited can no
      // longer be paused, resumed or cancelled. Mark it interrupted so it is
      // not counted as active forever and can be cleared normally.
      for (const entry of this.data.downloads) {
        if (entry && entry.state === 'progressing') {
          entry.state = 'interrupted';
          entry.paused = false;
          if (!entry.endTime) entry.endTime = Date.now();
        }
      }
    } catch {
      this.data = defaultState();
    }
    this._initialParsed = null;
    this._resetHistoryIndex();
    this._resetBookmarkIndex();
    this._mediaEngagementCounts = null;
    if (this._startupMigrated) {
      this._startupMigrated = false;
      this.saveNow();
    }
  }

  saveNow() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    this._writeSeq = (this._writeSeq || 0) + 1;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch (error) {
      console.error('[store] save failed:', error.message);
    }
  }

  save() {
    if (this._saveTimer) clearTimeout(this._saveTimer);
    // Normal edits persist off the main thread; before-quit / window-close call
    // saveNow() synchronously so nothing is lost on shutdown.
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.saveAsync();
    }, 180);
  }

  saveAsync() {
    if (this._asyncWriteInFlight) {
      this._asyncDirty = true;
      return;
    }
    this._asyncWriteInFlight = true;
    const seq = (this._writeSeq = (this._writeSeq || 0) + 1);
    const tmp = `${this.filePath}.async.tmp`;
    let json;
    try {
      json = JSON.stringify(this.data);
    } catch (error) {
      this._asyncWriteInFlight = false;
      console.error('[store] save failed:', error.message);
      return;
    }
    fs.promises.mkdir(path.dirname(this.filePath), { recursive: true })
      .then(() => fs.promises.writeFile(tmp, json, 'utf8'))
      .then(() => {
        // A synchronous saveNow() or a newer edit superseded this snapshot.
        if (seq !== this._writeSeq) return null;
        // Rename synchronously after the async write: it is a fast metadata
        // operation and cannot race a saveNow() running on the event loop.
        fs.renameSync(tmp, this.filePath);
        return 'renamed';
      })
      .catch((error) => {
        console.error('[store] save failed:', error.message);
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        return null;
      })
      .then((outcome) => {
        if (outcome !== 'renamed') {
          try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        }
      })
      .finally(() => {
        this._asyncWriteInFlight = false;
        if (this._asyncDirty) {
          this._asyncDirty = false;
          this.saveAsync();
        }
      });
  }

  bumpCollections() {
    this.collectionsVersion = (this.collectionsVersion || 0) + 1;
    this._resetBookmarkIndex();
    return this.collectionsVersion;
  }

  bumpFavicons() {
    this.faviconsVersion = (this.faviconsVersion || 0) + 1;
    return this.faviconsVersion;
  }

  get settings() {
    return this.data.settings;
  }

  updateSettings(patch) {
    const allowed = new Set(Object.keys(DEFAULT_SETTINGS));
    for (const [key, value] of Object.entries(patch || {})) {
      if (allowed.has(key)) this.data.settings[key] = value;
    }
    // Sanitize enumerations and preference types.
    sanitizeSettings(this.data.settings);
    this.save();
    return this.data.settings;
  }

  // ---------- Autofill profiles ----------
  listAutofillProfiles() {
    return (this.data.autofillProfiles || []).map((p) => ({ ...p }));
  }

  addAutofillProfile(input) {
    const profile = sanitizeAutofillProfile(input);
    if (!profile) throw new Error('Address profile needs at least a name, street, or email');
    if (!Array.isArray(this.data.autofillProfiles)) this.data.autofillProfiles = [];
    this.data.autofillProfiles.push(profile);
    this.data.autofillProfiles = this.data.autofillProfiles.slice(-20);
    this.save();
    return { ...profile };
  }

  deleteAutofillProfile(id) {
    if (!Array.isArray(this.data.autofillProfiles)) return false;
    const before = this.data.autofillProfiles.length;
    this.data.autofillProfiles = this.data.autofillProfiles.filter((p) => p.id !== id);
    if (this.data.autofillProfiles.length !== before) { this.save(); return true; }
    return false;
  }

  // ---------- History ----------
  addHistory(url, title) {
    if (!/^https?:\/\//i.test(url)) return null;
    // Strictly increasing timestamps keep ordering deterministic when several
    // visits happen in the same millisecond (common in automated runs).
    const now = Math.max(Date.now(), this._historyNewest + 1);
    const index = this._historyIndex();
    const existing = index.get(url);
    if (existing) {
      existing.lastVisitTime = now;
      existing.visitCount = (existing.visitCount || 1) + 1;
      if (title) existing.title = title;
      this._historyNewest = now;
      this._historySorted = null;
      this._historySortedVersion = -1;
      this.historyVersion += 1;
      this.save();
      return existing;
    }
    const entry = {
      id: makeId('h'),
      url,
      title: title || url,
      lastVisitTime: now,
      visitCount: 1,
    };
    this.data.history.unshift(entry);
    index.set(url, entry);
    this._adjustMediaEngagement(url, 1);
    if (this.data.history.length > 5000) {
      const dropped = this.data.history.pop();
      if (dropped) this._adjustMediaEngagement(dropped.url, -1);
      if (dropped && dropped.url !== url && index.get(dropped.url) === dropped) index.delete(dropped.url);
    }
    this._historyNewest = now;
    this._historySorted = null;
    this._historySortedVersion = -1;
    this.historyVersion += 1;
    this.save();
    return entry;
  }

  // Bulk-merge imported history (e.g. from an installed Chrome profile).
  // Dedupes by URL: keeps the highest visit count, the latest visit time,
  // and a real title over a URL placeholder. Enforces the 5000-entry cap
  // newest-first. Returns counts plus the touched entries (for core sync).
  importHistory(entries) {
    const result = { added: 0, updated: 0, entries: [] };
    if (!Array.isArray(entries) || !entries.length) return result;
    const index = this._historyIndex();
    for (const raw of entries) {
      if (!raw) continue;
      const url = sanitizeUrl(raw.url);
      if (!url) continue;
      const title = String(raw.title || url).slice(0, 500);
      const lastVisit = Number(raw.lastVisitTime) > 0 ? Math.floor(Number(raw.lastVisitTime)) : 0;
      const visits = Math.max(1, Math.floor(Number(raw.visitCount) || 1));
      const existing = index.get(url);
      if (existing) {
        if (!existing.title || existing.title === url) existing.title = title;
        existing.visitCount = Math.max(existing.visitCount || 1, visits);
        existing.lastVisitTime = Math.max(existing.lastVisitTime || 0, lastVisit);
        result.updated += 1;
        result.entries.push(existing);
      } else {
        const entry = {
          id: makeId('h'),
          url,
          title,
          lastVisitTime: lastVisit || stampTime(),
          visitCount: visits,
        };
        this.data.history.push(entry);
        index.set(url, entry);
        result.added += 1;
        result.entries.push(entry);
      }
    }
    if (!result.entries.length) return result;
    this.data.history.sort((a, b) => (b.lastVisitTime || 0) - (a.lastVisitTime || 0));
    if (this.data.history.length > 5000) this.data.history.length = 5000;
    this._historyNewest = this.data.history.reduce((m, e) => Math.max(m, e.lastVisitTime || 0), this._historyNewest || 0);
    this._invalidateHistory();
    this._mediaEngagementCounts = null;
    this.historyVersion += 1;
    this.bumpCollections();
    this.save();
    return result;
  }

  updateHistoryTitle(url, title) {
    if (!title) return;
    const entry = this._historyIndex().get(url);
    if (entry && entry.title !== title) {
      entry.title = title;
      // Invalidate the normalized search fields without bumping historyVersion
      // (title updates should not invalidate the whole sorted history view).
      this._historySearchVersion = -1;
      this._historyQueryCache = new Map();
      this._historyQueryCacheVersion = -1;
      this.save();
    }
  }

  removeHistory(ids) {
    const set = new Set(ids);
    const before = this.data.history.length;
    this.data.history = this.data.history.filter((entry) => !set.has(entry.id));
    if (this.data.history.length !== before) {
      this._invalidateHistory();
      this._mediaEngagementCounts = null;
      this._historyNewest = 0;
      this.save();
    }
  }

  clearHistory(sinceMs = 0) {
    if (!this.data.history.length) return;
    const since = Number(sinceMs) || 0;
    this.data.history = since > 0
      ? this.data.history.filter((entry) => (Number(entry.lastVisitTime) || 0) < since)
      : [];
    this._invalidateHistory();
    this._mediaEngagementCounts = null;
    this._historyNewest = 0;
    this.save();
  }

  _historySearchIndex() {
    if (!this._historySorted || this._historySortedVersion !== this.historyVersion) {
      this._historySorted = [...this.data.history].sort((a, b) => b.lastVisitTime - a.lastVisitTime);
      this._historySortedVersion = this.historyVersion;
    }
    if (!this._historySearch || this._historySearchVersion !== this.historyVersion) {
      const entries = this._historySorted;
      // Reuse normalized lower-case strings from the previous index when the
      // same entry object is still present (a new visit only changes the top
      // entry), so one navigation does not re-lowercase thousands of rows.
      const previous = this._historySearch;
      let prevByEntry = null;
      if (previous && previous.entries && previous.entries.length > 0) {
        prevByEntry = new Map();
        for (let i = 0; i < previous.entries.length; i += 1) {
          const entry = previous.entries[i];
          if (entry) {
            prevByEntry.set(entry, {
              url: previous.urls[i],
              title: previous.titles[i],
              titleRaw: previous.titleRaws ? previous.titleRaws[i] : '',
              urlRaw: previous.urlRaws ? previous.urlRaws[i] : String(entry.url || ''),
            });
          }
        }
      }
      const urls = new Array(entries.length);
      const titles = new Array(entries.length);
      const titleRaws = new Array(entries.length);
      const urlRaws = new Array(entries.length);
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i];
        const urlRaw = String(entry.url || '');
        const titleRaw = String(entry.title || '');
        urlRaws[i] = urlRaw;
        titleRaws[i] = titleRaw;
        const cached = prevByEntry ? prevByEntry.get(entry) : null;
        if (cached && cached.titleRaw === titleRaw && cached.urlRaw === urlRaw) {
          urls[i] = cached.url;
          titles[i] = cached.title;
        } else {
          urls[i] = urlRaw.toLowerCase();
          titles[i] = titleRaw.toLowerCase();
        }
      }
      this._historySearch = { entries, urls, titles, titleRaws, urlRaws };
      this._historySearchVersion = this.historyVersion;
    }
    return this._historySearch;
  }

  searchHistory(query, limit = 8) {
    const q = String(query || '').toLowerCase().trim();
    const index = this._historySearchIndex();
    const sorted = index.entries;
    if (!q) return sorted.slice(0, limit);
    if (this._historyQueryCacheVersion !== this.historyVersion) {
      this._historyQueryCache = new Map();
      this._historyQueryCacheVersion = this.historyVersion;
    }
    const cacheable = q.length <= SEARCH_QUERY_CACHE_MAX_LENGTH;
    const cacheKey = cacheable ? `${q}\u0000${limit}` : '';
    const cached = cacheable ? this._historyQueryCache.get(cacheKey) : null;
    if (cached) return cached.slice();
    const tokens = q.indexOf(' ') >= 0 ? q.split(/\s+/).filter(Boolean) : null;
    const urls = index.urls;
    const titles = index.titles;
    // Chrome ranks omnibox history by frecency (visit frequency + recency),
    // not pure recency. Score = match tier (prefix > substring > all-tokens)
    // plus a bounded frecency term so a heavily-visited page wins inside its
    // tier, and tiers still dominate weaker matches.
    const nowMs = Date.now();
    const scored = [];
    for (let i = 0; i < sorted.length; i += 1) {
      const url = urls[i];
      const title = titles[i];
      let tier = 0;
      if (url.startsWith(q) || title.startsWith(q)) {
        tier = 3;
      } else if (url.includes(q) || title.includes(q)) {
        tier = 2;
      } else if (tokens && tokens.length > 1) {
        let all = true;
        for (let t = 0; t < tokens.length; t += 1) {
          const token = tokens[t];
          if (!url.includes(token) && !title.includes(token)) {
            all = false;
            break;
          }
        }
        if (all) tier = 1;
      }
      if (!tier) continue;
      const entry = sorted[i];
      const visits = Number(entry.visitCount) || 1;
      const ageMs = Math.max(0, nowMs - (Number(entry.lastVisitTime) || 0));
      const ageDays = ageMs / 86400000;
      let frecency = Math.log2(1 + visits) * 8;
      if (ageDays < 1) frecency += 24;
      else if (ageDays < 7) frecency += 16;
      else if (ageDays < 30) frecency += 8;
      else if (ageDays < 90) frecency += 3;
      // Exact host matches ("youtube" -> youtube.com) get a typed-URL-like boost.
      const hostMatch = /^https?:\/\/([^/?#]+)/i.exec(url);
      if (hostMatch) {
        const host = hostMatch[1].toLowerCase();
        if (host === q || host.startsWith(q + '.')) frecency += 18;
      }
      scored.push({ entry, score: tier * 100 + frecency, index: i });
    }
    scored.sort((a, b) => (b.score - a.score) || (a.index - b.index));
    const out = scored.slice(0, limit).map((item) => item.entry);
    if (cacheable) {
      this._historyQueryCache.set(cacheKey, out);
      if (this._historyQueryCache.size > 64) {
        this._historyQueryCache.delete(this._historyQueryCache.keys().next().value);
      }
    }
    return out.slice();
  }

  // ---------- Bookmarks ----------
  addBookmark({ url, title, folder = 'Bookmarks bar' }) {
    const safe = sanitizeUrl(url);
    if (!safe) throw new Error('Cannot bookmark this URL');
    const existing = this.data.bookmarks.find((item) => item.url === safe);
    if (existing) {
      if (title) existing.title = title;
      existing.updatedAt = stampTime();
      if (this.data.syncTombstones && this.data.syncTombstones.bookmarks) delete this.data.syncTombstones.bookmarks[safe];
      this.bumpCollections();
      this.save();
      return existing;
    }
    const stamp = stampTime();
    const bookmark = {
      id: makeId('b'),
      url: safe,
      title: title || safe,
      folder,
      dateAdded: stamp,
      updatedAt: stamp,
    };
    this.data.bookmarks.unshift(bookmark);
    if (this.data.syncTombstones && this.data.syncTombstones.bookmarks) delete this.data.syncTombstones.bookmarks[safe];
    this.bumpCollections();
    this.save();
    return bookmark;
  }

  importBookmarks(entries) {
    const existing = new Set((this.data.bookmarks || []).map((item) => item.url));
    const tombstones = this.data.syncTombstones && this.data.syncTombstones.bookmarks
      ? this.data.syncTombstones.bookmarks
      : {};
    const added = [];
    for (const raw of Array.isArray(entries) ? entries : []) {
      if (!raw) continue;
      const url = sanitizeUrl(raw.url);
      if (!url || existing.has(url) || tombstones[url]) continue;
      const dateAdded = Number.isFinite(Number(raw.dateAdded)) && Number(raw.dateAdded) > 0
        ? Math.floor(Number(raw.dateAdded))
        : stampTime();
      const bookmark = {
        id: makeId('b'),
        url,
        title: String(raw.title || url).slice(0, 500),
        folder: String(raw.folder || 'Bookmarks bar').slice(0, 200),
        dateAdded,
        updatedAt: Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0
          ? Math.floor(Number(raw.updatedAt))
          : dateAdded,
      };
      this.data.bookmarks.push(bookmark);
      existing.add(url);
      added.push(bookmark);
    }
    if (added.length) {
      this.bumpCollections();
      this.save();
    }
    return added.length;
  }

  removeBookmark(idOrUrl) {
    const removed = this.data.bookmarks.filter((item) => item.id === idOrUrl || item.url === idOrUrl);
    if (removed.length === 0) return;
    const stamp = stampTime();
    this.data.bookmarks = this.data.bookmarks.filter((item) => item.id !== idOrUrl && item.url !== idOrUrl);
    if (!this.data.syncTombstones) this.data.syncTombstones = defaultSyncTombstones();
    for (const item of removed) this.data.syncTombstones.bookmarks[item.url] = stamp;
    this.bumpCollections();
    this.save();
  }

  // ---------- Reading list (device-local) ----------
  addReadingListItem({ url, title }) {
    const safe = sanitizeUrl(url);
    if (!safe) throw new Error('Cannot add this URL to the reading list');
    const stamp = stampTime();
    const list = this.data.readingList || (this.data.readingList = []);
    const existing = list.find((item) => item.url === safe);
    if (existing) {
      if (title) existing.title = String(title).slice(0, 500);
      existing.updatedAt = stamp;
      this.bumpCollections();
      this.save();
      return existing;
    }
    const item = {
      id: makeId('r'),
      url: safe,
      title: String(title || safe).slice(0, 500),
      read: false,
      dateAdded: stamp,
      updatedAt: stamp,
    };
    list.unshift(item);
    this.bumpCollections();
    this.save();
    return item;
  }

  updateReadingListItem(id, patch) {
    const item = (this.data.readingList || []).find((entry) => entry.id === id);
    if (!item) return null;
    if (patch && typeof patch.read === 'boolean') item.read = patch.read;
    item.updatedAt = stampTime();
    this.bumpCollections();
    this.save();
    return item;
  }

  removeReadingListItem(id) {
    const list = this.data.readingList || [];
    const next = list.filter((item) => item.id !== id);
    if (next.length === list.length) return;
    this.data.readingList = next;
    this.bumpCollections();
    this.save();
  }

  findBookmark(url) {
    if (!url) return null;
    if (!this._bookmarkByUrl || this._bookmarkIndexVersion !== this.collectionsVersion) {
      const map = new Map();
      for (const item of this.data.bookmarks || []) {
        if (item && typeof item.url === 'string' && !map.has(item.url)) map.set(item.url, item);
      }
      this._bookmarkByUrl = map;
      this._bookmarkIndexVersion = this.collectionsVersion;
    }
    return this._bookmarkByUrl.get(url) || null;
  }

  updateBookmark(id, patch) {
    const item = this.data.bookmarks.find((entry) => entry.id === id);
    if (!item) return null;
    // Validate the URL before mutating the record so a rejected edit leaves the
    // bookmark completely untouched (not even a partially applied title).
    let nextUrl = null;
    if (typeof patch.url === 'string') {
      nextUrl = sanitizeUrl(patch.url);
      if (!nextUrl) throw new Error('Cannot bookmark this URL');
    }
    const oldUrl = item.url;
    if (typeof patch.title === 'string' && patch.title.trim()) item.title = patch.title.trim();
    if (nextUrl) item.url = nextUrl;
    const stamp = stampTime();
    item.updatedAt = stamp;
    if (!this.data.syncTombstones) this.data.syncTombstones = defaultSyncTombstones();
    if (nextUrl && nextUrl !== oldUrl) this.data.syncTombstones.bookmarks[oldUrl] = stamp;
    delete this.data.syncTombstones.bookmarks[item.url];
    this.bumpCollections();
    this.save();
    return item;
  }

  _bookmarkSearchIndex() {
    if (!this._bookmarkSearch || this._bookmarkSearchVersion !== this.collectionsVersion) {
      const items = Array.isArray(this.data.bookmarks) ? this.data.bookmarks : [];
      const urls = new Array(items.length);
      const titles = new Array(items.length);
      const dates = new Array(items.length);
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i] || {};
        urls[i] = String(item.url || '').toLowerCase();
        titles[i] = String(item.title || '').toLowerCase();
        dates[i] = Number(item.dateAdded) || 0;
      }
      this._bookmarkSearch = { items, urls, titles, dates };
      this._bookmarkSearchVersion = this.collectionsVersion;
    }
    return this._bookmarkSearch;
  }

  searchBookmarks(query, limit = 5) {
    const q = String(query || '').toLowerCase().trim();
    const index = this._bookmarkSearchIndex();
    if (!q) return index.items.slice(0, limit);
    if (this._bookmarkQueryCacheVersion !== this.collectionsVersion) {
      this._bookmarkQueryCache = new Map();
      this._bookmarkQueryCacheVersion = this.collectionsVersion;
    }
    const cacheable = q.length <= SEARCH_QUERY_CACHE_MAX_LENGTH;
    const cacheKey = cacheable ? `${q}\u0000${limit}` : '';
    const cached = cacheable ? this._bookmarkQueryCache.get(cacheKey) : null;
    if (cached) return cached.slice();
    const tokens = q.split(/\s+/).filter(Boolean);
    const urls = index.urls;
    const titles = index.titles;
    const dates = index.dates;
    const items = index.items;
    // Keep only the top `limit` results in sorted order instead of sorting
    // every match (limit is small; insertion is bounded by limit).
    const best = [];
    const better = (dateA, idxA, dateB, idxB) => dateA > dateB || (dateA === dateB && idxA < idxB);
    for (let i = 0; i < items.length; i += 1) {
      const url = urls[i];
      const title = titles[i];
      let matched = true;
      for (let t = 0; t < tokens.length; t += 1) {
        const token = tokens[t];
        if (!url.includes(token) && !title.includes(token)) {
          matched = false;
          break;
        }
      }
      if (!matched) continue;
      const date = dates[i];
      if (best.length === limit) {
        const last = best[best.length - 1];
        if (!better(date, i, dates[last], last)) continue;
      }
      let pos = best.length;
      while (pos > 0) {
        const prev = best[pos - 1];
        if (!better(date, i, dates[prev], prev)) break;
        pos -= 1;
      }
      best.splice(pos, 0, i);
      if (best.length > limit) best.pop();
    }
    const out = best.map((idx) => items[idx]);
    if (cacheable) {
      this._bookmarkQueryCache.set(cacheKey, out);
      if (this._bookmarkQueryCache.size > 64) {
        this._bookmarkQueryCache.delete(this._bookmarkQueryCache.keys().next().value);
      }
    }
    return out.slice();
  }

  // ---------- Downloads ----------
  addDownload(entry) {
    const record = {
      id: makeId('d'),
      filename: entry.filename || 'download',
      url: entry.url || '',
      finalUrl: entry.finalUrl || entry.url || '',
      mime: entry.mime || '',
      canResume: Boolean(entry.canResume),
      byExtensionId: entry.byExtensionId || '',
      byExtensionName: entry.byExtensionName || '',
      path: entry.path || '',
      state: 'progressing',
      totalBytes: entry.totalBytes || 0,
      receivedBytes: 0,
      startTime: Date.now(),
      endTime: 0,
      paused: false,
      danger: Boolean(entry.danger),
      dangerAccepted: Boolean(entry.dangerAccepted),
    };
    this.data.downloads.unshift(record);
    if (this.data.downloads.length > 200) this.data.downloads.length = 200;
    this.downloadsVersion += 1;
    this.save();
    return record;
  }

  updateDownload(id, patch) {
    const item = this.data.downloads.find((entry) => entry.id === id);
    if (!item) return null;
    Object.assign(item, patch);
    this.downloadsVersion += 1;
    // Progress events arrive continuously; persist them at most every couple
    // of seconds (final states still write immediately) so a long download
    // does not rewrite the entire profile dozens of times per second.
    const progressing = Boolean(patch && patch.state === 'progressing');
    if (progressing) {
      const now = Date.now();
      if (this._lastDownloadProgressSave && now - this._lastDownloadProgressSave < 2000) return item;
      this._lastDownloadProgressSave = now;
    } else {
      this._lastDownloadProgressSave = 0;
    }
    this.save();
    return item;
  }

  removeDownload(id) {
    const before = this.data.downloads.length;
    this.data.downloads = this.data.downloads.filter((item) => item.id !== id);
    if (this.data.downloads.length !== before) this.downloadsVersion += 1;
    this.save();
  }

  clearDownloads() {
    const before = this.data.downloads.length;
    this.data.downloads = this.data.downloads.filter((item) => item.state === 'progressing');
    if (this.data.downloads.length !== before) this.downloadsVersion += 1;
    this.save();
  }

  // ---------- Favicons ----------
  setFavicons(entries) {
    let changed = false;
    for (const [host, dataUrl] of Object.entries(entries || {})) {
      const key = String(host || '').toLowerCase();
      if (!/^[a-z0-9.-]+$/.test(key)) continue;
      if (typeof dataUrl !== 'string' || !/^data:image\//i.test(dataUrl) || dataUrl.length > 32000) continue;
      const existing = this.data.favicons[key];
      if (existing && existing.data === dataUrl) continue;
      this.data.favicons[key] = { data: dataUrl, time: Date.now() };
      changed = true;
    }
    if (!changed) return false;
    this.bumpFavicons();
    // Keep the cache bounded: drop the oldest entries beyond 250.
    const entriesList = Object.entries(this.data.favicons);
    if (entriesList.length > 250) {
      entriesList.sort((a, b) => (a[1].time || 0) - (b[1].time || 0));
      for (const [oldKey] of entriesList.slice(0, entriesList.length - 250)) delete this.data.favicons[oldKey];
    }
    this.save();
    return true;
  }

  setFavicon(host, dataUrl) {
    return this.setFavicons({ [String(host || '').toLowerCase()]: dataUrl });
  }

  faviconMap() {
    const result = {};
    for (const [host, entry] of Object.entries(this.data.favicons || {})) {
      if (entry && typeof entry.data === 'string') result[host] = entry.data;
    }
    return result;
  }

  // ---------- Per-origin zoom ----------
  getZoom(origin) {
    const value = Number(this.data.zoomLevels[origin]);
    return Number.isFinite(value) && value >= 0.25 && value <= 5 ? value : 1;
  }

  setZoom(origin, factor) {
    if (typeof origin !== 'string' || !/^(https?|file):/i.test(origin)) return;
    const value = Math.round(Number(factor) * 100) / 100;
    if (!Number.isFinite(value)) return;
    if (Math.abs(value - 1) < 0.001) delete this.data.zoomLevels[origin];
    else {
      this.data.zoomLevels[origin] = Math.max(0.25, Math.min(5, value));
      const keys = Object.keys(this.data.zoomLevels);
      if (keys.length > 300) delete this.data.zoomLevels[keys[0]];
    }
    this.save();
  }

  // ---------- Shortcuts ----------
  addShortcut({ title, url }) {
    const safe = sanitizeUrl(url);
    if (!safe) throw new Error('Invalid shortcut URL');
    const host = (() => {
      try { return new URL(safe).hostname.replace(/^www\./, ''); } catch { return safe; }
    })();
    const shortcut = { title: (title || host).trim(), url: safe };
    const existing = this.data.shortcuts.findIndex((item) => item.url === safe);
    if (existing >= 0) this.data.shortcuts.splice(existing, 1);
    this.data.shortcuts.push(shortcut);
    if (this.data.shortcuts.length > 10) this.data.shortcuts.shift();
    this.save();
    return shortcut;
  }

  removeShortcut(url) {
    this.data.shortcuts = this.data.shortcuts.filter((item) => item.url !== url);
    this.save();
  }

  // ---------- Session ----------
  saveSession(session) {
    this.data.session = {
      tabs: (session.tabs || []).map((tab) => {
        const out = {
          url: normalizeSessionUrl(tab.url),
          title: tab.title || '',
          pinned: Boolean(tab.pinned),
          favicon: typeof tab.favicon === 'string' && tab.favicon.length <= 32000 ? tab.favicon : '',
        };
        if (typeof tab.group === 'string' && /^[\w-]{1,40}$/.test(tab.group)) out.group = tab.group;
        const cleanHistory = (h) => {
          if (!h || !Array.isArray(h.entries) || h.entries.length < 2 || !Number.isInteger(h.index)) return null;
          const entries = h.entries.slice(0, 40).filter((e) => e && typeof e.url === 'string' && e.url && e.url.length <= 4096)
            .map((e) => ({ url: e.url, title: typeof e.title === 'string' ? e.title.slice(0, 300) : '' }));
          return entries.length >= 2 && h.index >= 0 && h.index < h.entries.length
            ? { entries, index: Math.min(h.index, entries.length - 1) } : null;
        };
        const clean = cleanHistory(tab.history);
        if (clean) out.history = clean;
        // Split pairing rides on the host entry (see persistSessionNow).
        const sp = tab.splitPartner;
        if (sp && typeof sp.url === 'string' && sp.url) {
          const spUrl = normalizeSessionUrl(sp.url);
          if (spUrl) {
            const spOut = { url: spUrl, title: typeof sp.title === 'string' ? sp.title.slice(0, 300) : '' };
            const spHistory = cleanHistory(sp.history);
            if (spHistory) spOut.history = spHistory;
            out.splitPartner = spOut;
          }
        }
        return out;
      }).filter((tab) => tab.url),
      activeIndex: Number.isInteger(session.activeIndex) ? session.activeIndex : 0,
      closed: (session.closed || []).slice(0, 25),
      groups: (Array.isArray(session.groups) ? session.groups : []).slice(0, 24)
        .filter((group) => group && typeof group.key === 'string' && /^[\w-]{1,40}$/.test(group.key))
        .map((group) => ({
          key: group.key,
          title: typeof group.title === 'string' ? group.title.slice(0, 60) : '',
          color: typeof group.color === 'string' ? group.color.slice(0, 16) : 'grey',
          collapsed: Boolean(group.collapsed),
        })),
    };
    this.save();
  }

  snapshot() {
    return {
      settings: { ...this.data.settings },
      bookmarks: [...this.data.bookmarks],
      readingList: [...(this.data.readingList || [])],
      history: [...this.data.history],
      downloads: [...this.data.downloads],
      extensions: [...this.data.extensions],
      shortcuts: [...this.data.shortcuts],
      favicons: this.faviconMap(),
      zoomLevels: { ...this.data.zoomLevels },
      ai: { ...this.data.ai },
      account: this.data.account ? { ...this.data.account } : null,
    };
  }

  setAccount(account) {
    this.data.account = require('./google-account').sanitizeAccount(account);
    this.save();
    return this.data.account;
  }

  // ---------- Extensions (sync-aware) ----------
  upsertExtension(entry) {
    if (!entry || typeof entry.id !== 'string') return null;
    const stamp = stampTime();
    const record = {
      ...(entry || {}),
      updatedAt: Number.isFinite(Number(entry.updatedAt)) && Number(entry.updatedAt) > 0 ? Number(entry.updatedAt) : stamp,
    };
    const index = this.data.extensions.findIndex((ext) => ext.id === record.id);
    if (index >= 0) this.data.extensions[index] = { ...this.data.extensions[index], ...record };
    else this.data.extensions.push(record);
    if (!this.data.syncTombstones) this.data.syncTombstones = defaultSyncTombstones();
    delete this.data.syncTombstones.extensions[record.id];
    this.save();
    return index >= 0 ? this.data.extensions[index] : record;
  }

  removeExtension(id) {
    const found = this.data.extensions.find((ext) => ext.id === id);
    if (!found) return null;
    this.data.extensions = this.data.extensions.filter((ext) => ext.id !== id);
    if (!this.data.syncTombstones) this.data.syncTombstones = defaultSyncTombstones();
    this.data.syncTombstones.extensions[id] = stampTime();
    this.save();
    return found;
  }

  setExtensionEnabled(id, enabled) {
    const ext = this.data.extensions.find((item) => item.id === id);
    if (!ext) return null;
    ext.enabled = Boolean(enabled);
    ext.updatedAt = stampTime();
    this.save();
    return ext;
  }

  updateAiConfig(patch) {
    this.data.ai = require('./ai-service').sanitizeConfig({ ...this.data.ai, ...(patch || {}) });
    this.save();
    return this.data.ai;
  }
}

function normalizeSessionUrl(url) {
  const value = String(url || '');
  if (/^rattle:\/\/(newtab|unknown)/i.test(value)) return 'rattle://newtab/';
  return sanitizeUrl(value);
}

module.exports = { Store, DEFAULT_SETTINGS, defaultState, makeId, stampTime, sanitizeAutofillProfile };
