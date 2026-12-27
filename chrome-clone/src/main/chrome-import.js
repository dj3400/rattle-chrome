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
const extensionFiles = require('./extension-files');
const { createLruCache } = require('./lru-cache');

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

function collectChromeBookmarks(profileDir) {
  const byUrl = new Map();
  const local = readBookmarksFile(path.join(profileDir, 'Bookmarks'));
  for (const entry of local) if (entry.url && !byUrl.has(entry.url)) byUrl.set(entry.url, entry);
  // Chrome's signed-in account bookmarks are stored separately; prefer them
  // for duplicate URLs because that is the synced bookmark set.
  const account = readBookmarksFile(path.join(profileDir, 'AccountBookmarks'));
  for (const entry of account) if (entry.url) byUrl.set(entry.url, entry);
  return [...byUrl.values()];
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
} = {}) {
  if (!store) throw new Error('Chrome import requires the profile store.');
  if (!userDataDir) throw new Error('Chrome import requires the app userData directory.');
  const warnings = [];
  const profileList = Array.isArray(profiles) ? profiles : listChromeProfiles(chromeDataDir);
  if (profileList.length === 0) {
    return { profiles: [], bookmarksAdded: 0, extensionsAdded: 0, extensionsSkipped: 0, warnings };
  }

  const bookmarks = [];
  for (const profile of profileList) {
    for (const entry of collectChromeBookmarks(profile.dir)) bookmarks.push(entry);
  }
  const bookmarksAdded = store.importBookmarks(bookmarks);

  const extensionEntries = readChromeExtensions(profileList);
  const tombstones = (store.data.syncTombstones && store.data.syncTombstones.extensions) || {};
  const extensionsRoot = path.join(userDataDir, 'extensions');
  let extensionsAdded = 0;
  let extensionsSkipped = 0;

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

  return {
    profiles: profileList.map((profile) => profile.name),
    bookmarksAdded,
    extensionsAdded,
    extensionsSkipped,
    warnings,
  };
}

module.exports = {
  defaultChromeUserDataDir,
  listChromeProfiles,
  parseJsonFile,
  parseChromeTimestamp,
  readBookmarksFile,
  readBookmarksData,
  collectChromeBookmarks,
  readChromeExtensionsForProfile,
  readChromeExtensions,
  importFromChrome,
};
