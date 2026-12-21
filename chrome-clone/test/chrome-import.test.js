'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('../src/main/store');
const chromeImport = require('../src/main/chrome-import');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
}

function makeChromeExtension(root, id, version, { webstore = true, manifestExtra = {} } = {}) {
  const dir = path.join(root, 'Default', 'Extensions', id, version);
  writeJson(path.join(dir, 'manifest.json'), {
    manifest_version: 3,
    name: `Extension ${id.slice(0, 4)}`,
    version: '1.0.0',
    description: 'Fixture extension',
    ...manifestExtra,
  });
  fs.writeFileSync(path.join(dir, 'background.js'), `console.log(${JSON.stringify(id)});\n`);
  return webstore ? `${id}\\${version}` : dir;
}

function setupChromeFixture(root) {
  const chromeRoot = path.join(root, 'Chrome User Data');
  const defaultProfile = path.join(chromeRoot, 'Default');
  const idEnabled = 'a'.repeat(32);
  const idDisabled = 'b'.repeat(32);
  const idComponent = 'c'.repeat(32);
  const idUnpacked = 'd'.repeat(32);
  const idFailing = 'e'.repeat(32);
  const pathEnabled = makeChromeExtension(chromeRoot, idEnabled, '1.0.0_0');
  const pathDisabled = makeChromeExtension(chromeRoot, idDisabled, '2.0.0_0');
  const pathComponent = makeChromeExtension(chromeRoot, idComponent, '3.0.0_0');
  const pathFailing = makeChromeExtension(chromeRoot, idFailing, '5.0.0_0');
  const unpackedSource = path.join(root, 'unpacked-ext');
  fs.mkdirSync(unpackedSource, { recursive: true });
  writeJson(path.join(unpackedSource, 'manifest.json'), {
    manifest_version: 3,
    name: 'Unpacked Fixture',
    version: '1.2.3',
    description: 'Unpacked',
  });
  const settings = {
    [idEnabled]: {
      location: 1,
      path: pathEnabled,
      from_webstore: true,
      manifest: { name: 'Enabled Store Extension', version: '1.0.0', description: 'Enabled' },
    },
    [idDisabled]: {
      location: 1,
      path: pathDisabled,
      from_webstore: true,
      disable_reasons: [1],
      manifest: { name: 'Disabled Store Extension', version: '2.0.0', description: 'Disabled' },
    },
    [idComponent]: {
      location: 5,
      path: pathComponent,
      manifest: { name: 'Built-in Component', version: '3.0.0', description: 'Skip me' },
    },
    [idUnpacked]: {
      location: 4,
      path: unpackedSource,
      manifest: { name: 'Unpacked Fixture', version: '1.2.3', description: 'Unpacked' },
    },
    [idFailing]: {
      location: 1,
      path: pathFailing,
      from_webstore: true,
      manifest: { name: 'Failing Extension', version: '5.0.0', description: 'Will fail to load' },
    },
  };
  writeJson(path.join(defaultProfile, 'Secure Preferences'), { extensions: { settings } });

  const dateAdded = '13442080002981274';
  writeJson(path.join(defaultProfile, 'Bookmarks'), {
    roots: {
      bookmark_bar: {
        type: 'folder',
        name: 'Bookmarks bar',
        children: [
          { type: 'url', name: 'Local Bar', url: 'https://local.example/bar', date_added: dateAdded },
        ],
      },
    },
  });
  writeJson(path.join(defaultProfile, 'AccountBookmarks'), {
    roots: {
      bookmark_bar: {
        type: 'folder',
        name: 'Bookmarks bar',
        children: [
          { type: 'url', name: 'Account Bar', url: 'https://account.example/bar', date_added: dateAdded },
          { type: 'url', name: 'Existing Local', url: 'https://existing.example/', date_added: dateAdded },
          { type: 'url', name: 'Tombstoned', url: 'https://removed.example/', date_added: dateAdded },
          {
            type: 'folder',
            name: 'Projects',
            children: [
              { type: 'url', name: 'Nested Project', url: 'https://nested.example/', date_added: dateAdded },
            ],
          },
        ],
      },
      other: {
        type: 'folder',
        name: 'Other bookmarks',
        children: [
          { type: 'url', name: 'Other', url: 'https://other.example/', date_added: dateAdded },
        ],
      },
      synced: { type: 'folder', name: 'Mobile bookmarks', children: [] },
    },
  });
  return { chromeRoot, idEnabled, idDisabled, idComponent, idUnpacked, idFailing, unpackedSource };
}

test('chrome import: reads account/local bookmarks, folders and skips non-user extensions', () => {
  const root = tempDir('rattle-chrome-import-read-');
  try {
    const fixture = setupChromeFixture(root);
    const profiles = chromeImport.listChromeProfiles(fixture.chromeRoot);
    assert.deepEqual(profiles.map((p) => p.name), ['Default']);

    const bookmarks = chromeImport.collectChromeBookmarks(profiles[0].dir);
    assert.equal(bookmarks.length, 6);
    const urls = bookmarks.map((b) => b.url);
    assert(urls.includes('https://account.example/bar'));
    assert(urls.includes('https://local.example/bar'));
    const nested = bookmarks.find((b) => b.url === 'https://nested.example/');
    assert.equal(nested.folder, 'Bookmarks bar/Projects');
    const other = bookmarks.find((b) => b.url === 'https://other.example/');
    assert.equal(other.folder, 'Other bookmarks');
    assert(bookmarks.every((b) => b.dateAdded > 0));

    const extensions = chromeImport.readChromeExtensions(profiles);
    assert.deepEqual(extensions.map((e) => e.id).sort(), [
      fixture.idDisabled, fixture.idEnabled, fixture.idFailing, fixture.idUnpacked,
    ].sort());
    const disabled = extensions.find((e) => e.id === fixture.idDisabled);
    assert.equal(disabled.enabled, false);
    const unpacked = extensions.find((e) => e.id === fixture.idUnpacked);
    assert.equal(unpacked.source, 'unpacked');
    assert.equal(unpacked.enabled, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('chrome import: copies, loads, registers extensions and imports missing bookmarks', async () => {
  const root = tempDir('rattle-chrome-import-run-');
  try {
    const fixture = setupChromeFixture(root);
    const userDataDir = path.join(root, 'user-data');
    fs.mkdirSync(userDataDir, { recursive: true });
    const store = new Store(path.join(userDataDir, 'profile.json'));
    store.addBookmark({ url: 'https://existing.example/', title: 'Keep My Title', folder: 'Bookmarks bar' });
    store.data.syncTombstones.bookmarks['https://removed.example/'] = Date.now();
    store.save();

    const loads = [];
    const result = await chromeImport.importFromChrome({
      store,
      userDataDir,
      chromeDataDir: fixture.chromeRoot,
      loadExtension: async (dir, id) => {
        loads.push(id);
        if (id === fixture.idFailing) throw new Error('Unsupported manifest permission');
        return { id };
      },
    });

    assert.deepEqual(result.profiles, ['Default']);
    assert.equal(result.bookmarksAdded, 4);
    assert.equal(result.extensionsAdded, 4);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /could not load here: Unsupported manifest permission/);

    const existing = store.data.bookmarks.find((b) => b.url === 'https://existing.example/');
    assert.equal(existing.title, 'Keep My Title');
    assert(!store.data.bookmarks.find((b) => b.url === 'https://removed.example/'));
    const nested = store.data.bookmarks.find((b) => b.url === 'https://nested.example/');
    assert.equal(nested.folder, 'Bookmarks bar/Projects');

    const ids = store.data.extensions.map((e) => e.id).sort();
    assert.deepEqual(ids, [
      fixture.idDisabled, fixture.idEnabled, fixture.idFailing, fixture.idUnpacked,
    ].sort());
    const enabled = store.data.extensions.find((e) => e.id === fixture.idEnabled);
    assert.equal(enabled.enabled, true);
    assert.equal(enabled.source, 'store');
    assert.equal(enabled.runtimeId, fixture.idEnabled);
    assert.equal(enabled.importedFromChrome, true);
    assert(fs.existsSync(path.join(enabled.path, 'manifest.json')));
    assert(fs.existsSync(path.join(enabled.path, 'background.js')));

    const disabled = store.data.extensions.find((e) => e.id === fixture.idDisabled);
    assert.equal(disabled.enabled, false);
    assert(!loads.includes(fixture.idDisabled));

    const failed = store.data.extensions.find((e) => e.id === fixture.idFailing);
    assert.equal(failed.enabled, false);
    assert.match(failed.loadError, /Unsupported manifest permission/);
    assert(fs.existsSync(path.join(failed.path, 'manifest.json')));

    const unpacked = store.data.extensions.find((e) => e.id === fixture.idUnpacked);
    assert.equal(unpacked.source, 'unpacked');
    assert.equal(unpacked.enabled, true);
    assert.equal(unpacked.runtimeId, fixture.idUnpacked);

    // Re-running the import does not duplicate any bookmarks/extensions.
    const second = await chromeImport.importFromChrome({
      store,
      userDataDir,
      chromeDataDir: fixture.chromeRoot,
      loadExtension: async (dir, id) => ({ id }),
    });
    assert.equal(second.bookmarksAdded, 0);
    assert.equal(second.extensionsAdded, 0);
    assert.equal(second.extensionsSkipped, 4);
    assert.equal(store.data.bookmarks.length, 5);
    assert.equal(store.data.extensions.length, 4);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('chrome import: returns quietly when no Chrome profile exists', async () => {
  const root = tempDir('rattle-chrome-import-empty-');
  try {
    const userDataDir = path.join(root, 'user-data');
    fs.mkdirSync(userDataDir, { recursive: true });
    const store = new Store(path.join(userDataDir, 'profile.json'));
    const result = await chromeImport.importFromChrome({
      store,
      userDataDir,
      chromeDataDir: path.join(root, 'missing-chrome'),
    });
    assert.deepEqual(result.profiles, []);
    assert.equal(result.bookmarksAdded, 0);
    assert.equal(result.extensionsAdded, 0);
    assert.deepEqual(result.warnings, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
