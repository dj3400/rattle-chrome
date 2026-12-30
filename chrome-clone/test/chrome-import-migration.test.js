'use strict';

// Migration v2 coverage: history snapshot import, reading list, preference
// mapping, and password decryption (v10 AES-GCM + DPAPI on Windows).
// All fixtures are synthetic temp profiles — no real Chrome data is read.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('../src/main/store');
const chromeImport = require('../src/main/chrome-import');
const { DatabaseSync } = require('node:sqlite');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
}

function makeChromeHistoryDb(profileDir, rows) {
  fs.mkdirSync(profileDir, { recursive: true });
  const db = new DatabaseSync(path.join(profileDir, 'History'));
  db.exec('CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER)');
  const insert = db.prepare('INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, ?, ?)');
  for (const r of rows) insert.run(r.url, r.title, r.visitCount, BigInt(Math.round((r.ms + 11644473600000) * 1000)));
  db.close();
}

test('chrome import: history snapshots import with dedupe, counts and timestamps', async () => {
  const root = tempDir('rattle-chrome-import-');
  try {
    const chromeRoot = path.join(root, 'Chrome User Data');
    const profileDir = path.join(chromeRoot, 'Default');
    makeChromeHistoryDb(profileDir, [
      { url: 'https://example.com/a', title: 'A', visitCount: 3, ms: 1700000000000 },
      { url: 'https://example.com/b', title: '', visitCount: 1, ms: 1700000100000 },
    ]);
    const userDataDir = path.join(root, 'Rattle Profile');
    fs.mkdirSync(userDataDir, { recursive: true });
    const store = new Store(path.join(userDataDir, 'profile.json'));
    store.addHistory('https://example.com/a', 'A (local)');
    store.data.history[0].lastVisitTime = 1600000000000; // older than the fixture visit
    const before = fs.readFileSync(path.join(profileDir, 'History'));
    const result = await chromeImport.importFromChrome({
      store, userDataDir, chromeDataDir: chromeRoot,
      include: { bookmarks: false, history: true, readingList: false, preferences: false, extensions: false },
    });
    assert.equal(result.historyAdded, 1);
    assert.equal(result.historyUpdated, 1);
    const a = store.data.history.find((h) => h.url === 'https://example.com/a');
    assert.equal(a.visitCount, 3);
    assert.equal(a.lastVisitTime, 1700000000000);
    assert.equal(a.title, 'A (local)');
    const b = store.data.history.find((h) => h.url === 'https://example.com/b');
    assert.equal(b.title, 'https://example.com/b');
    // Original file untouched.
    assert.deepEqual(fs.readFileSync(path.join(profileDir, 'History')), before);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('chrome import: preferences map homepage/search/startup and skip unknowns', () => {
  const mapped = chromeImport.mapChromePreferences({
    homepage: 'https://start.example/',
    homepage_is_newtabpage: false,
    default_search_provider_data: { template_url: 'https://www.google.com/search?q={searchTerms}' },
    session: { restore_on_startup: 5, startup_urls: ['https://a.example/', 'https://b.example/'] },
    browser: { show_home_button: true },
  });
  assert.equal(mapped.patch.homepage, 'https://start.example/');
  assert.equal(mapped.patch.searchEngine, 'google');
  assert.equal(mapped.patch.startup, 'pages');
  assert.deepEqual(mapped.patch.startupPages, ['https://a.example/', 'https://b.example/']);
  assert.equal(mapped.patch.showHomeButton, true);

  const unknown = chromeImport.mapChromePreferences({
    default_search_provider_data: { template_url: 'https://search.example.custom/?q={}' },
    session: { restore_on_startup: 1 },
  });
  assert.deepEqual(unknown.patch, {});
  assert.equal(unknown.skipped.length, 2);
});

test('chrome import: reading list imports from a reading_list root when present', async () => {
  const root = tempDir('rattle-chrome-import-');
  try {
    const chromeRoot = path.join(root, 'Chrome User Data');
    const profileDir = path.join(chromeRoot, 'Default');
    fs.mkdirSync(profileDir, { recursive: true });
    writeJson(path.join(profileDir, 'Bookmarks'), {
      roots: {
        bookmark_bar: { type: 'folder', name: 'Bookmarks bar', children: [] },
        reading_list: { type: 'folder', name: 'Reading list', children: [
          { type: 'url', name: 'Later Article', url: 'https://read.example/article' },
        ] },
      },
    });
    const userDataDir = path.join(root, 'Rattle Profile');
    fs.mkdirSync(userDataDir, { recursive: true });
    const store = new Store(path.join(userDataDir, 'profile.json'));
    const result = await chromeImport.importFromChrome({
      store, userDataDir, chromeDataDir: chromeRoot,
      include: { bookmarks: false, history: false, readingList: true, preferences: false, extensions: false },
    });
    assert.equal(result.readingListAdded, 1);
    assert.equal(store.data.readingList[0].url, 'https://read.example/article');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('chrome passwords: v10 AES-GCM decrypts, v20 is counted skipped', async () => {
  const root = tempDir('rattle-chrome-import-');
  try {
    const chromeRoot = path.join(root, 'Chrome User Data');
    const profileDir = path.join(chromeRoot, 'Default');
    fs.mkdirSync(profileDir, { recursive: true });
    const key = crypto.randomBytes(32);
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
    const secret = 'S3cure!fixture-password';
    const encrypted = Buffer.concat([Buffer.from('v10'), nonce, cipher.update(secret, 'utf8'), cipher.final(), cipher.getAuthTag()]);
    writeJson(path.join(chromeRoot, 'Local State'), {
      os_crypt: { encrypted_key: Buffer.concat([Buffer.from('DPAPI'), Buffer.from([1, 2, 3])]).toString('base64') },
    });
    const db = new DatabaseSync(path.join(profileDir, 'Login Data'));
    db.exec('CREATE TABLE logins (origin_url TEXT, username_value TEXT, password_value BLOB, date_created INTEGER)');
    const insert = db.prepare('INSERT INTO logins VALUES (?, ?, ?, ?)');
    insert.run('https://example.com/login', 'alice', encrypted, 13350000000000000n);
    insert.run('https://appbound.example/', 'bob', Buffer.concat([Buffer.from('v20'), crypto.randomBytes(40)]), 13350000000000000n);
    db.close();
    const collected = await chromeImport.collectChromePasswords(profileDir, chromeRoot, {
      unprotect: async () => Buffer.from(key),
    });
    assert.equal(collected.totalRows, 2);
    assert.equal(collected.appBoundSkipped, 1);
    assert.deepEqual(collected.entries, [
      { origin: 'https://example.com/login', username: 'alice', password: secret },
    ]);
    assert.equal(chromeImport.decryptChromePasswordValue(encrypted, key), secret);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('chrome import: passwords require explicit consent before delivery', async () => {
  const root = tempDir('rattle-chrome-import-');
  try {
    const chromeRoot = path.join(root, 'Chrome User Data');
    const profileDir = path.join(chromeRoot, 'Default');
    fs.mkdirSync(profileDir, { recursive: true });
    writeJson(path.join(profileDir, 'AccountBookmarks'), {
      roots: { bookmark_bar: { type: 'folder', name: 'Bookmarks bar', children: [] } },
    });
    const userDataDir = path.join(root, 'Rattle Profile');
    fs.mkdirSync(userDataDir, { recursive: true });
    const store = new Store(path.join(userDataDir, 'profile.json'));
    let delivered = 0;
    const result = await chromeImport.importFromChrome({
      store, userDataDir, chromeDataDir: chromeRoot,
      include: { bookmarks: false, history: false, readingList: false, preferences: false, extensions: false, passwords: true },
      passwordConsent: false,
      deliverPasswords: () => { delivered += 1; },
    });
    assert.equal(delivered, 0);
    assert.match(result.passwordsNote, /consent/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('chrome passwords: DPAPI unprotect round-trips on Windows', { skip: process.platform !== 'win32' }, async () => {
  const { execFile } = require('node:child_process');
  const probe = Buffer.from('dpapi-fixture-probe', 'utf8');
  const script = [
    "$ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName System.Security',
    "$b64=[Console]::In.ReadToEnd().Trim()",
    '$bytes=[Convert]::FromBase64String($b64)',
    "[Console]::Out.Write([Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Protect($bytes,$null,'CurrentUser')))",
  ].join('; ');
  // Callback + explicit stdin end (promisified execFile's input hangs with
  // powershell.exe on Windows in this Node version).
  const protectedB64 = await new Promise((resolve, reject) => {
    const child = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 20000, windowsHide: true },
      (error, stdout) => (error ? reject(error) : resolve(String(stdout).trim())));
    child.stdin.end(probe.toString('base64'));
  });
  const plain = await chromeImport.dpapiUnprotect(protectedB64);
  assert.equal(plain.toString('utf8'), 'dpapi-fixture-probe');
  // And the encrypted key form (DPAPI prefix handled by the collector).
  assert.equal(plain.length, probe.length);
});
