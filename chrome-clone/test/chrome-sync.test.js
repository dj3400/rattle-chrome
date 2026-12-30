'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { Store } = require('../src/main/store');
const chromeFavicons = require('../src/main/chrome-favicons');
const chromeSync = require('../src/main/chrome-sync');
const chromeImport = require('../src/main/chrome-import');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
}

function makeChromeBookmarkData({ bar = [], other = [], synced = [] } = {}) {
  const makeNode = (id, name, extra = {}) => ({
    date_added: '13442080000000000',
    date_last_used: '0',
    guid: `guid-${id}`,
    id: String(id),
    name,
    type: 'url',
    url: `https://example.com/${id}`,
    ...extra,
  });
  const makeFolder = (id, name, children) => ({
    children,
    date_added: '13442080000000000',
    date_last_used: '0',
    date_modified: '0',
    guid: `guid-${id}`,
    id: String(id),
    name,
    type: 'folder',
  });
  let nextId = 100;
  const buildList = (items) => items.map((item) => {
    if (typeof item === 'string') {
      nextId += 1;
      return makeNode(nextId, `Title ${item}`, { url: item });
    }
    nextId += 1;
    if (item.type === 'url') {
      return makeNode(nextId, item.name || item.url, { url: item.url });
    }
    const folderId = nextId;
    const children = buildList(item.children || []);
    return makeFolder(folderId, item.name, children);
  });
  const roots = {
    bookmark_bar: makeFolder(1, 'Bookmarks bar', buildList(bar)),
    other: makeFolder(2, 'Other bookmarks', buildList(other)),
    synced: makeFolder(3, 'Mobile bookmarks', buildList(synced)),
  };
  const data = { checksum: '', roots, version: 1 };
  data.checksum = chromeSync.checksumForRoots(roots, 'md5');
  return data;
}

function setup(root, { bookmarks = null, extensions = {} } = {}) {
  const chromeRoot = path.join(root, 'Chrome User Data');
  const profileDir = path.join(chromeRoot, 'Default');
  const userDataDir = path.join(root, 'Rattle Profile');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });
  const store = new Store(path.join(userDataDir, 'profile.json'));
  if (bookmarks) writeJson(path.join(profileDir, 'AccountBookmarks'), bookmarks);
  else writeJson(path.join(profileDir, 'AccountBookmarks'), makeChromeBookmarkData());
  writeJson(path.join(profileDir, 'Secure Preferences'), { extensions: { settings: extensions } });
  return { chromeRoot, profileDir, userDataDir, store };
}

function makeChromeExtension(chromeRoot, id, version, name) {
  const dir = path.join(chromeRoot, 'Default', 'Extensions', id, version);
  writeJson(path.join(dir, 'manifest.json'), {
    manifest_version: 3,
    name,
    version: name.includes('v') ? name.split('v').pop() : '1.0.0',
    description: 'Fixture extension',
  });
  fs.writeFileSync(path.join(dir, 'background.js'), `console.log(${JSON.stringify(id)});\n`);
  return `${id}\\${version}`;
}

function extensionSetting(chromeRoot, id, version, name, { enabled = true } = {}) {
  return {
    location: 1,
    path: makeChromeExtension(chromeRoot, id, version, name),
    manifest: { name, version: '1.0.0', description: 'Fixture extension' },
    ...(enabled ? {} : { disable_reasons: [1] }),
  };
}

function syncOptions(env, extra = {}) {
  const loaded = [];
  const removed = [];
  return {
    store: env.store,
    userDataDir: env.userDataDir,
    chromeDataDir: env.chromeRoot,
    loadExtension: async (dir, id) => { loaded.push({ dir, id }); return { id }; },
    removeExtension: async (id, runtimeId) => { removed.push({ id, runtimeId }); },
    isChromeRunning: async () => false,
    // These fixtures exercise the opt-in two-way write path explicitly;
    // production defaults writeToChrome to false (see read-only test below).
    writeToChrome: true,
    now: 1790000000000,
    loaded,
    removed,
    ...extra,
  };
}

test('chrome sync: initial merge is additive and writes a valid Chrome bookmark file', async () => {
  const root = tempDir('rattle-chrome-sync-');
  try {
    const bookmarks = makeChromeBookmarkData({
      bar: ['https://example.com/chrome-bar'],
      other: [{ name: 'Projects', children: ['https://example.com/chrome-project'] }],
    });
    const env = setup(root, { bookmarks });
    env.store.addBookmark({ url: 'https://example.com/rattle-only', title: 'Rattle Only', folder: 'Other bookmarks/Shopping list' });

    const opts = syncOptions(env);
    const result = await chromeSync.syncChromeProfile(opts);
    assert.equal(result.changed, true);
    assert.equal(result.chromeBookmarksWritten, true);
    assert.equal(result.pendingChromeWrite, false);

    const byUrl = new Map(env.store.data.bookmarks.map((b) => [b.url, b]));
    assert.equal(byUrl.get('https://example.com/chrome-bar').folder, 'Bookmarks bar');
    assert.equal(byUrl.get('https://example.com/chrome-project').folder, 'Other bookmarks/Projects');
    assert.equal(byUrl.get('https://example.com/rattle-only').folder, 'Other bookmarks/Shopping list');

    const written = JSON.parse(fs.readFileSync(path.join(env.profileDir, 'AccountBookmarks'), 'utf8'));
    assert.equal(written.checksum, chromeSync.checksumForRoots(written.roots, 'md5'));
    const chromeUrls = chromeImport.readBookmarksFile(path.join(env.profileDir, 'AccountBookmarks'));
    assert.deepEqual(
      new Set(chromeUrls.map((entry) => entry.url)),
      new Set(['https://example.com/chrome-bar', 'https://example.com/chrome-project', 'https://example.com/rattle-only']),
    );
    const shopping = chromeUrls.find((entry) => entry.url === 'https://example.com/rattle-only');
    assert.equal(shopping.folder, 'Other bookmarks/Shopping list');
    assert(fs.existsSync(path.join(env.userDataDir, 'chrome-sync-state.json')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('chrome sync: Chrome bookmark edits, moves, deletions and additions mirror into Rattle', async () => {
  const root = tempDir('rattle-chrome-live-');
  try {
    const env = setup(root);
    env.store.addBookmark({ url: 'https://example.com/a', title: 'Old A', folder: 'Bookmarks bar' });
    env.store.addBookmark({ url: 'https://example.com/b', title: 'B', folder: 'Bookmarks bar' });
    const opts = syncOptions(env);
    await chromeSync.syncChromeProfile(opts);

    // Simulate the user editing Chrome: rename A, move B to a folder, delete
    // nothing yet, add a new bookmark and drop one that Rattle had.
    const edited = makeChromeBookmarkData({
      bar: [
        { type: 'url', url: 'https://example.com/a', name: 'Renamed A' },
        { name: 'Moved', children: [{ type: 'url', url: 'https://example.com/b', name: 'B' }] },
        { type: 'url', url: 'https://example.com/new', name: 'New From Chrome' },
      ],
    });
    writeJson(path.join(env.profileDir, 'AccountBookmarks'), edited);
    // add another Rattle bookmark that Chrome never had; it should be pending
    // (Chrome would otherwise delete it on the next cycle).
    env.store.addBookmark({ url: 'https://example.com/rattle-new', title: 'Rattle New', folder: 'Bookmarks bar' });

    const result = await chromeSync.syncChromeProfile(opts);
    assert.equal(result.bookmarksChanged, 3); // renamed, moved, added; rattle-new stays
    const byUrl = new Map(env.store.data.bookmarks.map((b) => [b.url, b]));
    assert.equal(byUrl.get('https://example.com/a').title, 'Renamed A');
    assert.equal(byUrl.get('https://example.com/b').folder, 'Bookmarks bar/Moved');
    assert(byUrl.has('https://example.com/new'));
    assert(byUrl.has('https://example.com/rattle-new'));
    // Chrome was not running in this mock, so Rattle New was written back.
    const chromeUrls = chromeImport.readBookmarksFile(path.join(env.profileDir, 'AccountBookmarks'));
    assert(chromeUrls.some((entry) => entry.url === 'https://example.com/rattle-new'));

    // Now delete a bookmark in Chrome and remove a Rattle bookmark locally in
    // two separate cycles.
    const deletion = makeChromeBookmarkData({
      bar: [{ type: 'url', url: 'https://example.com/new', name: 'New From Chrome' }],
    });
    writeJson(path.join(env.profileDir, 'AccountBookmarks'), deletion);
    await chromeSync.syncChromeProfile(opts);
    const afterDelete = new Set(env.store.data.bookmarks.map((b) => b.url));
    assert.equal(afterDelete.has('https://example.com/a'), false);
    assert.equal(afterDelete.has('https://example.com/b'), false);
    assert(afterDelete.has('https://example.com/new'));

    env.store.removeBookmark('https://example.com/new');
    const pending = await chromeSync.syncChromeProfile(syncOptions(env, { isChromeRunning: async () => true }));
    assert.equal(pending.pendingChromeWrite, true);
    const stillThere = chromeImport.readBookmarksFile(path.join(env.profileDir, 'AccountBookmarks'));
    assert(stillThere.some((entry) => entry.url === 'https://example.com/new'));

    const applied = await chromeSync.syncChromeProfile(opts);
    assert.equal(applied.chromeBookmarksWritten, true);
    assert.equal(applied.pendingChromeWrite, false);
    const afterClose = chromeImport.readBookmarksFile(path.join(env.profileDir, 'AccountBookmarks'));
    assert.equal(afterClose.some((entry) => entry.url === 'https://example.com/new'), false);
    const finalChecksumFile = JSON.parse(fs.readFileSync(path.join(env.profileDir, 'AccountBookmarks'), 'utf8'));
    assert.equal(finalChecksumFile.checksum, chromeSync.checksumForRoots(finalChecksumFile.roots, 'md5'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('chrome sync: Rattle edits stay pending while a Chrome window is open', async () => {
  const root = tempDir('rattle-chrome-pending-');
  try {
    const bookmarks = makeChromeBookmarkData({ bar: ['https://example.com/one'] });
    const env = setup(root, { bookmarks });
    const base = syncOptions(env);
    await chromeSync.syncChromeProfile(base);
    assert.equal(env.store.data.bookmarks.length, 1);

    const existing = env.store.data.bookmarks[0];
    existing.title = 'Edited In Rattle';
    existing.folder = 'Bookmarks bar/Projects';
    existing.updatedAt = 1790000001000;
    env.store.saveNow();
    env.store.addBookmark({ url: 'https://example.com/two', title: 'Second', folder: 'Bookmarks bar' });

    const running = await chromeSync.syncChromeProfile(syncOptions(env, { isChromeRunning: async () => true }));
    assert.equal(running.pendingChromeWrite, true);
    assert.equal(running.pendingChromeChanges, 2);
    assert.equal(running.chromeBookmarksWritten, false);
    const chromeWhileOpen = chromeImport.readBookmarksFile(path.join(env.profileDir, 'AccountBookmarks'));
    assert.equal(chromeWhileOpen.length, 1);
    assert.equal(chromeWhileOpen[0].title, 'Title https://example.com/one');

    // Repeated cycles while Chrome is open must not revert Rattle's edit.
    const second = await chromeSync.syncChromeProfile(syncOptions(env, { isChromeRunning: async () => true }));
    assert.equal(second.pendingChromeWrite, true);
    assert.equal(env.store.data.bookmarks.find((b) => b.url === 'https://example.com/one').title, 'Edited In Rattle');

    const closed = await chromeSync.syncChromeProfile(base);
    assert.equal(closed.chromeBookmarksWritten, true);
    assert.equal(closed.pendingChromeWrite, false);
    const chromeAfterClose = chromeImport.readBookmarksFile(path.join(env.profileDir, 'AccountBookmarks'));
    const map = new Map(chromeAfterClose.map((entry) => [entry.url, entry]));
    assert.equal(map.get('https://example.com/one').title, 'Edited In Rattle');
    assert.equal(map.get('https://example.com/one').folder, 'Bookmarks bar/Projects');
    assert(map.has('https://example.com/two'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('chrome sync: extension installs, toggles, updates and removals mirror from Chrome', async () => {
  const root = tempDir('rattle-chrome-ext-');
  try {
    const chromeRoot = path.join(root, 'Chrome User Data');
    const enabledId = 'a'.repeat(32);
    const removeId = 'b'.repeat(32);
    const newId = 'c'.repeat(32);
    const env = setup(root, {
      extensions: {
        [enabledId]: extensionSetting(chromeRoot, enabledId, '1.0.0_0', 'Enabled Ext'),
        [removeId]: extensionSetting(chromeRoot, removeId, '1.0.0_0', 'Remove Ext'),
      },
    });
    // setup() created the Chrome root before extensionSetting; re-write prefs
    // now that the paths exist.
    const initialSettings = {
      [enabledId]: extensionSetting(chromeRoot, enabledId, '1.0.0_0', 'Enabled Ext'),
      [removeId]: extensionSetting(chromeRoot, removeId, '1.0.0_0', 'Remove Ext'),
    };
    writeJson(path.join(env.profileDir, 'Secure Preferences'), { extensions: { settings: initialSettings } });

    const opts = syncOptions(env);
    const first = await chromeSync.syncChromeProfile(opts);
    assert.equal(first.extensionsChanged, true);
    assert.equal(env.store.data.extensions.length, 2);
    assert.equal(env.store.data.extensions.find((e) => e.id === enabledId).enabled, true);
    assert(fs.existsSync(path.join(env.userDataDir, 'extensions', enabledId, 'manifest.json')));

    // Disable the enabled extension, remove the other, and install a new one.
    const updatedSettings = {
      [enabledId]: { ...extensionSetting(chromeRoot, enabledId, '1.0.0_0', 'Enabled Ext'), disable_reasons: [1] },
      [newId]: extensionSetting(chromeRoot, newId, '2.0.0_0', 'New Ext'),
    };
    writeJson(path.join(env.profileDir, 'Secure Preferences'), { extensions: { settings: updatedSettings } });
    const opts2 = syncOptions(env);
    const second = await chromeSync.syncChromeProfile(opts2);
    assert.equal(second.extensionsChanged, true);
    assert.equal(env.store.data.extensions.find((e) => e.id === enabledId).enabled, false);
    assert.equal(env.store.data.extensions.some((e) => e.id === removeId), false);
    assert(fs.existsSync(path.join(env.userDataDir, 'extensions', removeId)) === false);
    assert.equal(env.store.data.extensions.find((e) => e.id === newId).name, 'New Ext');
    assert(opts2.removed.some((entry) => entry.id === removeId));
    assert(opts2.loaded.some((entry) => entry.id === newId));

    // Re-enable it in Chrome and update its description/name metadata.
    const reenabledSettings = {
      [enabledId]: extensionSetting(chromeRoot, enabledId, '1.0.0_0', 'Enabled Ext'),
      [newId]: extensionSetting(chromeRoot, newId, '2.0.0_0', 'New Ext'),
    };
    writeJson(path.join(env.profileDir, 'Secure Preferences'), { extensions: { settings: reenabledSettings } });
    const opts3 = syncOptions(env);
    const third = await chromeSync.syncChromeProfile(opts3);
    assert.equal(third.extensionsChanged, true);
    assert.equal(env.store.data.extensions.find((e) => e.id === enabledId).enabled, true);
    assert(opts3.loaded.some((entry) => entry.id === enabledId));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('chrome sync: same-version re-extract repairs changed files and unchanged ticks do not reload', async () => {
  const root = tempDir('rattle-chrome-ext-stamp-');
  try {
    const chromeRoot = path.join(root, 'Chrome User Data');
    const id = 'd'.repeat(32);
    const env = setup(root, {
      extensions: { [id]: extensionSetting(chromeRoot, id, '1.0.0_0', 'Stamp Ext') },
    });
    writeJson(path.join(env.profileDir, 'Secure Preferences'), {
      extensions: { settings: { [id]: extensionSetting(chromeRoot, id, '1.0.0_0', 'Stamp Ext') } },
    });
    const opts = syncOptions(env);
    await chromeSync.syncChromeProfile(opts);
    assert(opts.loaded.some((entry) => entry.id === id));
    const destDir = path.join(env.userDataDir, 'extensions', id);
    const chromeDir = path.join(chromeRoot, 'Default', 'Extensions', id, '1.0.0_0');
    assert.equal(fs.readFileSync(path.join(destDir, 'background.js'), 'utf8'), `console.log(${JSON.stringify(id)});\n`);

    // Same version, but Chrome re-extracted the folder (new unpack mtime) and
    // the loader/script content changed in place.
    fs.writeFileSync(path.join(chromeDir, 'background.js'), `console.log('repaired');\n`);
    fs.writeFileSync(path.join(chromeDir, 'manifest.json'), JSON.stringify({
      manifest_version: 3, name: 'Stamp Ext', version: '1.0.0', description: 'Fixture extension',
    }, null, 2));
    const opts2 = syncOptions(env);
    const second = await chromeSync.syncChromeProfile(opts2);
    assert.equal(second.extensionsChanged, true);
    assert(opts2.loaded.some((entry) => entry.id === id), 'changed extension files are reloaded');
    assert.equal(fs.readFileSync(path.join(destDir, 'background.js'), 'utf8'), "console.log('repaired');\n");

    const opts3 = syncOptions(env);
    const third = await chromeSync.syncChromeProfile(opts3);
    assert.equal(third.extensionsChanged, false);
    assert.equal(opts3.loaded.length, 0, 'no file copy or reload when the source stamp is unchanged');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('chrome favicons: SQLite import streams relevant rows and preserves icon selection', () => {
  const root = tempDir('rattle-chrome-favicons-');
  const chromeRoot = path.join(root, 'Chrome User Data');
  const profileDir = path.join(chromeRoot, 'Default');
  fs.mkdirSync(profileDir, { recursive: true });
  const dbFile = path.join(profileDir, 'Favicons');
  const db = new DatabaseSync(dbFile);
  db.exec(`
    CREATE TABLE icon_mapping (page_url TEXT, icon_id INTEGER);
    CREATE TABLE favicon_bitmaps (icon_id INTEGER, width INTEGER, height INTEGER, image_data BLOB);
  `);
  const png = (id, size = 8) => {
    const data = Buffer.alloc(size, id);
    data.set([0x89, 0x50, 0x4e, 0x47], 0);
    return data;
  };
  const addMapping = db.prepare('INSERT INTO icon_mapping (page_url, icon_id) VALUES (?, ?)');
  const addBitmap = db.prepare('INSERT INTO favicon_bitmaps (icon_id, width, height, image_data) VALUES (?, ?, ?, ?)');
  // Exact-page candidate: icon 1 has a second bitmap row, so its best width
  // must be used when comparing it with icon 2.
  addMapping.run('https://www.exact.test/exact', 1);
  addMapping.run('https://www.exact.test/exact', 2);
  addBitmap.run(1, 16, 16, png(1));
  addBitmap.run(1, 64, 64, png(1));
  addBitmap.run(2, 32, 32, png(2));
  // Origin fallback for a bookmark on another path on the same host.
  addMapping.run('https://origin.test/', 4);
  addBitmap.run(4, 48, 48, png(4));
  // Host fallback chooses the largest suitable icon for the host.
  addMapping.run('https://fallback.test/a', 5);
  addMapping.run('https://fallback.test/b', 6);
  addBitmap.run(5, 16, 16, png(5));
  addBitmap.run(6, 64, 64, png(6));
  // This host has only an oversized blob; it must not be base64-encoded.
  addMapping.run('https://oversize.test/page', 7);
  addBitmap.run(7, 64, 64, png(7, 30000));
  // An unrelated host must not be loaded into the result.
  addMapping.run('https://unrelated.test/', 8);
  addBitmap.run(8, 128, 128, png(8));
  db.close();

  const bookmarks = [
    { url: 'https://www.exact.test/exact' },
    { url: 'https://origin.test/path' },
    { url: 'https://fallback.test/no-page' },
    { url: 'https://oversize.test/' },
  ];
  const originalPrepare = DatabaseSync.prototype.prepare;
  let allCalls = 0;
  DatabaseSync.prototype.prepare = function (...args) {
    const statement = originalPrepare.apply(this, args);
    const originalAll = statement.all;
    statement.all = (...allArgs) => {
      allCalls += 1;
      return originalAll.apply(statement, allArgs);
    };
    return statement;
  };
  try {
    const result = chromeFavicons.readChromeFaviconMap(chromeRoot, bookmarks);
    assert.equal(allCalls, 0, 'favicon import must not materialize query results with all()');
    assert.deepEqual(Object.keys(result).sort(), ['exact.test', 'fallback.test', 'origin.test']);
    const iconId = (host) => Buffer.from(result[host].split(',')[1], 'base64').at(-1);
    assert.equal(iconId('exact.test'), 1, 'exact page uses the icon with the best bitmap metadata');
    assert.equal(iconId('origin.test'), 4, 'origin fallback is preserved');
    assert.equal(iconId('fallback.test'), 6, 'host fallback chooses the best width');
    assert.equal(result['oversize.test'], undefined, 'oversized blobs are skipped before encoding');
  } finally {
    DatabaseSync.prototype.prepare = originalPrepare;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('chrome sync: write-back is off by default and never modifies the Chrome profile', async () => {
  const root = tempDir('rattle-chrome-sync-');
  try {
    const bookmarks = makeChromeBookmarkData({ bar: ['https://example.com/chrome-bar'] });
    const env = setup(root, { bookmarks });
    env.store.addBookmark({ url: 'https://example.com/rattle-only', title: 'Rattle Only' });
    const chromeFile = path.join(env.chromeRoot, 'Default', 'AccountBookmarks');
    const before = fs.readFileSync(chromeFile, 'utf8');
    const opts = syncOptions(env, { writeToChrome: false });
    const result = await chromeSync.syncChromeProfile(opts);
    assert.equal(result.chromeWriteDisabled, true);
    assert.equal(result.chromeBookmarksWritten, false);
    assert.equal(result.pendingChromeWrite, false);
    // Import direction still works: Rattle gained Chrome's bookmark.
    assert.ok(env.store.data.bookmarks.some((b) => b.url === 'https://example.com/chrome-bar'));
    // Chrome's file is byte-identical.
    assert.equal(fs.readFileSync(chromeFile, 'utf8'), before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('chrome import: explicit import clears a stale extension tombstone and copies extension settings', async () => {
  const root = tempDir('rattle-chrome-import-');
  try {
    const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const chromeRoot = path.join(root, 'Chrome User Data');
    const settings = { [id]: extensionSetting(chromeRoot, id, '1.0.0_0', 'FixtureExt') };
    const lesDir = path.join(chromeRoot, 'Default', 'Local Extension Settings', id);
    fs.mkdirSync(lesDir, { recursive: true });
    fs.writeFileSync(path.join(lesDir, 'CURRENT'), 'MANIFEST-000001', 'utf8');
    fs.writeFileSync(path.join(lesDir, 'LOCK'), '', 'utf8');
    const env = setup(root, { extensions: settings });
    // A prior bad sync pass tombstoned the extension and deleted its folder.
    env.store.data.syncTombstones.extensions[id] = 1790000000000;
    env.store.save();

    const result = await chromeImport.importFromChrome({
      store: env.store,
      userDataDir: env.userDataDir,
      chromeDataDir: env.chromeRoot,
      loadExtension: async () => ({ id: `runtime-${id}` }),
      include: { bookmarks: false, history: false, readingList: false, preferences: false, extensions: true, passwords: false },
    });
    assert.equal(result.extensionsAdded, 1);
    assert.equal(result.extensionsSettingsCopied, 1);
    assert.equal(env.store.data.syncTombstones.extensions[id], undefined);
    assert.ok(fs.existsSync(path.join(env.userDataDir, 'extensions', id, 'manifest.json')));
    assert.ok(fs.existsSync(path.join(env.userDataDir, 'Local Extension Settings', id, 'CURRENT')));
    assert.equal(fs.existsSync(path.join(env.userDataDir, 'Local Extension Settings', id, 'LOCK')), false);
    assert.ok((env.store.data.extensions || []).some((ext) => ext.id === id && ext.enabled));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('chrome sync: empty Chrome extension list does not delete imported extensions', async () => {
  const root = tempDir('rattle-chrome-sync-');
  try {
    const id = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const chromeRoot = path.join(root, 'Chrome User Data');
    const settings = { [id]: extensionSetting(chromeRoot, id, '1.0.0_0', 'FixtureExt') };
    const env = setup(root, { extensions: settings });
    const opts1 = syncOptions(env);
    await chromeSync.syncChromeProfile(opts1);
    assert.ok((env.store.data.extensions || []).some((ext) => ext.id === id), 'extension imported by first sync');

    // Chrome profile momentarily unreadable: Secure Preferences reports no
    // extensions. Sync must not treat that as "removed from Chrome".
    writeJson(path.join(env.profileDir, 'Secure Preferences'), { extensions: { settings: {} } });
    const opts2 = syncOptions(env);
    await chromeSync.syncChromeProfile(opts2);
    assert.ok((env.store.data.extensions || []).some((ext) => ext.id === id), 'extension survives an empty-list sync pass');
    assert.equal(opts2.removed.some((entry) => entry.id === id), false);
    assert.ok(fs.existsSync(path.join(env.userDataDir, 'extensions', id, 'manifest.json')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
