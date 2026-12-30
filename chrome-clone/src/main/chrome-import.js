'use strict';

// One-way import of bookmarks and user-installed extensions from an installed
// Google Chrome profile into Rattle Chrome. Rattle Chrome then syncs those
// records through the account-scoped shared sync folder.
//
// - Bookmarks come from AccountBookmarks (the signed-in/synced bookmark store
//   Chrome uses) merged with the local Bookmarks file.
// - Extensions come from Chrome's Secure Preferences (store-installed and
//   unpacked entries only; built-in component extensions are skipped), and
//   their folders are copied into <userData>/extensions/<id>/.
// - Existing Rattle bookmarks/extensions and sync tombstones are respected, so
//   re-running the import only adds new Chrome items.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const extensionFiles = require('./extension-files');
const { createLruCache } = require('./lru-cache');
const chromeSnapshot = require('./chrome-snapshot');

const ROOT_LABELS = {
  bookmark_bar: 'Bookmarks bar',
  other: 'Other bookmarks',
  synced: 'Mobile bookmarks',
};

function defaultChromeUserDataDir() {
  if (process.env.RATTLE_CHROME_DATA_DIR) return process.env.RATTLE_CHROME_DATA_DIR;
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(local, 'Google', 'Chrome', 'User Data');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome');
  }
  return path.join(os.homedir(), '.config', 'google-chrome');
}

function listChromeProfiles(root = defaultChromeUserDataDir()) {
  if (!root || !fs.existsSync(root)) return [];
  const profiles = [];
  const defaultDir = path.join(root, 'Default');
  if (fs.existsSync(defaultDir)) profiles.push({ name: 'Default', dir: defaultDir });
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return profiles; }
  const numbered = entries
    .filter((entry) => entry.isDirectory() && /^Profile \d+$/.test(entry.name))
    .map((entry) => ({ name: entry.name, number: Number(entry.name.slice('Profile '.length)) }))
    .sort((a, b) => a.number - b.number);
  for (const entry of numbered) profiles.push({ name: entry.name, dir: path.join(root, entry.name) });
  return profiles;
}

function parseChromeTimestamp(value) {
  // Chrome bookmark timestamps are microseconds since 1601-01-01 UTC.
  const raw = String(value == null ? '' : value).trim();
  if (!/^\d+$/.test(raw)) return 0;
  try {
    const microseconds = BigInt(raw);
    const unixMs = microseconds / 1000n - 11644473600000n;
    if (unixMs <= 0n) return 0;
    const ms = Number(unixMs);
    return Number.isFinite(ms) ? ms : 0;
  } catch {
    return 0;
  }
}

const JSON_CACHE_LIMIT = 96;
const jsonParseCache = new Map();

function fileStamp(file) {
  try {
    const stat = fs.statSync(file);
    return `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${stat.ino}`;
  } catch {
    return '';
  }
}

function parseJsonFile(file, knownStamp = null) {
  if (!file) return null;
  const key = path.resolve(file);
  const stamp = knownStamp || fileStamp(key);
  if (!stamp) {
    jsonParseCache.delete(key);
    return null;
  }
  const cached = jsonParseCache.get(key);
  if (cached && cached.stamp === stamp) {
    // Refresh LRU position without rebuilding the parsed object.
    jsonParseCache.delete(key);
    jsonParseCache.set(key, cached);
    return cached.value;
  }
  let value = null;
  try {
    value = JSON.parse(fs.readFileSync(key, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    value = null;
  }
  jsonParseCache.delete(key);
  jsonParseCache.set(key, { stamp, value });
  if (jsonParseCache.size > JSON_CACHE_LIMIT) {
    jsonParseCache.delete(jsonParseCache.keys().next().value);
  }
  return value;
}

function collectBookmarkNode(node, folder, out) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'url') {
    if (typeof node.url === 'string' && node.url) {
      out.push({
        url: node.url,
        title: String(node.name || node.url),
        folder,
        dateAdded: parseChromeTimestamp(node.date_added),
      });
    }
    return;
  }
  if (!Array.isArray(node.children)) return;
  for (const child of node.children) {
    if (!child || typeof child !== 'object') continue;
    if (child.type === 'url') {
      if (typeof child.url === 'string' && child.url) {
        out.push({
          url: child.url,
          title: String(child.name || child.url),
          folder,
          dateAdded: parseChromeTimestamp(child.date_added),
        });
      }
    } else if (child.type === 'folder') {
      const name = String(child.name || 'Folder');
      collectBookmarkNode(child, `${folder}/${name}`, out);
    } else if (Array.isArray(child.children)) {
      collectBookmarkNode(child, folder, out);
    }
  }
}

function readBookmarksData(parsed) {
  if (!parsed || !parsed.roots || typeof parsed.roots !== 'object') return [];
  const out = [];
  const keys = ['bookmark_bar', 'other', 'synced', ...Object.keys(parsed.roots).filter((key) => !['bookmark_bar', 'other', 'synced'].includes(key))];
  for (const key of keys) {
    const root = parsed.roots[key];
    if (!root || typeof root !== 'object') continue;
    const label = ROOT_LABELS[key] || String(root.name || key);
    collectBookmarkNode(root, label, out);
  }
  return out;
}

function readBookmarksFile(file) {
  return readBookmarksData(parseJsonFile(file));
}

// Read a profile JSON file through a snapshot copy so the live Chrome file
// is never opened (and a half-rewritten file cannot tear the read).
function readProfileJsonSnapshot(profileDir, fileName) {
  const snapshot = chromeSnapshot.snapshotProfileFile(profileDir, fileName);
  if (!snapshot) return null;
  try {
    return parseJsonFile(snapshot.file);
  } finally {
    chromeSnapshot.removeSnapshot(snapshot);
  }
}

function collectChromeBookmarks(profileDir) {
  const byUrl = new Map();
  const local = readBookmarksData(readProfileJsonSnapshot(profileDir, 'Bookmarks'));
  for (const entry of local) if (entry.url && !byUrl.has(entry.url)) byUrl.set(entry.url, entry);
  // Chrome's signed-in account bookmarks are stored separately; prefer them
  // for duplicate URLs because that is the synced bookmark set.
  const account = readBookmarksData(readProfileJsonSnapshot(profileDir, 'AccountBookmarks'));
  for (const entry of account) if (entry.url) byUrl.set(entry.url, entry);
  return [...byUrl.values()];
}

// ---------- History / reading list / preferences / passwords ----------
// All collectors below read snapshot copies only; the installed Chrome
// profile is never opened writable or modified.

const CHROME_EPOCH_OFFSET_MS = 11644473600000n;

function chromeTimeToMs(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!/^\d+$/.test(raw)) return 0;
  try {
    const ms = BigInt(raw) / 1000n - CHROME_EPOCH_OFFSET_MS;
    return ms > 0n ? Number(ms) : 0;
  } catch {
    return 0;
  }
}

function collectChromeHistory(profileDir, { limit = 20000 } = {}) {
  const snapshot = chromeSnapshot.snapshotProfileFile(profileDir, 'History');
  if (!snapshot) return [];
  try {
    return chromeSnapshot.withReadonlySqlite(snapshot.file, (db) => {
      // CAST to TEXT: WebKit microsecond timestamps exceed Number.MAX_SAFE_INTEGER
      // and node:sqlite refuses to materialize them as JS numbers.
      const rows = db.prepare(
        'SELECT url, title, visit_count, CAST(last_visit_time AS TEXT) AS lvt FROM urls WHERE last_visit_time > 0 ORDER BY last_visit_time DESC LIMIT ?'
      ).all(limit);
      const out = [];
      for (const row of rows) {
        const url = String((row && row.url) || '');
        if (!url || url.length > 4096) continue;
        out.push({
          url,
          title: String(row.title || url).slice(0, 500),
          visitCount: Math.max(1, Number(row.visit_count) || 1),
          lastVisitTime: chromeTimeToMs(row.lvt),
        });
      }
      return out;
    });
  } finally {
    chromeSnapshot.removeSnapshot(snapshot);
  }
}

// Chrome's desktop reading list has no stable local file format across
// versions (entries may live only in the account-synced data). We import
// what a local Bookmarks file exposes under a reading_list root and report
// zero honestly when the profile stores none locally.
function collectChromeReadingList(profileDir) {
  const out = [];
  for (const fileName of ['Bookmarks', 'AccountBookmarks']) {
    const parsed = readProfileJsonSnapshot(profileDir, fileName);
    const node = parsed && parsed.roots && parsed.roots.reading_list;
    if (node && Array.isArray(node.children)) {
      for (const child of node.children) {
        if (child && child.type === 'url' && child.url) {
          out.push({ url: String(child.url), title: String(child.name || child.url) });
        }
      }
    }
  }
  return out;
}

const SEARCH_ENGINE_HOSTS = [
  ['google', /google\./i],
  ['bing', /bing\.com/i],
  ['duckduckgo', /duckduckgo\.com/i],
  ['yahoo', /search\.yahoo\./i],
  ['ecosia', /ecosia\.org/i],
  ['brave', /search\.brave\.com/i],
];

// Map a subset of Chrome Preferences onto Rattle settings. Unknown or
// unmappable values are reported as skipped, never guessed.
function mapChromePreferences(prefs) {
  const patch = {};
  const applied = [];
  const skipped = [];
  if (!prefs || typeof prefs !== 'object') return { patch, applied, skipped };
  if (typeof prefs.homepage === 'string' && prefs.homepage.trim() && prefs.homepage_is_newtabpage !== true) {
    patch.homepage = prefs.homepage.trim();
    applied.push('homepage');
  }
  const template = String((prefs.default_search_provider_data || {}).template_url || '');
  if (template) {
    const hit = SEARCH_ENGINE_HOSTS.find(([, re]) => re.test(template));
    if (hit) { patch.searchEngine = hit[0]; applied.push('search engine'); }
    else skipped.push('search engine (custom provider not supported here)');
  }
  const restore = prefs.session && prefs.session.restore_on_startup;
  if (restore === 4) { patch.startup = 'continue'; applied.push('startup (restore previous session)'); }
  else if (restore === 5) {
    const urls = (Array.isArray(prefs.session.startup_urls) ? prefs.session.startup_urls : [])
      .map((u) => String(u || '').trim()).filter(Boolean).slice(0, 20);
    if (urls.length) { patch.startup = 'pages'; patch.startupPages = urls; applied.push('startup (specific pages)'); }
    else skipped.push('startup pages (none listed)');
  } else if (restore === 1) {
    skipped.push('startup (Chrome opens a new tab; matches Rattle default)');
  }
  if (prefs.browser && typeof prefs.browser.show_home_button === 'boolean') {
    patch.showHomeButton = prefs.browser.show_home_button;
    applied.push('home button visibility');
  }
  return { patch, applied, skipped };
}

function collectChromePreferences(profileDir) {
  return mapChromePreferences(readProfileJsonSnapshot(profileDir, 'Preferences'));
}

// ----- Passwords (explicit-consent only; Windows DPAPI + AES-256-GCM) -----
// Chrome v10/v11 password values are AES-GCM encrypted under a per-install
// key that Local State stores DPAPI-encrypted for the current Windows user.
// Decryption runs locally in the user's own context via PowerShell's
// ProtectedData; the key and plaintext exist only in this process's memory
// and are handed straight to the vault — never logged, never returned in
// import results. Chrome's newer app-bound (v20) values cannot be decrypted
// outside Chrome's privileged path and are counted as skipped.

function dpapiUnprotect(encryptedB64) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      reject(new Error('Password import is only supported on Windows (DPAPI).'));
      return;
    }
    const script = [
      "$ErrorActionPreference='Stop'",
      'Add-Type -AssemblyName System.Security',
      "$b64=[Console]::In.ReadToEnd().Trim()",
      '$bytes=[Convert]::FromBase64String($b64)',
      "[Console]::Out.Write([Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,'CurrentUser')))",
    ].join('; ');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 20000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) { reject(new Error(`DPAPI decryption failed: ${String(error.message || error).slice(0, 200)}`)); return; }
        try { resolve(Buffer.from(String(stdout).trim(), 'base64')); }
        catch { reject(new Error('DPAPI decryption returned malformed data.')); }
      }
    ).stdin.end(encryptedB64);
  });
}

function decryptChromePasswordValue(value, key) {
  if (!value || !value.length) return null;
  const prefix = value.subarray(0, 3).toString('utf8');
  if (prefix === 'v20') return null; // app-bound: needs Chrome itself
  if (prefix === 'v10' || prefix === 'v11') {
    if (!key || key.length !== 32 || value.length <= 3 + 12 + 16) return null;
    try {
      const nonce = value.subarray(3, 15);
      const tag = value.subarray(value.length - 16);
      const data = value.subarray(15, value.length - 16);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    } catch {
      return null;
    }
  }
  // Very old plaintext values.
  const text = value.toString('utf8');
  return /^[^\x00-\x08\x0e-\x1f]+$/.test(text) ? text : null;
}

async function collectChromePasswords(profileDir, chromeDataDir = defaultChromeUserDataDir(), { unprotect = dpapiUnprotect } = {}) {
  const result = { entries: [], appBoundSkipped: 0, totalRows: 0 };
  const localState = readProfileJsonSnapshot(chromeDataDir, 'Local State');
  const encryptedKey = localState && localState.os_crypt && localState.os_crypt.encrypted_key;
  if (!encryptedKey) throw new Error('Chrome Local State has no os_crypt key; password import unavailable.');
  const decoded = Buffer.from(String(encryptedKey), 'base64');
  const payload = decoded.subarray(0, 5).toString('utf8') === 'DPAPI' ? decoded.subarray(5) : decoded;
  const key = await unprotect(payload.toString('base64'));
  try {
    const snapshot = chromeSnapshot.snapshotProfileFile(profileDir, 'Login Data');
    if (!snapshot) return result;
    try {
      const rows = chromeSnapshot.withReadonlySqlite(snapshot.file, (db) =>
        db.prepare('SELECT origin_url, username_value, password_value FROM logins').all());
      for (const row of rows) {
        result.totalRows += 1;
        const passwordValue = row.password_value;
        const buf = Buffer.isBuffer(passwordValue) ? passwordValue : Buffer.from(passwordValue || []);
        if (buf.subarray(0, 3).toString('utf8') === 'v20') { result.appBoundSkipped += 1; continue; }
        const password = decryptChromePasswordValue(buf, key);
        const username = String(row.username_value || '');
        if (!password) continue;
        result.entries.push({ origin: String(row.origin_url || ''), username, password });
      }
      return result;
    } finally {
      chromeSnapshot.removeSnapshot(snapshot);
    }
  } finally {
    if (key && key.fill) try { key.fill(0); } catch { /* best effort */ }
  }
}

// Best-effort copy of a Chrome extension's Local Extension Settings
// LevelDB (chrome.storage.local/sync backing store) into Rattle's userData,
// using the same folder layout Electron/Chromium uses, so an imported
// extension keeps its settings state 1-1. The source is only read. Live
// LevelDB copies exclude the LOCK file (a stale lock would block the open
// in Rattle); a torn snapshot is detected by Chromium on open and still
// yields the last consistent MANIFEST state.
function copyExtensionSettingsDir(srcSettingsDir, destSettingsDir) {
  if (!srcSettingsDir || !destSettingsDir) return false;
  if (!fs.existsSync(srcSettingsDir)) return false;
  fs.rmSync(destSettingsDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(destSettingsDir), { recursive: true });
  fs.cpSync(srcSettingsDir, destSettingsDir, {
    recursive: true,
    filter: (source) => {
      const base = path.basename(source);
      return base !== 'LOCK' && base !== 'LOG.old';
    },
  });
  return true;
}

function resolveExtensionSourceDir(profileDir, setting) {
  const raw = String((setting && setting.path) || '').trim();
  if (!raw) return null;
  if (path.isAbsolute(raw)) return raw;
  return path.resolve(profileDir, 'Extensions', raw);
}

// Chrome normally has only a few profiles; cap retained extension lists so
// imported profile data cannot grow without bound during long sync sessions.
const EXTENSION_RESULT_CACHE_LIMIT = 32;
const extensionResultCache = createLruCache(EXTENSION_RESULT_CACHE_LIMIT);

function readChromeExtensionsForProfile(profileDir, profileName = 'Default') {
  const secureFile = path.join(profileDir, 'Secure Preferences');
  const prefsFile = path.join(profileDir, 'Preferences');
  const cacheKey = `${profileDir}|${profileName}`;
  // One stat is enough in the common case (Secure Preferences exists and is
  // valid); only fall back to Preferences' stamp when that file is absent or
  // unreadable.
  const secureStamp = fileStamp(secureFile);
  let prefs = secureStamp ? parseJsonFile(secureFile, secureStamp) : null;
  let prefsStamp = '';
  if (!prefs) {
    prefsStamp = fileStamp(prefsFile);
    prefs = prefsStamp ? parseJsonFile(prefsFile, prefsStamp) : null;
  }
  const stamp = `${secureStamp}|${prefsStamp}`;
  const cached = extensionResultCache.get(cacheKey);
  if (cached && cached.stamp === stamp) return cached.entries.map((entry) => ({ ...entry }));
  const settings = prefs && prefs.extensions && prefs.extensions.settings;
  if (!settings || typeof settings !== 'object') {
    // Do not cache a miss when both files were absent/unreadable (for example
    // reading mid-write): Preferences may appear before Secure Preferences
    // changes, and a cached miss would hide extensions until then.
    if (prefs) extensionResultCache.set(cacheKey, { stamp, entries: [] });
    return [];
  }
  const out = [];
  for (const [id, setting] of Object.entries(settings)) {
    if (!/^[a-p]{32}$/.test(id) || !setting || typeof setting !== 'object') continue;
    const location = Number(setting.location);
    // Chrome Manifest::Location: 1 = INTERNAL (Web Store/user-installed),
    // 4 = UNPACKED. Skip built-in COMPONENT (5) and EXTERNAL_COMPONENT (10).
    if (location !== 1 && location !== 4) continue;
    const sourceDir = resolveExtensionSourceDir(profileDir, setting);
    if (!sourceDir) continue;
    const manifest = parseJsonFile(path.join(sourceDir, 'manifest.json'));
    if (!manifest) continue;
    // Chrome stores the localized manifest (resolved __MSG_* names) in
    // Secure Preferences; prefer that over the raw manifest.json placeholders.
    const cachedManifest = setting.manifest && typeof setting.manifest === 'object' ? setting.manifest : {};
    const disabled = Number(setting.state) === 0
      || (Array.isArray(setting.disable_reasons) && setting.disable_reasons.length > 0);
    out.push({
      id,
      name: String(cachedManifest.name || manifest.name || id),
      version: String(cachedManifest.version || manifest.version || ''),
      description: String(cachedManifest.description || manifest.description || '').slice(0, 500),
      enabled: !disabled,
      source: location === 4 ? 'unpacked' : 'store',
      sourceDir,
      settingsDir: path.join(profileDir, 'Local Extension Settings', id),
      profile: profileName,
    });
  }
  extensionResultCache.set(cacheKey, { stamp, entries: out });
  return out.map((entry) => ({ ...entry }));
}

function readChromeExtensions(profileDirs) {
  const byId = new Map();
  for (const profile of profileDirs) {
    for (const entry of readChromeExtensionsForProfile(profile.dir, profile.name)) {
      if (!byId.has(entry.id)) byId.set(entry.id, entry);
    }
  }
  return [...byId.values()];
}

async function importFromChrome({
  store,
  userDataDir,
  chromeDataDir = defaultChromeUserDataDir(),
  profiles = null,
  loadExtension = async () => null,
  now = Date.now(),
  // Category switches. Defaults preserve the historical behaviour
  // (bookmarks + extensions); passwords stay OFF unless both requested
  // and explicitly consented to.
  include = {},
  passwordConsent = false,
  deliverPasswords = null,
  applySettings = null,
} = {}) {
  if (!store) throw new Error('Chrome import requires the profile store.');
  if (!userDataDir) throw new Error('Chrome import requires the app userData directory.');
  const want = Object.assign(
    { bookmarks: true, history: true, readingList: true, preferences: true, extensions: true, passwords: false },
    include || {}
  );
  const warnings = [];
  const profileList = Array.isArray(profiles) ? profiles : listChromeProfiles(chromeDataDir);
  const summary = {
    profiles: profileList.map((profile) => profile.name),
    bookmarksAdded: 0,
    bookmarkEntries: [],
    historyAdded: 0,
    historyUpdated: 0,
    historyEntries: [],
    readingListAdded: 0,
    preferencesApplied: [],
    preferencesSkipped: [],
    extensionsAdded: 0,
    extensionsSkipped: 0,
    extensionsSettingsCopied: 0,
    passwordsDelivered: 0,
    passwordsSkipped: 0,
    passwordsNote: '',
    warnings,
  };
  if (profileList.length === 0) return summary;

  if (want.bookmarks) {
    const bookmarks = [];
    for (const profile of profileList) {
      for (const entry of collectChromeBookmarks(profile.dir)) bookmarks.push(entry);
    }
    summary.bookmarkEntries = bookmarks;
    summary.bookmarksAdded = store.importBookmarks(bookmarks);
  }

  if (want.history && typeof store.importHistory === 'function') {
    const entries = [];
    for (const profile of profileList) {
      try { entries.push(...collectChromeHistory(profile.dir)); }
      catch (error) { warnings.push(`Chrome history could not be read: ${error.message}`); }
    }
    const merged = store.importHistory(entries);
    summary.historyAdded = merged.added;
    summary.historyUpdated = merged.updated;
    summary.historyEntries = merged.entries;
  }

  if (want.readingList) {
    for (const profile of profileList) {
      let entries = [];
      try { entries = collectChromeReadingList(profile.dir); }
      catch (error) { warnings.push(`Chrome reading list could not be read: ${error.message}`); continue; }
      for (const entry of entries) {
        try { store.addReadingListItem(entry); summary.readingListAdded += 1; }
        catch { /* invalid/duplicate entries are skipped quietly */ }
      }
    }
  }

  if (want.preferences) {
    for (const profile of profileList) {
      try {
        const mapped = collectChromePreferences(profile.dir);
        summary.preferencesApplied.push(...mapped.applied);
        summary.preferencesSkipped.push(...mapped.skipped);
        if (applySettings && Object.keys(mapped.patch).length) applySettings(mapped.patch);
      } catch (error) {
        warnings.push(`Chrome preferences could not be read: ${error.message}`);
      }
    }
  }

  if (want.passwords) {
    if (passwordConsent !== true || typeof deliverPasswords !== 'function') {
      summary.passwordsNote = 'Passwords were not imported: explicit consent in the import dialog is required.';
    } else {
      for (const profile of profileList) {
        try {
          const collected = await collectChromePasswords(profile.dir, chromeDataDir);
          summary.passwordsSkipped += collected.appBoundSkipped;
          if (collected.entries.length) {
            deliverPasswords(collected.entries);
            summary.passwordsDelivered += collected.entries.length;
          }
          if (collected.appBoundSkipped) {
            warnings.push(`${collected.appBoundSkipped} password(s) use Chrome app-bound encryption and cannot be migrated outside Chrome; export them from Chrome Password Manager instead.`);
          }
        } catch (error) {
          warnings.push(`Chrome passwords could not be imported: ${error.message}`);
        }
      }
    }
  }

  if (!want.extensions) return summary;
  const extensionEntries = readChromeExtensions(profileList);
  const tombstones = (store.data.syncTombstones && store.data.syncTombstones.extensions) || {};
  // This is the explicit, user-requested one-shot import (Settings ->
  // Import from Chrome), so a Chrome-present extension the user asks to
  // import again must win over a stale sync tombstone. Without this, one
  // bad sync pass that tombstoned every extension (and deleted its folder)
  // blocked re-import forever. Background sync (chrome-sync) still respects
  // tombstones, so extensions deliberately removed in Rattle are not
  // resurrected by sync.
  let tombstonesCleared = 0;
  for (const ext of extensionEntries) {
    if (tombstones[ext.id]) { delete tombstones[ext.id]; tombstonesCleared += 1; }
  }
  if (tombstonesCleared && store && typeof store.save === 'function') {
    try { store.save(); } catch { /* in-memory clear still applies */ }
  }
  const extensionsRoot = path.join(userDataDir, 'extensions');
  let extensionsAdded = 0;
  let extensionsSkipped = 0;
  let extensionsSettingsCopied = 0;

  for (const ext of extensionEntries) {
    const existing = (store.data.extensions || []).find((item) => item.id === ext.id);
    if (existing || tombstones[ext.id]) {
      extensionsSkipped += 1;
      continue;
    }
    const destDir = path.join(extensionsRoot, ext.id);
    try {
      extensionFiles.replaceDirFromSource(ext.sourceDir, destDir);
    } catch (error) {
      warnings.push(`Chrome extension ${ext.name} could not be copied: ${error.message}`);
      continue;
    }
    // Copy the extension's storage state before loading it so it starts
    // with its Chrome settings instead of a blank slate. Best-effort: a
    // settings-copy failure (e.g. Chrome holds a transient lock) must not
    // block the code import.
    try {
      if (copyExtensionSettingsDir(ext.settingsDir, path.join(userDataDir, 'Local Extension Settings', ext.id))) {
        extensionsSettingsCopied += 1;
      }
    } catch (error) {
      warnings.push(`Chrome extension ${ext.name} settings could not be copied: ${error.message}`);
    }
    let enabled = ext.enabled;
    let runtimeId = '';
    let loadError = '';
    if (enabled) {
      try {
        const loaded = await loadExtension(destDir, ext.id, '');
        if (loaded && loaded.id) runtimeId = String(loaded.id);
      } catch (error) {
        // Keep the files and metadata so other devices can sync them, but do
        // not claim the extension is running here if Electron rejected it.
        enabled = false;
        loadError = error && error.message ? error.message : String(error);
        warnings.push(`Chrome extension ${ext.name} was imported for sync but could not load here: ${loadError}`);
      }
    }
    store.upsertExtension({
      id: ext.id,
      runtimeId,
      name: ext.name,
      version: ext.version,
      description: ext.description,
      path: destDir,
      enabled,
      loadedAt: enabled ? now : 0,
      updatedAt: now,
      source: ext.source,
      importedFromChrome: true,
      ...(loadError ? { loadError: String(loadError).slice(0, 300) } : {}),
    });
    extensionsAdded += 1;
  }
  summary.extensionsAdded = extensionsAdded;
  summary.extensionsSkipped = extensionsSkipped;
  summary.extensionsSettingsCopied = extensionsSettingsCopied;
  return summary;
}

module.exports = {
  defaultChromeUserDataDir,
  listChromeProfiles,
  parseJsonFile,
  parseChromeTimestamp,
  readBookmarksFile,
  readBookmarksData,
  collectChromeBookmarks,
  collectChromeHistory,
  collectChromeReadingList,
  mapChromePreferences,
  collectChromePreferences,
  collectChromePasswords,
  decryptChromePasswordValue,
  dpapiUnprotect,
  readChromeExtensionsForProfile,
  readChromeExtensions,
  importFromChrome,
};
