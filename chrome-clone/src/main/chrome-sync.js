'use strict';

// Live two-way synchronization with the locally installed Google Chrome
// profile.
//
// Chrome -> Rattle:
//   - bookmark additions, edits, folder moves and deletions are mirrored into
//     the Rattle profile automatically (poller in main.js);
//   - extension installs, removals, enable/disable toggles, metadata updates
//     and version folder replacement are mirrored and applied to Electron's
//     extension runtime.
//
// Rattle -> Chrome:
//   - bookmark changes are written back to Chrome's AccountBookmarks (or
//     Bookmarks when not signed in) with a valid Chromium bookmark checksum.
//   - writes are deferred while a Chrome window is open (Chrome keeps its
//     bookmark model in memory and would overwrite the file); the pending
//     change is applied as soon as the Chrome window closes. Extensions
//     installed in Rattle are not injected into Chrome's protected Secure
//     Preferences.
//
// A small state file (<userData>/chrome-sync-state.json) stores the last
// agreed bookmark/extension snapshot for three-way change detection.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const chromeImport = require('./chrome-import');
const extensionFiles = require('./extension-files');
const chromeFavicons = require('./chrome-favicons');

const STATE_VERSION = 1;
const ROOT_KEYS = ['bookmark_bar', 'other', 'synced'];
const ROOT_LABELS = {
  bookmark_bar: 'Bookmarks bar',
  other: 'Other bookmarks',
  synced: 'Mobile bookmarks',
};
const DEFAULT_ROOT_GUIDS = {
  bookmark_bar: '0bc5d13f-2cba-5d74-951f-3f233fe6c908',
  other: '82b081ec-3dd3-529c-8475-ab6c344590dd',
  synced: '4cf2e351-0e85-532b-bb37-df045d8f8d0f',
};

// Stat-keyed JSON cache shared with chrome-import: Chrome's bookmark/prefs
// files are large and re-read on every sync tick even when unchanged. The
// stat stamp makes the cache self-invalidating whenever Chrome writes a file.
function parseJsonFile(file) {
  return chromeImport.parseJsonFile(file);
}

function stateSignature(bookmarks, extensions) {
  const hash = crypto.createHash('md5');
  const bookmarkMap = bookmarks && typeof bookmarks === 'object' ? bookmarks : {};
  const extensionMap = extensions && typeof extensions === 'object' ? extensions : {};
  for (const url of Object.keys(bookmarkMap).sort()) {
    hash.update(url);
    hash.update(JSON.stringify(bookmarkMap[url] || null));
  }
  for (const id of Object.keys(extensionMap).sort()) {
    hash.update(id);
    hash.update(JSON.stringify(extensionMap[id] || null));
  }
  return hash.digest('hex');
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
    fs.renameSync(tmp, file);
  }
}

function toWebkitMicros(ms) {
  const value = BigInt(Math.max(0, Math.floor(Number(ms) || Date.now())));
  return String((value + 11644473600000n) * 1000n);
}

function bookmarkValue(entry) {
  if (!entry) return null;
  return {
    title: String(entry.title || entry.url || ''),
    folder: String(entry.folder || 'Bookmarks bar'),
  };
}

function bookmarkValuesEqual(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.title === b.title && a.folder === b.folder;
}

function bookmarkMapsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const [url, value] of a) {
    if (!bookmarkValuesEqual(value, b.get(url))) return false;
  }
  return true;
}

function bookmarkMapDiffCount(a, b) {
  const keys = new Set([...a.keys(), ...b.keys()]);
  let count = 0;
  for (const url of keys) {
    if (!bookmarkValuesEqual(a.get(url) || null, b.get(url) || null)) count += 1;
  }
  return count;
}

function extensionSignature(entry) {
  return {
    name: String(entry.name || entry.id),
    version: String(entry.version || ''),
    description: String(entry.description || ''),
    enabled: entry.enabled !== false,
    source: String(entry.source || 'store'),
  };
}

function extensionSignaturesEqual(a, b) {
  if (!a || !b) return false;
  return a.name === b.name
    && a.version === b.version
    && a.description === b.description
    && Boolean(a.enabled) === Boolean(b.enabled)
    && a.source === b.source;
}

function readChromeBookmarkFile(profileDir) {
  const accountFile = path.join(profileDir, 'AccountBookmarks');
  const localFile = path.join(profileDir, 'Bookmarks');
  for (const file of [accountFile, localFile]) {
    const data = parseJsonFile(file);
    if (data && data.roots && typeof data.roots === 'object') return { file, data };
  }
  return null;
}

function collectBookmarkMeta(node, rootKey, relative, urls, folders) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'url') {
    if (typeof node.url === 'string' && !urls.has(node.url)) urls.set(node.url, { ...node });
    return;
  }
  const key = `${rootKey}/${relative.join('/')}`;
  if (!folders.has(key)) folders.set(key, { ...node, children: [] });
  for (const child of Array.isArray(node.children) ? node.children : []) {
    if (!child || typeof child !== 'object') continue;
    if (child.type === 'url') {
      if (typeof child.url === 'string' && !urls.has(child.url)) urls.set(child.url, { ...child });
    } else if (child.type === 'folder') {
      collectBookmarkMeta(child, rootKey, [...relative, String(child.name || 'Folder')], urls, folders);
    }
  }
}

function defaultChromeBookmarkData(now) {
  const stamp = toWebkitMicros(now);
  const roots = {};
  let id = 0;
  for (const key of ROOT_KEYS) {
    id += 1;
    roots[key] = {
      children: [],
      date_added: stamp,
      date_last_used: '0',
      date_modified: '0',
      guid: DEFAULT_ROOT_GUIDS[key],
      id: String(id),
      name: ROOT_LABELS[key],
      type: 'folder',
    };
  }
  return { checksum: '', roots, version: 1 };
}

function checksumForRoots(roots, algorithm) {
  const hash = crypto.createHash(algorithm);
  const encode = (node) => {
    hash.update(String(node.id == null ? '' : node.id), 'utf8');
    // Chromium hashes titles as raw UTF-16LE code units.
    hash.update(Buffer.from(String(node.name == null ? '' : node.name), 'utf16le'));
    if (node.type === 'url') {
      hash.update('url', 'utf8');
      hash.update(String(node.url == null ? '' : node.url), 'utf8');
    } else {
      hash.update('folder', 'utf8');
      for (const child of Array.isArray(node.children) ? node.children : []) encode(child);
    }
  };
  for (const key of ROOT_KEYS) if (roots && roots[key]) encode(roots[key]);
  return hash.digest('hex');
}

function parseRattleFolder(folderValue) {
  let folder = String(folderValue || 'Bookmarks bar').trim() || 'Bookmarks bar';
  let rootKey = 'bookmark_bar';
  let rootLabel = 'Bookmarks bar';
  if (/^Other bookmarks(\/|$)/i.test(folder)) {
    rootKey = 'other';
    rootLabel = 'Other bookmarks';
  } else if (/^Mobile bookmarks(\/|$)/i.test(folder)) {
    rootKey = 'synced';
    rootLabel = 'Mobile bookmarks';
  } else if (/^Bookmarks bar(\/|$)/i.test(folder)) {
    rootKey = 'bookmark_bar';
    rootLabel = 'Bookmarks bar';
  } else {
    // A manually entered folder name: nest it under the bookmarks bar.
    folder = `Bookmarks bar/${folder}`;
  }
  const rest = folder.slice(rootLabel.length).replace(/^\/+|\/+$/g, '');
  const segments = rest ? rest.split('/').map((part) => part.trim()).filter(Boolean) : [];
  return { rootKey, segments };
}

function writeChromeBookmarkFile(profileDir, baseData, bookmarks, userDataDir, now = Date.now()) {
  const data = JSON.parse(JSON.stringify(baseData || defaultChromeBookmarkData(now)));
  if (!data.roots) data.roots = defaultChromeBookmarkData(now).roots;
  const urlMeta = new Map();
  const folderMeta = new Map();
  for (const key of ROOT_KEYS) {
    if (data.roots[key]) collectBookmarkMeta(data.roots[key], key, [], urlMeta, folderMeta);
  }
  let maxId = 0;
  const scanIds = (node) => {
    const n = Number(node && node.id);
    if (Number.isFinite(n) && n > maxId) maxId = Math.floor(n);
    for (const child of Array.isArray(node && node.children) ? node.children : []) scanIds(child);
  };
  for (const key of ROOT_KEYS) scanIds(data.roots[key]);

  const roots = {};
  const defaults = defaultChromeBookmarkData(now).roots;
  for (const key of ROOT_KEYS) {
    const baseRoot = data.roots[key] || defaults[key];
    const root = {
      ...baseRoot,
      children: [],
      guid: DEFAULT_ROOT_GUIDS[key],
      name: ROOT_LABELS[key],
      type: 'folder',
    };
    roots[key] = root;
    // Preserve existing folders (including empty ones) as a template.
    const copyFolders = (source, target, relative) => {
      for (const child of Array.isArray(source.children) ? source.children : []) {
        if (!child || child.type !== 'folder') continue;
        const rel = [...relative, String(child.name || 'Folder')];
        const keyPath = `${key}/${rel.join('/')}`;
        const template = folderMeta.get(keyPath) || { ...child };
        const folder = { ...template, children: [], type: 'folder' };
        target.children.push(folder);
        copyFolders(child, folder, rel);
      }
    };
    copyFolders(baseRoot, root, []);
  }

  const getOrCreateFolder = (rootKey, segments, changedFolders) => {
    let parent = roots[rootKey];
    const walked = [];
    for (const segment of segments) {
      let folder = parent.children.find((child) => child.type === 'folder' && child.name === segment);
      if (!folder) {
        const rel = [...walked, segment];
        const template = folderMeta.get(`${rootKey}/${rel.join('/')}`);
        maxId += 1;
        folder = template
          ? { ...template, children: [], type: 'folder' }
          : {
            children: [],
            date_added: toWebkitMicros(now),
            date_last_used: '0',
            date_modified: toWebkitMicros(now),
            guid: crypto.randomUUID(),
            id: String(maxId),
            name: segment,
            type: 'folder',
          };
        folder.children = [];
        folder.type = 'folder';
        folder.name = segment;
        parent.children.push(folder);
        changedFolders.add(parent);
      }
      walked.push(segment);
      parent = folder;
    }
    return parent;
  };

  const changedFolders = new Set();
  const inserted = new Set();
  for (const bookmark of Array.isArray(bookmarks) ? bookmarks : []) {
    if (!bookmark || typeof bookmark.url !== 'string' || inserted.has(bookmark.url)) continue;
    inserted.add(bookmark.url);
    const { rootKey, segments } = parseRattleFolder(bookmark.folder);
    const folder = getOrCreateFolder(rootKey, segments, changedFolders);
    const existing = urlMeta.get(bookmark.url);
    let node;
    if (existing) {
      node = { ...existing };
      delete node.children;
      node.type = 'url';
      node.name = String(bookmark.title || bookmark.url);
      node.url = bookmark.url;
    } else {
      maxId += 1;
      const stampMs = Number(bookmark.dateAdded || bookmark.updatedAt) || now;
      node = {
        date_added: toWebkitMicros(stampMs),
        date_last_used: '0',
        guid: crypto.randomUUID(),
        id: String(maxId),
        name: String(bookmark.title || bookmark.url),
        type: 'url',
        url: bookmark.url,
      };
    }
    folder.children.push(node);
    changedFolders.add(folder);
  }

  const stamp = toWebkitMicros(now);
  for (const folder of changedFolders) folder.date_modified = stamp;
  for (const key of ROOT_KEYS) {
    const before = data.roots[key];
    const after = roots[key];
    const beforeChildren = JSON.stringify((before && before.children) || []);
    const afterChildren = JSON.stringify(after.children || []);
    if (beforeChildren !== afterChildren) after.date_modified = stamp;
  }

  data.roots = { ...data.roots, ...roots };
  data.version = 1;
  data.checksum = checksumForRoots(data.roots, 'md5');
  if (Object.prototype.hasOwnProperty.call(data, 'checksum_sha256')) {
    data.checksum_sha256 = checksumForRoots(data.roots, 'sha256');
  }

  const existingInfo = readChromeBookmarkFile(profileDir);
  const targetFile = existingInfo ? existingInfo.file : path.join(profileDir, 'Bookmarks');
  const backupDir = path.join(userDataDir, 'chrome-sync-backups');
  try {
    if (fs.existsSync(targetFile)) {
      fs.mkdirSync(backupDir, { recursive: true });
      const backup = path.join(backupDir, `${path.basename(targetFile)}.${now}.bak`);
      fs.copyFileSync(targetFile, backup);
      const backups = fs.readdirSync(backupDir)
        .filter((name) => name.startsWith(`${path.basename(targetFile)}.`))
        .sort()
        .reverse();
      for (const old of backups.slice(5)) {
        try { fs.rmSync(path.join(backupDir, old), { force: true }); } catch { /* ignore */ }
      }
    }
  } catch { /* backup is best effort */ }

  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  const tmp = `${targetFile}.rattle-${process.pid}-${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 3), 'utf8');
  try {
    fs.renameSync(tmp, targetFile);
  } catch {
    try { fs.rmSync(targetFile, { force: true }); } catch { /* ignore */ }
    fs.renameSync(tmp, targetFile);
  }
  return targetFile;
}

function applyRattleBookmarks(store, desiredMap, chromeDates, now) {
  let changed = 0;
  const before = new Map((store.data.bookmarks || []).map((b) => [b.url, bookmarkValue(b)]));
  const removals = (store.data.bookmarks || []).filter((b) => !desiredMap.has(b.url));
  for (const item of removals) store.removeBookmark(item.url);
  if (!store.data.syncTombstones) store.data.syncTombstones = { bookmarks: {}, extensions: {} };
  if (!store.data.syncTombstones.bookmarks) store.data.syncTombstones.bookmarks = {};
  const toAdd = [];
  let dirty = false;
  const byUrl = new Map((store.data.bookmarks || []).map((b) => [b.url, b]));
  for (const [url, desired] of desiredMap) {
    delete store.data.syncTombstones.bookmarks[url];
    let existing = byUrl.get(url);
    if (!existing) {
      const dateAdded = chromeDates.get(url) || now;
      toAdd.push({
        url,
        title: desired.title,
        folder: desired.folder,
        dateAdded,
        updatedAt: now,
      });
      continue;
    }
    if (existing.title !== desired.title || existing.folder !== desired.folder) {
      existing.title = desired.title;
      existing.folder = desired.folder;
      existing.updatedAt = now;
      dirty = true;
    }
  }
  if (toAdd.length) store.importBookmarks(toAdd);
  if (dirty) store.bumpCollections();
  if (dirty || toAdd.length) store.save();
  const after = new Map((store.data.bookmarks || []).map((b) => [b.url, bookmarkValue(b)]));
  for (const [url, value] of after) {
    if (!bookmarkValuesEqual(before.get(url), value)) changed += 1;
  }
  for (const url of before.keys()) if (!after.has(url)) changed += 1;
  return changed;
}

function removeLocalExtensionFolder(userDataDir, ext) {
  try {
    if (!ext || !ext.path) return;
    const dest = path.join(userDataDir, 'extensions', ext.id);
    if (path.resolve(ext.path) === path.resolve(dest) || path.resolve(ext.path).startsWith(path.resolve(path.join(userDataDir, 'extensions')) + path.sep)) {
      fs.rmSync(ext.path, { recursive: true, force: true });
    }
  } catch { /* ignore */ }
}

async function copyAndLoadChromeExtension(ext, { store, userDataDir, loadExtension, removeExtension, now, warnings }) {
  const destDir = path.join(userDataDir, 'extensions', ext.id);
  extensionFiles.replaceDirFromSource(ext.sourceDir, destDir);
  let enabled = ext.enabled;
  let runtimeId = '';
  let loadError = '';
  if (enabled) {
    try {
      const loaded = await loadExtension(destDir, ext.id, '');
      if (loaded && loaded.id) runtimeId = String(loaded.id);
    } catch (error) {
      enabled = false;
      loadError = error && error.message ? error.message : String(error);
      warnings.push(`Chrome extension ${ext.name} could not load here: ${loadError}`);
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
    sourceStamp: extensionFiles.sourceDirStamp(ext.sourceDir),
    ...(loadError ? { loadError: String(loadError).slice(0, 300) } : {}),
  });
  return enabled;
}

async function syncChromeExtensions({
  store,
  userDataDir,
  chromeExtensions,
  baseExtensions,
  initial,
  loadExtension,
  removeExtension,
  now,
  warnings,
}) {
  const chromeMap = new Map(chromeExtensions.map((ext) => [ext.id, ext]));
  const snapshot = {};
  for (const ext of chromeExtensions) snapshot[ext.id] = extensionSignature(ext);
  const tombstones = (store.data.syncTombstones && store.data.syncTombstones.extensions) || {};
  let changed = false;
  const failedIds = new Set();

  const updateExistingExtension = async (ext, existing) => {
    const stamp = extensionFiles.sourceDirStamp(ext.sourceDir);
    const healthOk = extensionFiles.verifyExtensionFiles(existing.path);
    // Records written before sourceStamp existed: adopt the stamp when the
    // installed files are healthy instead of recopying/reloading every
    // extension once. Broken installs (stale service worker loader, missing
    // script) are repaired from Chrome immediately.
    const stampChanged = Boolean(existing.sourceStamp && stamp) && existing.sourceStamp !== stamp;
    const needsFiles = Boolean(stampChanged)
      || !healthOk
      || existing.version !== ext.version
      || existing.source !== ext.source
      || !existing.path
      || !fs.existsSync(path.join(existing.path, 'manifest.json'))
      || path.resolve(existing.path) !== path.resolve(path.join(userDataDir, 'extensions', ext.id));
    let runtimeId = String(existing.runtimeId || '');
    try {
      if (needsFiles) {
        if (existing.enabled) await removeExtension(ext.id, runtimeId);
        extensionFiles.replaceDirFromSource(ext.sourceDir, path.join(userDataDir, 'extensions', ext.id));
        existing.path = path.join(userDataDir, 'extensions', ext.id);
        runtimeId = '';
      }
      const wasEnabled = existing.enabled !== false;
      let nowEnabled = ext.enabled;
      let loadError = '';
      if (ext.enabled && (!wasEnabled || needsFiles)) {
        try {
          const loaded = await loadExtension(existing.path, ext.id, runtimeId);
          if (loaded && loaded.id) runtimeId = String(loaded.id);
        } catch (error) {
          nowEnabled = false;
          loadError = error && error.message ? error.message : String(error);
          warnings.push(`Chrome extension ${ext.name} could not load here: ${loadError}`);
        }
      } else if (!ext.enabled && wasEnabled) {
        await removeExtension(ext.id, runtimeId);
      }
      store.upsertExtension({
        ...existing,
        id: ext.id,
        runtimeId,
        name: ext.name,
        version: ext.version,
        description: ext.description,
        source: ext.source,
        enabled: nowEnabled,
        importedFromChrome: true,
        sourceStamp: stamp || existing.sourceStamp,
        updatedAt: now,
        ...(loadError ? { loadError: String(loadError).slice(0, 300) } : {}),
      });
      return needsFiles || !wasEnabled !== !nowEnabled;
    } catch (error) {
      failedIds.add(ext.id);
      warnings.push(`Chrome extension ${ext.name} could not be updated: ${error.message}`);
      return false;
    }
  };

  if (initial) {
    for (const ext of chromeExtensions) {
      const existing = (store.data.extensions || []).find((item) => item.id === ext.id);
      if (existing) {
        if (existing.sourceStamp && existing.sourceStamp === extensionFiles.sourceDirStamp(ext.sourceDir)) continue;
        try {
          if (await updateExistingExtension(ext, existing)) changed = true;
        } catch (error) {
          failedIds.add(ext.id);
          warnings.push(`Chrome extension ${ext.name} could not be checked: ${error.message}`);
        }
        continue;
      }
      if (tombstones[ext.id]) continue;
      try {
        await copyAndLoadChromeExtension(ext, { store, userDataDir, loadExtension, removeExtension, now, warnings });
        changed = true;
      } catch (error) {
        failedIds.add(ext.id);
        warnings.push(`Chrome extension ${ext.name} could not be imported: ${error.message}`);
      }
    }
  } else {
    for (const ext of chromeExtensions) {
      const previous = baseExtensions[ext.id];
      const signature = extensionSignature(ext);
      const existing = (store.data.extensions || []).find((item) => item.id === ext.id);
      const stamp = extensionFiles.sourceDirStamp(ext.sourceDir);
      const filesMayHaveChanged = Boolean(existing && stamp && existing.sourceStamp !== stamp);
      if (previous && extensionSignaturesEqual(previous, signature) && !filesMayHaveChanged) {
        if (existing && !existing.sourceStamp && stamp) {
          try { await updateExistingExtension(ext, existing); } catch { /* non-fatal */ }
        }
        continue;
      }
      if (!existing) {
        if (tombstones[ext.id]) continue;
        try {
          await copyAndLoadChromeExtension(ext, { store, userDataDir, loadExtension, removeExtension, now, warnings });
          changed = true;
        } catch (error) {
          failedIds.add(ext.id);
          warnings.push(`Chrome extension ${ext.name} could not be imported: ${error.message}`);
        }
        continue;
      }
      try {
        if (await updateExistingExtension(ext, existing)) changed = true;
      } catch (error) {
        failedIds.add(ext.id);
        warnings.push(`Chrome extension ${ext.name} could not be updated: ${error.message}`);
      }
    }
    // Safety guard: an empty Chrome extension list while the base snapshot
    // still has extensions almost certainly means the Chrome profile was
    // unreadable at this moment (locked, mid-write, wrong data dir), not
    // that the user removed every extension from Chrome. Deleting then
    // would tombstone every imported extension permanently, so skip the
    // removal pass until Chrome reports a non-empty list again.
    const chromeListUnreadable = chromeExtensions.length === 0
      && Object.keys(baseExtensions || {}).length > 0;
    if (chromeListUnreadable) {
      warnings.push('Chrome extension list was empty; skipped extension removals so imported extensions were not deleted.');
    }
    for (const [id, previous] of Object.entries(baseExtensions || {})) {
      if (chromeListUnreadable) break;
      if (chromeMap.has(id)) continue;
      const existing = (store.data.extensions || []).find((item) => item.id === id);
      if (!existing || !existing.importedFromChrome) continue;
      try {
        await removeExtension(id, String(existing.runtimeId || ''));
        removeLocalExtensionFolder(userDataDir, existing);
        store.removeExtension(id);
        changed = true;
      } catch (error) {
        warnings.push(`Chrome extension ${previous.name || id} could not be removed: ${error.message}`);
      }
    }
  }

  for (const id of failedIds) delete snapshot[id];
  return { changed, snapshot };
}

async function syncChromeProfile({
  store,
  userDataDir,
  chromeDataDir = chromeImport.defaultChromeUserDataDir(),
  loadExtension = async () => null,
  removeExtension = async () => {},
  isChromeRunning = async () => false,
  // Writing Rattle bookmarks back into the installed Chrome profile is
  // OFF unless explicitly enabled by the user (settings.chromeSyncWriteEnabled).
  // Chrome profile files are read-only during sync by default.
  writeToChrome = false,
  now = Date.now(),
} = {}) {
  if (!store) throw new Error('Chrome sync requires the profile store.');
  if (!userDataDir) throw new Error('Chrome sync requires the app userData directory.');
  const warnings = [];
  const profiles = chromeImport.listChromeProfiles(chromeDataDir);
  const result = {
    profiles: profiles.map((profile) => profile.name),
    changed: false,
    bookmarksChanged: 0,
    extensionsChanged: false,
    chromeBookmarksWritten: false,
    chromeWriteDisabled: false,
    pendingChromeWrite: false,
    pendingChromeChanges: 0,
    faviconsChanged: false,
    warnings,
  };
  if (profiles.length === 0) return result;

  const stateFile = path.join(userDataDir, 'chrome-sync-state.json');
  const loadedState = parseJsonFile(stateFile);
  const initial = !loadedState || loadedState.version !== STATE_VERSION;
  const state = initial
    ? { version: STATE_VERSION, updatedAt: now, bookmarks: {}, extensions: {} }
    : loadedState;
  const profile = profiles.find((item) => item.name === 'Default') || profiles[0];

  // ----- Bookmarks -----
  let bookmarkFile = readChromeBookmarkFile(profile.dir);
  let chromeData = bookmarkFile ? bookmarkFile.data : defaultChromeBookmarkData(now);
  const chromeList = bookmarkFile
    ? chromeImport.readBookmarksData(chromeData)
    : [];
  const chromeMap = new Map();
  const chromeDates = new Map();
  for (const entry of chromeList) {
    if (!entry.url) continue;
    chromeMap.set(entry.url, bookmarkValue(entry));
    if (entry.dateAdded) chromeDates.set(entry.url, entry.dateAdded);
  }
  const rattleList = Array.isArray(store.data.bookmarks) ? store.data.bookmarks : [];
  const rattleMap = new Map();
  for (const entry of rattleList) {
    if (!entry || !entry.url) continue;
    rattleMap.set(entry.url, bookmarkValue(entry));
  }

  const baseBookmarks = initial ? null : (state.bookmarks || {});
  const desiredRattle = new Map();
  const desiredChrome = new Map(chromeMap);
  const nextBase = {};

  if (initial) {
    // Initial reconciliation is additive (union): keep every bookmark on both
    // sides. Where a URL exists on both sides with different titles/folders,
    // the Rattle copy wins so local edits made before enabling live sync are
    // preserved.
    for (const [url, value] of chromeMap) {
      desiredRattle.set(url, rattleMap.get(url) || value);
    }
    for (const [url, value] of rattleMap) {
      if (!desiredRattle.has(url)) desiredRattle.set(url, value);
    }
    for (const [url, value] of desiredRattle) desiredChrome.set(url, value);
  } else {
    const urls = new Set([
      ...Object.keys(baseBookmarks || {}),
      ...chromeMap.keys(),
      ...rattleMap.keys(),
    ]);
    for (const url of urls) {
      const base = baseBookmarks[url] || null;
      const chromeValue = chromeMap.get(url) || null;
      const rattleValue = rattleMap.get(url) || null;
      const chromeChanged = !bookmarkValuesEqual(chromeValue, base);
      const rattleChanged = !bookmarkValuesEqual(rattleValue, base);
      if (chromeChanged && !rattleChanged) {
        if (chromeValue) desiredRattle.set(url, chromeValue);
      } else if (rattleChanged) {
        // Rattle changes (and conflicts) win; they are written to Chrome.
        if (rattleValue) desiredRattle.set(url, rattleValue);
        if (rattleValue) desiredChrome.set(url, rattleValue);
        else desiredChrome.delete(url);
      } else if (rattleValue) {
        desiredRattle.set(url, rattleValue);
      } else if (chromeValue) {
        desiredRattle.set(url, chromeValue);
      }
    }
  }

  const bookmarksChanged = applyRattleBookmarks(store, desiredRattle, chromeDates, now);
  result.bookmarksChanged = bookmarksChanged;
  if (bookmarksChanged) result.changed = true;

  // Chrome's bookmark bar keeps a manual order independent of date_added.
  // Record each URL's traversal position so the Rattle bar mirrors Chrome's
  // item order (and writes it back in the same order).
  const orderByUrl = new Map();
  chromeList.forEach((entry, index) => {
    if (!entry || !entry.url || orderByUrl.has(entry.url)) return;
    orderByUrl.set(entry.url, index);
  });
  let orderDirty = false;
  for (const bookmark of store.data.bookmarks || []) {
    if (!bookmark || !bookmark.url) continue;
    const position = orderByUrl.get(bookmark.url);
    if (position === undefined) {
      if (Object.prototype.hasOwnProperty.call(bookmark, 'chromePosition')) {
        delete bookmark.chromePosition;
        orderDirty = true;
      }
    } else if (bookmark.chromePosition !== position) {
      bookmark.chromePosition = position;
      orderDirty = true;
    }
  }
  if (orderDirty) {
    store.bumpCollections();
    store.save();
  }

  const chromeNeedsWrite = !bookmarkMapsEqual(desiredChrome, chromeMap);
  if (chromeNeedsWrite && !writeToChrome) {
    // Read-only mode: never modify the Chrome profile and do not mark the
    // diff pending (that would retry forever). The base below stays at
    // Chrome's state so the diff is recomputed honestly next sync.
    result.chromeWriteDisabled = true;
    result.pendingChromeChanges = bookmarkMapDiffCount(desiredChrome, chromeMap);
  } else if (chromeNeedsWrite) {
    const pendingCount = bookmarkMapDiffCount(desiredChrome, chromeMap);
    let running = false;
    try { running = Boolean(await isChromeRunning()); } catch { running = false; }
    if (running) {
      result.pendingChromeWrite = true;
      result.pendingChromeChanges = pendingCount;
    } else {
      try {
        const writtenFile = writeChromeBookmarkFile(profile.dir, chromeData, store.data.bookmarks, userDataDir, now);
        result.chromeBookmarksWritten = true;
        chromeData = parseJsonFile(writtenFile) || chromeData;
        chromeMap.clear();
        for (const [url, value] of desiredChrome) chromeMap.set(url, value);
      } catch (error) {
        result.pendingChromeWrite = true;
        result.pendingChromeChanges = pendingCount;
        warnings.push(`Could not write Chrome bookmarks (will retry): ${error.message}`);
      }
    }
  }

  if (initial) {
    if (result.chromeBookmarksWritten) {
      for (const [url, value] of desiredRattle) nextBase[url] = value;
    } else if (result.pendingChromeWrite || result.chromeWriteDisabled) {
      // Base stays at Chrome's current state; Rattle-only additions/edits stay
      // pending (or, when write-back is disabled, simply unmirrored).
      for (const [url, value] of chromeMap) nextBase[url] = value;
    } else {
      for (const [url, value] of desiredRattle) nextBase[url] = value;
    }
  } else {
    for (const [url, value] of Object.entries(baseBookmarks || {})) nextBase[url] = value;
    const urls = new Set([
      ...Object.keys(baseBookmarks || {}),
      ...chromeMap.keys(),
      ...rattleMap.keys(),
    ]);
    for (const url of urls) {
      const base = baseBookmarks[url] || null;
      const chromeValue = chromeMap.get(url) || null;
      const rattleValue = rattleMap.get(url) || null;
      const chromeChanged = !bookmarkValuesEqual(chromeValue, base);
      const rattleChanged = !bookmarkValuesEqual(rattleValue, base);
      if (chromeChanged && !rattleChanged) {
        if (chromeValue) nextBase[url] = chromeValue;
        else delete nextBase[url];
      } else if (rattleChanged) {
        if (result.chromeBookmarksWritten) {
          if (rattleValue) nextBase[url] = rattleValue;
          else delete nextBase[url];
        }
        // Otherwise keep the old base so this Rattle edit stays pending.
      }
    }
    if (!result.pendingChromeWrite && !chromeNeedsWrite) {
      for (const [url, value] of desiredRattle) nextBase[url] = value;
    }
  }

  // ----- Extensions -----
  const chromeExtensions = chromeImport.readChromeExtensions(profiles);
  const extensionResult = await syncChromeExtensions({
    store,
    userDataDir,
    chromeExtensions,
    baseExtensions: initial ? null : (state.extensions || {}),
    initial,
    loadExtension,
    removeExtension,
    now,
    warnings,
  });
  result.extensionsChanged = extensionResult.changed;
  if (extensionResult.changed) result.changed = true;

  // ----- Favicons -----
  try {
    const faviconResult = chromeFavicons.syncChromeFavicons({ store, chromeDataDir, now });
    result.faviconsChanged = Boolean(faviconResult.changed);
  } catch (error) {
    warnings.push(`Could not read Chrome favicons: ${error.message}`);
  }

  const nextBookmarksState = nextBase;
  const nextExtensionsState = extensionResult.snapshot;
  const stateChanged = initial || stateSignature(loadedState && loadedState.bookmarks, loadedState && loadedState.extensions)
    !== stateSignature(nextBookmarksState, nextExtensionsState);
  if (stateChanged) {
    // Build a fresh state object instead of mutating the cached parse result;
    // if the write fails the in-memory cache must still reflect the last
    // state that was actually persisted.
    const nextState = {
      ...(loadedState || {}),
      version: STATE_VERSION,
      updatedAt: now,
      bookmarks: nextBookmarksState,
      extensions: nextExtensionsState,
    };
    try {
      writeJsonAtomic(stateFile, nextState);
    } catch (error) {
      warnings.push(`Could not save Chrome sync state: ${error.message}`);
    }
  }
  return result;
}

module.exports = {
  STATE_VERSION,
  syncChromeProfile,
  readChromeBookmarkFile,
  writeChromeBookmarkFile,
  checksumForRoots,
  bookmarkValuesEqual,
  parseRattleFolder,
  toWebkitMicros,
  defaultChromeBookmarkData,
};
