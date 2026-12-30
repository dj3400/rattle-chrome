'use strict';

// Unit tests for src/main/password-vault.js. Run with:
//   node --test test/password-vault.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { PasswordVault, normalizeOrigin, siteFromOrigin, parsePasswordsCsv, ENVELOPE_VERSION } = require('../src/main/password-vault');

// ----- helpers -----

// Fake OS crypto adapter: XOR with a position-dependent keystream, so the
// ciphertext is not base64 of the plaintext and repeated characters differ.
function makeFakeCrypto({ available = true, key = 'rattle-test-key-2026' } = {}) {
  const keyBytes = Buffer.from(key, 'utf8');
  const transform = (input) => {
    const out = Buffer.alloc(input.length);
    for (let i = 0; i < input.length; i++) {
      out[i] = input[i] ^ keyBytes[i % keyBytes.length] ^ ((i * 31 + 7) & 0xff);
    }
    return out;
  };
  return {
    isAvailable: () => available,
    encryptString(text) {
      if (!available) throw new Error('OS encryption unavailable');
      return transform(Buffer.from(String(text), 'utf8'));
    },
    decryptString(buffer) {
      if (!available) throw new Error('OS encryption unavailable');
      return transform(Buffer.from(buffer)).toString('utf8');
    },
  };
}

function makeUnavailableCrypto() {
  return {
    isAvailable: () => false,
    encryptString() { throw new Error('OS encryption unavailable'); },
    decryptString() { throw new Error('OS encryption unavailable'); },
  };
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-pw-vault-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeVault(t, { cryptoBox, fileName = 'passwords.enc' } = {}) {
  const dir = tempDir(t);
  const filePath = path.join(dir, 'nested', fileName);
  const box = cryptoBox === undefined ? makeFakeCrypto() : cryptoBox;
  const vault = new PasswordVault({ filePath, cryptoBox: box });
  return { dir, filePath, box, vault };
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readEnvelope(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeEnvelope(filePath, envelope) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(envelope), 'utf8');
}

function plainEnvelope(entries) {
  return {
    v: ENVELOPE_VERSION,
    encrypted: false,
    data: Buffer.from(JSON.stringify(entries), 'utf8').toString('base64'),
  };
}

// ----- pure helpers -----

test('normalizeOrigin: lowercases, keeps scheme + host + port, strips path/query/hash/credentials', () => {
  assert.equal(normalizeOrigin('https://Example.COM/Login?next=%2F#top'), 'https://example.com');
  assert.equal(normalizeOrigin('HTTPS://WWW.Example.COM:8443/path/to/page'), 'https://www.example.com:8443');
  assert.equal(normalizeOrigin('http://example.com/'), 'http://example.com');
  assert.equal(normalizeOrigin('https://example.com:443/'), 'https://example.com');
  assert.equal(normalizeOrigin('  https://example.com/a/b  '), 'https://example.com');
  assert.equal(normalizeOrigin('https://user:pass@example.com/secret'), 'https://example.com');
  assert.equal(normalizeOrigin('http://localhost:3000/login'), 'http://localhost:3000');
  assert.equal(normalizeOrigin('http://127.0.0.1:8080/x'), 'http://127.0.0.1:8080');
});

test('normalizeOrigin: rejects non-http(s) and unparseable input with Invalid site', () => {
  const bad = [
    '', '   ', 'example.com', 'www.example.com', 'not a url',
    'ftp://example.com/', 'file:///C:/secret.txt', 'javascript:alert(1)',
    'data:text/plain,hi', 'rattle://settings/', 'chrome://settings/',
    'https://', 'http://', null, undefined, 123, {}, [],
  ];
  for (const value of bad) {
    assert.throws(() => normalizeOrigin(value), /Invalid site/, `expected throw for ${JSON.stringify(value)}`);
  }
});

test('siteFromOrigin: hostname without leading www, empty string for invalid input', () => {
  assert.equal(siteFromOrigin('https://www.example.com/'), 'example.com');
  assert.equal(siteFromOrigin('https://WWW.Example.COM:8443/path'), 'example.com');
  assert.equal(siteFromOrigin('https://sub.example.com/login'), 'sub.example.com');
  assert.equal(siteFromOrigin('http://example.com'), 'example.com');
  assert.equal(siteFromOrigin('http://www1.example.com'), 'www1.example.com');
  assert.equal(siteFromOrigin('not a url'), '');
  assert.equal(siteFromOrigin('ftp://example.com'), '');
  assert.equal(siteFromOrigin(''), '');
  assert.equal(siteFromOrigin(null), '');
});

// ----- CRUD -----

test('add: returns normalized entry; list() and find() return copies including passwords', (t) => {
  const { vault } = makeVault(t);
  const before = Date.now();
  const saved = vault.add({ origin: 'https://Example.com/login', username: ' alice ', password: 's3cret!', notes: 'work account' });
  const after = Date.now();

  assert.match(saved.id, /^[0-9a-f]{24}$/);
  assert.equal(saved.origin, 'https://example.com');
  assert.equal(saved.site, 'example.com');
  assert.equal(saved.username, 'alice');
  assert.equal(saved.password, 's3cret!');
  assert.equal(saved.notes, 'work account');
  assert.equal(typeof saved.createdAt, 'number');
  assert.equal(saved.updatedAt, saved.createdAt);
  assert.ok(saved.createdAt >= before && saved.createdAt <= after);
  assert.equal(saved.lastUsedAt, null);
  assert.deepEqual(Object.keys(saved).sort(), ['createdAt', 'id', 'lastUsedAt', 'notes', 'origin', 'password', 'site', 'updatedAt', 'username']);

  assert.deepEqual(vault.list(), [saved]);
  assert.deepEqual(vault.find('https://EXAMPLE.com/other/path?x=1'), [saved]);
  assert.deepEqual(vault.find('https://example.com:443/'), [saved]);
  assert.deepEqual(vault.find('https://other.example/'), []);
  assert.deepEqual(vault.find('not a url'), []);

  // Mutating returned copies must not affect the vault.
  const listed = vault.list();
  listed[0].password = 'tampered';
  listed.push({ id: 'junk' });
  assert.equal(vault.list()[0].password, 's3cret!');
  assert.equal(vault.list().length, 1);
  const found = vault.find('https://example.com/');
  found[0].username = 'mallory';
  assert.equal(vault.find('https://example.com/')[0].username, 'alice');
});

test('add: accepts url alias, derives site without www, allows explicit site and empty username', (t) => {
  const { vault } = makeVault(t);
  const a = vault.add({ url: 'https://www.Example.org/signin', username: '', password: 'pw-one' });
  assert.equal(a.origin, 'https://www.example.org');
  assert.equal(a.site, 'example.org');
  assert.equal(a.username, '');
  assert.equal(a.password, 'pw-one');
  assert.equal(a.notes, '');

  const b = vault.add({ origin: 'https://accounts.example.net/', site: '  Example Mail  ', username: 'bob', password: 'pw-two', notes: 'n' });
  assert.equal(b.site, 'Example Mail');

  const c = vault.add({ origin: 'https://plain.example.com/', username: 'carol', password: 'pw-three' });
  assert.equal(c.site, 'plain.example.com');
  assert.equal(vault.list().length, 3);
});

test('add: validates origin and password without mutating the vault', (t) => {
  const { vault, filePath } = makeVault(t);
  assert.throws(() => vault.add({ origin: 'ftp://example.com/', username: 'a', password: 'b' }), /Invalid site/);
  assert.throws(() => vault.add({ origin: 'example.com', username: 'a', password: 'b' }), /Invalid site/);
  assert.throws(() => vault.add({ username: 'a', password: 'b' }), /Invalid site/);
  assert.throws(() => vault.add({ origin: 'javascript:alert(1)', username: 'a', password: 'b' }), /Invalid site/);
  assert.throws(() => vault.add({ origin: 'https://example.com/', username: 'a', password: '' }), /Password is required/);
  assert.throws(() => vault.add({ origin: 'https://example.com/', username: 'a' }), /Password is required/);
  assert.throws(() => vault.add({ origin: 'https://example.com/', username: 'a', password: 12345 }), /Password is required/);
  assert.throws(() => vault.add(), /Invalid site/);

  assert.deepEqual(vault.list(), []);
  assert.equal(fs.existsSync(filePath), false);
});

test('add: upserts by normalized origin + username', (t) => {
  const { vault } = makeVault(t);
  const first = vault.add({ origin: 'https://example.com/login', username: 'alice', password: 'old-password', notes: 'first note' });
  sleep(5);
  const second = vault.add({ origin: 'https://EXAMPLE.com/other', username: ' alice ', password: 'new-password', notes: 'second note' });

  assert.equal(second.id, first.id);
  assert.equal(second.createdAt, first.createdAt);
  assert.ok(second.updatedAt > first.updatedAt);
  assert.equal(second.password, 'new-password');
  assert.equal(second.notes, 'second note');
  assert.equal(second.origin, 'https://example.com');
  assert.equal(vault.list().length, 1);

  // Upsert without notes keeps the existing notes.
  const third = vault.add({ origin: 'https://example.com/', username: 'alice', password: 'third-password' });
  assert.equal(third.id, first.id);
  assert.equal(third.password, 'third-password');
  assert.equal(third.notes, 'second note');

  // Same origin, different username -> new entry. Same username, different origin -> new entry.
  const otherUser = vault.add({ origin: 'https://example.com/', username: 'bob', password: 'bob-pw' });
  const otherSite = vault.add({ origin: 'https://other.example/', username: 'alice', password: 'alice-other-pw' });
  assert.notEqual(otherUser.id, first.id);
  assert.notEqual(otherSite.id, first.id);
  assert.notEqual(otherUser.id, otherSite.id);
  assert.equal(vault.list().length, 3);
});

test('list: sorted by site then username', (t) => {
  const { vault } = makeVault(t);
  vault.add({ origin: 'https://zeta.example/', username: 'bob', password: 'p1' });
  vault.add({ origin: 'https://alpha.example/', username: 'zoe', password: 'p2' });
  vault.add({ origin: 'https://alpha.example/', username: 'amy', password: 'p3' });
  vault.add({ origin: 'https://beta.example/', username: 'amy', password: 'p4' });
  assert.deepEqual(
    vault.list().map((entry) => `${entry.site}/${entry.username}`),
    ['alpha.example/amy', 'alpha.example/zoe', 'beta.example/amy', 'zeta.example/bob'],
  );
});

test('update: patches fields, keeps id/createdAt, validates, returns null for unknown id', (t) => {
  const { vault } = makeVault(t);
  const created = vault.add({ origin: 'https://example.com/', username: 'alice', password: 'pw1', notes: 'n1' });
  sleep(5);
  const updated = vault.update(created.id, {
    origin: 'https://github.com/login', site: 'GitHub', username: 'octocat', password: 'pw2', notes: 'n2',
  });
  assert.equal(updated.id, created.id);
  assert.equal(updated.createdAt, created.createdAt);
  assert.ok(updated.updatedAt > created.updatedAt);
  assert.equal(updated.origin, 'https://github.com');
  assert.equal(updated.site, 'GitHub');
  assert.equal(updated.username, 'octocat');
  assert.equal(updated.password, 'pw2');
  assert.equal(updated.notes, 'n2');
  assert.deepEqual(vault.list(), [updated]);
  assert.deepEqual(vault.find('https://example.com/'), []);
  assert.deepEqual(vault.find('https://github.com/'), [updated]);

  // Blank site on update falls back to the hostname.
  const noSite = vault.update(created.id, { site: '   ' });
  assert.equal(noSite.site, 'github.com');

  // Changing origin without a site re-derives the display name.
  const moved = vault.update(created.id, { origin: 'https://www.gitlab.com/users/sign_in' });
  assert.equal(moved.origin, 'https://www.gitlab.com');
  assert.equal(moved.site, 'gitlab.com');
  assert.equal(moved.updatedAt >= noSite.updatedAt, true);

  // Empty patch is a no-op apart from updatedAt.
  const bumped = vault.update(created.id, {});
  assert.equal(bumped.password, 'pw2');
  assert.equal(bumped.origin, 'https://www.gitlab.com');

  // Unknown id.
  assert.equal(vault.update('does-not-exist', { site: 'x' }), null);
  assert.equal(vault.update(created.id, null).id, created.id);

  // Validation failures leave the stored entry untouched.
  const snapshot = vault.list()[0];
  assert.throws(() => vault.update(created.id, { origin: 'mailto:alice@example.com' }), /Invalid site/);
  assert.throws(() => vault.update(created.id, { origin: 'nope' }), /Invalid site/);
  assert.throws(() => vault.update(created.id, { password: '' }), /Password is required/);
  assert.throws(() => vault.update(created.id, { password: 42 }), /Password is required/);
  assert.deepEqual(vault.list()[0], snapshot);
});

test('update: rejects a site+username collision with another entry', (t) => {
  const { vault } = makeVault(t);
  const a = vault.add({ origin: 'https://example.com/', username: 'alice', password: 'pw-a' });
  const b = vault.add({ origin: 'https://example.com/', username: 'bob', password: 'pw-b' });
  assert.throws(() => vault.update(b.id, { username: 'alice' }), /already exists/);
  // Moving b to another origin with the same username is fine.
  const moved = vault.update(b.id, { origin: 'https://other.example/' });
  assert.equal(moved.username, 'bob');
  assert.equal(vault.list().length, 2);
  assert.notEqual(a.id, moved.id);
});

test('touch: sets lastUsedAt and persists; unknown id returns null', (t) => {
  const { vault, filePath, box } = makeVault(t);
  const entry = vault.add({ origin: 'https://example.com/', username: 'alice', password: 'pw' });
  assert.equal(entry.lastUsedAt, null);
  sleep(5);
  const touched = vault.touch(entry.id);
  assert.equal(typeof touched.lastUsedAt, 'number');
  assert.ok(touched.lastUsedAt > entry.createdAt);
  assert.equal(touched.password, 'pw');
  assert.equal(touched.updatedAt, entry.updatedAt);
  assert.equal(vault.touch('missing'), null);

  // Persisted: reload in a new vault sees the same lastUsedAt.
  const reloaded = new PasswordVault({ filePath, cryptoBox: box });
  reloaded.load();
  assert.deepEqual(reloaded.list(), [touched]);
});

test('remove: deletes and persists, returns boolean', (t) => {
  const { vault, filePath, box } = makeVault(t);
  const a = vault.add({ origin: 'https://a.example/', username: 'u', password: 'pa' });
  const b = vault.add({ origin: 'https://b.example/', username: 'u', password: 'pb' });
  assert.equal(vault.remove(a.id), true);
  assert.deepEqual(vault.list().map((entry) => entry.id), [b.id]);
  assert.equal(vault.remove(a.id), false);
  assert.equal(vault.remove('never-existed'), false);
  assert.equal(vault.remove(undefined), false);

  const reloaded = new PasswordVault({ filePath, cryptoBox: box });
  reloaded.load();
  assert.deepEqual(reloaded.list().map((entry) => entry.id), [b.id]);
});

test('clear: empties the vault and persists an empty array', (t) => {
  const { vault, filePath, box } = makeVault(t);
  vault.add({ origin: 'https://a.example/', username: 'u1', password: 'p1' });
  vault.add({ origin: 'https://b.example/', username: 'u2', password: 'p2' });
  vault.clear();
  assert.deepEqual(vault.list(), []);
  assert.equal(fs.existsSync(filePath), true);

  const envelope = readEnvelope(filePath);
  assert.equal(envelope.encrypted, true);
  assert.deepEqual(JSON.parse(box.decryptString(Buffer.from(envelope.data, 'base64'))), []);

  const reloaded = new PasswordVault({ filePath, cryptoBox: box });
  reloaded.load();
  assert.deepEqual(reloaded.list(), []);
  // Clearing an already empty vault still succeeds and rewrites the file.
  reloaded.clear();
  assert.deepEqual(readEnvelope(filePath).encrypted, true);
});

test('add rolls back memory and leaves the stored file untouched when persistence fails', (t) => {
  const dir = tempDir(t);
  // A regular file where the vault's parent directory should be makes mkdir fail.
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'not a directory', 'utf8');
  const vault = new PasswordVault({ filePath: path.join(blocker, 'passwords.enc'), cryptoBox: makeFakeCrypto() });
  vault.load();
  assert.throws(() => vault.add({ origin: 'https://example.com/', username: 'alice', password: 'pw' }));
  assert.deepEqual(vault.list(), []);
  assert.equal(vault.isEncrypted(), false);
});

// ----- persistence and encryption -----

test('encrypted save: envelope shape, no plaintext bytes on disk, reload restores entries', (t) => {
  const { vault, filePath, box } = makeVault(t);
  assert.equal(vault.isEncrypted(), false);
  const password = 'hunter2-super-secret-password';
  const username = 'alice@example.com';
  const notes = 'recovery codes in the drawer';
  const entry = vault.add({ origin: 'https://example.com/', username, password, notes });
  assert.equal(vault.isEncrypted(), true);

  const raw = fs.readFileSync(filePath, 'utf8');
  const envelope = JSON.parse(raw);
  assert.deepEqual(Object.keys(envelope).sort(), ['data', 'encrypted', 'v']);
  assert.equal(envelope.v, ENVELOPE_VERSION);
  assert.equal(envelope.encrypted, true);
  assert.equal(typeof envelope.data, 'string');
  assert.ok(Buffer.from(envelope.data, 'base64').length > 0);

  // The file must not leak the password, username, notes or plaintext JSON.
  assert.equal(raw.includes(password), false);
  assert.equal(raw.includes(Buffer.from(password, 'utf8').toString('base64')), false);
  assert.equal(raw.includes(username), false);
  assert.equal(raw.includes(notes), false);
  assert.equal(raw.includes('example.com'), false);
  assert.equal(raw.includes('"password"'), false);
  assert.equal(Buffer.from(envelope.data, 'base64').toString('utf8').includes(password), false);

  // The injected crypto box can decrypt the envelope payload back to the entries.
  const decrypted = JSON.parse(box.decryptString(Buffer.from(envelope.data, 'base64')));
  assert.deepEqual(decrypted, [entry]);

  // Reload with a fresh adapter that shares the same key.
  const reloaded = new PasswordVault({ filePath, cryptoBox: makeFakeCrypto() });
  const loaded = reloaded.load();
  assert.equal(reloaded.isEncrypted(), true);
  assert.deepEqual(loaded, [entry]);
  assert.deepEqual(reloaded.list(), [entry]);

  // Mutations go through the same atomic path and leave no temp files behind.
  reloaded.update(entry.id, { password: 'another-secret' });
  reloaded.touch(entry.id);
  reloaded.add({ origin: 'https://second.example/', username: 'bob', password: 'bob-secret' });
  reloaded.remove(reloaded.list().find((item) => item.username === 'bob').id);
  const siblings = fs.readdirSync(path.dirname(filePath));
  assert.deepEqual(siblings, ['passwords.enc']);

  const again = new PasswordVault({ filePath, cryptoBox: makeFakeCrypto() });
  again.load();
  assert.equal(again.list()[0].password, 'another-secret');
  assert.equal(typeof again.list()[0].lastUsedAt, 'number');
});

test('fallback: crypto unavailable -> unencrypted base64 envelope, reloadable, and re-encrypts later', (t) => {
  const { vault, filePath } = makeVault(t, { cryptoBox: makeUnavailableCrypto() });
  const entry = vault.add({ origin: 'https://example.com/', username: 'alice', password: 'plain-fallback-pw', notes: 'n' });
  assert.equal(vault.isEncrypted(), false);

  const envelope = readEnvelope(filePath);
  assert.equal(envelope.v, ENVELOPE_VERSION);
  assert.equal(envelope.encrypted, false);
  const decoded = Buffer.from(envelope.data, 'base64').toString('utf8');
  assert.deepEqual(JSON.parse(decoded), [entry]);
  assert.equal(JSON.parse(decoded)[0].password, 'plain-fallback-pw');

  // Reload with another unavailable adapter.
  const reloaded = new PasswordVault({ filePath, cryptoBox: makeFakeCrypto({ available: false }) });
  reloaded.load();
  assert.equal(reloaded.isEncrypted(), false);
  assert.deepEqual(reloaded.list(), [entry]);

  // Loading the plaintext-fallback file while encryption IS available works,
  // reports not-encrypted, and the next save upgrades it to encrypted.
  const upgradable = new PasswordVault({ filePath, cryptoBox: makeFakeCrypto() });
  upgradable.load();
  assert.equal(upgradable.isEncrypted(), false);
  assert.deepEqual(upgradable.list(), [entry]);
  upgradable.touch(entry.id);
  assert.equal(upgradable.isEncrypted(), true);
  const upgradedEnvelope = readEnvelope(filePath);
  assert.equal(upgradedEnvelope.encrypted, true);
  assert.equal(JSON.stringify(upgradedEnvelope).includes('plain-fallback-pw'), false);
});

test('fallback: cryptoBox with a throwing isAvailable() is treated as unavailable', (t) => {
  const dir = tempDir(t);
  const filePath = path.join(dir, 'passwords.enc');
  const throwingBox = {
    isAvailable() { throw new Error('safeStorage exploded'); },
    encryptString() { throw new Error('should not be called'); },
    decryptString() { throw new Error('should not be called'); },
  };
  const vault = new PasswordVault({ filePath, cryptoBox: throwingBox });
  vault.load();
  vault.add({ origin: 'https://example.com/', username: 'alice', password: 'pw' });
  assert.equal(vault.isEncrypted(), false);
  assert.equal(readEnvelope(filePath).encrypted, false);
});

test('fallback: no cryptoBox at all behaves like unavailable encryption', (t) => {
  const dir = tempDir(t);
  const filePath = path.join(dir, 'passwords.enc');
  const vault = new PasswordVault({ filePath });
  vault.load();
  const entry = vault.add({ origin: 'https://example.com/', username: 'alice', password: 'pw' });
  assert.equal(vault.isEncrypted(), false);
  assert.equal(readEnvelope(filePath).encrypted, false);
  const reloaded = new PasswordVault({ filePath, cryptoBox: null });
  assert.deepEqual(reloaded.load(), [entry]);
});

test('load: encrypted file with encryption unavailable or wrong key -> empty, no throw', (t) => {
  const { vault, filePath } = makeVault(t);
  vault.add({ origin: 'https://example.com/', username: 'alice', password: 'secret' });

  const unavailable = new PasswordVault({ filePath, cryptoBox: makeUnavailableCrypto() });
  assert.deepEqual(unavailable.load(), []);
  assert.deepEqual(unavailable.list(), []);
  assert.equal(unavailable.isEncrypted(), false);

  const wrongKey = new PasswordVault({ filePath, cryptoBox: makeFakeCrypto({ key: 'a-completely-different-key' }) });
  assert.deepEqual(wrongKey.load(), []);
  assert.equal(wrongKey.isEncrypted(), false);

  const noBox = new PasswordVault({ filePath });
  assert.deepEqual(noBox.load(), []);
});

test('load: missing, corrupt, truncated or tampered files yield an empty vault without throwing', (t) => {
  const { vault, filePath } = makeVault(t);
  vault.add({ origin: 'https://example.com/', username: 'alice', password: 'secret' });

  // A fresh path that does not exist yet.
  const missing = new PasswordVault({ filePath: path.join(tempDir(t), 'passwords.enc'), cryptoBox: makeFakeCrypto() });
  assert.deepEqual(missing.load(), []);
  assert.equal(missing.isEncrypted(), false);

  const cases = [
    'not json at all',
    '{ "v": 1, "encrypted": true, "data": ',
    '',
    'null',
    '[]',
    '"just a string"',
    JSON.stringify({ v: 2, encrypted: false, data: plainEnvelope([]).data }),
    JSON.stringify({ v: 1, encrypted: 'yes', data: plainEnvelope([]).data }),
    JSON.stringify({ v: 1, encrypted: true }),
    JSON.stringify({ v: 1, encrypted: false, data: 42 }),
    JSON.stringify({ v: 1, encrypted: false, data: '!!!not-valid-base64!!!' }),
    // Valid base64, but the decoded payload is not a JSON array.
    JSON.stringify({ v: 1, encrypted: false, data: Buffer.from('{"not":"an array"}', 'utf8').toString('base64') }),
    JSON.stringify({ v: 1, encrypted: false, data: Buffer.from('[1,2,', 'utf8').toString('base64') }),
    // Encrypted flag set, but the payload is garbage for the cipher.
    JSON.stringify({ v: 1, encrypted: true, data: Buffer.from('garbage-not-ciphertext', 'utf8').toString('base64') }),
  ];
  for (const content of cases) {
    fs.writeFileSync(filePath, content, 'utf8');
    const reader = new PasswordVault({ filePath, cryptoBox: makeFakeCrypto() });
    let loaded;
    assert.doesNotThrow(() => { loaded = reader.load(); }, `should not throw for ${content.slice(0, 40)}`);
    assert.deepEqual(loaded, [], `should be empty for ${content.slice(0, 40)}`);
    assert.deepEqual(reader.list(), []);
    assert.equal(reader.isEncrypted(), false);
  }
});

test('load: decrypts a hand-built encrypted envelope and validates entries defensively', (t) => {
  const { dir, box } = makeVault(t);
  const filePath = path.join(dir, 'mixed.enc');
  const stored = [
    { id: 'keep-1', origin: 'HTTPS://Keep.Example/path?x=1', site: '  ', username: 7, password: 'pw-1', notes: 5, createdAt: 'nope', updatedAt: null, lastUsedAt: 'bad' },
    { id: 'keep-1', origin: 'https://duplicate-id.example/', username: 'dup', password: 'pw-dup' },
    { id: 'keep-2', origin: 'https://www.second.example/', site: 'Second Site', username: 'bob', password: 'pw-2', notes: 'hello', createdAt: 100, updatedAt: 200, lastUsedAt: 300 },
    { id: 'no-password', origin: 'https://nopass.example/', username: 'x', password: '' },
    { id: 'bad-origin', origin: 'ftp://example.com/', username: 'x', password: 'pw' },
    { origin: 'https://generated-id.example/', username: 'carol', password: 'pw-3' },
    null, 'string', 42, [], {},
  ];
  const ciphertext = box.encryptString(JSON.stringify(stored));
  writeEnvelope(filePath, { v: 1, encrypted: true, data: ciphertext.toString('base64') });

  const vault = new PasswordVault({ filePath, cryptoBox: box });
  const loaded = vault.load();
  assert.equal(vault.isEncrypted(), true);
  assert.equal(loaded.length, 3);

  const first = loaded.find((entry) => entry.id === 'keep-1');
  assert.equal(first.origin, 'https://keep.example');
  assert.equal(first.site, 'keep.example');
  assert.equal(first.username, '');
  assert.equal(first.password, 'pw-1');
  assert.equal(first.notes, '');
  assert.equal(typeof first.createdAt, 'number');
  assert.equal(first.updatedAt, first.createdAt);
  assert.equal(first.lastUsedAt, null);

  const second = loaded.find((entry) => entry.id === 'keep-2');
  assert.equal(second.site, 'Second Site');
  assert.equal(second.origin, 'https://www.second.example');
  assert.equal(second.createdAt, 100);
  assert.equal(second.updatedAt, 200);
  assert.equal(second.lastUsedAt, 300);

  const third = loaded.find((entry) => entry.username === 'carol');
  assert.match(third.id, /^[0-9a-f]{24}$/);
  assert.equal(third.site, 'generated-id.example');
  assert.equal(third.password, 'pw-3');
  assert.equal(third.notes, '');
  assert.equal(third.lastUsedAt, null);

  // Defensive filtering is not persisted until the next mutation; after one,
  // the cleaned entries round-trip.
  vault.touch(second.id);
  const reloaded = new PasswordVault({ filePath, cryptoBox: box });
  const afterReload = reloaded.load();
  assert.equal(afterReload.length, 3);
  assert.deepEqual(afterReload.map((entry) => entry.id).sort(), [first.id, second.id, third.id].sort());
  assert.equal(afterReload.find((entry) => entry.id === second.id).lastUsedAt >= 300, true);
});

test('load: unencrypted envelope entries with missing optional fields get defaults', (t) => {
  const { dir } = makeVault(t);
  const filePath = path.join(dir, 'plain.enc');
  writeEnvelope(filePath, plainEnvelope([
    { origin: 'https://one.example/', password: 'pw-one', username: 'u' },
    { id: 'fixed', origin: 'https://www.two.example/x', password: 'pw-two' },
  ]));
  const vault = new PasswordVault({ filePath, cryptoBox: makeUnavailableCrypto() });
  const loaded = vault.load();
  assert.equal(vault.isEncrypted(), false);
  assert.equal(loaded.length, 2);
  const one = loaded.find((entry) => entry.origin === 'https://one.example');
  assert.equal(one.site, 'one.example');
  assert.equal(one.notes, '');
  assert.equal(one.lastUsedAt, null);
  assert.equal(typeof one.createdAt, 'number');
  assert.equal(one.createdAt, one.updatedAt);
  assert.match(one.id, /^[0-9a-f]{24}$/);
  const two = loaded.find((entry) => entry.id === 'fixed');
  assert.equal(two.site, 'two.example');
  assert.equal(two.username, '');
});

test('load: deleting or replacing the file between loads resets in-memory state', (t) => {
  const { vault, filePath } = makeVault(t);
  vault.add({ origin: 'https://example.com/', username: 'alice', password: 'pw' });
  assert.equal(vault.list().length, 1);
  fs.rmSync(filePath);
  assert.deepEqual(vault.load(), []);
  assert.deepEqual(vault.list(), []);
  assert.equal(vault.isEncrypted(), false);

  vault.add({ origin: 'https://example.com/', username: 'alice', password: 'pw' });
  fs.writeFileSync(filePath, 'corrupted', 'utf8');
  assert.deepEqual(vault.load(), []);
  assert.equal(vault.isEncrypted(), false);
});

test('parsePasswordsCsv: Chrome + Firefox headers, quoted fields, CRLF, BOM', () => {
  const chromeCsv = '\uFEFFname,url,username,password,note\r\n'
    + 'Example,https://example.com/login,alice,"p,w""ord","note, with comma"\r\n'
    + 'Plain,https://plain.example/,bob,pw2,';
  assert.deepEqual(parsePasswordsCsv(chromeCsv), [
    { name: 'Example', url: 'https://example.com/login', username: 'alice', password: 'p,w"ord', note: 'note, with comma' },
    { name: 'Plain', url: 'https://plain.example/', username: 'bob', password: 'pw2', note: '' },
  ]);

  // Firefox export header order differs; columns are matched by name.
  const firefoxCsv = 'url,username,password,httpRealm,formActionOrigin,guid,timeCreated\n'
    + 'https://moz.example/,carol,fx-pw,,,,';
  assert.deepEqual(parsePasswordsCsv(firefoxCsv), [
    { name: '', url: 'https://moz.example/', username: 'carol', password: 'fx-pw', note: '' },
  ]);

  assert.throws(() => parsePasswordsCsv('a,b,c\n1,2,3'), /Not a passwords CSV/);
  assert.throws(() => parsePasswordsCsv(''), /Not a passwords CSV/);
  assert.throws(() => parsePasswordsCsv(42), /too large/);
  assert.throws(() => parsePasswordsCsv('x'.repeat(5000001)), /too large/);
});

test('importCsv: adds, updates changed, skips unchanged and invalid rows, persists once', (t) => {
  const { vault, filePath, box } = makeVault(t);
  const existing = vault.add({ origin: 'https://example.com/', username: 'alice', password: 'old-pw', notes: 'keep' });

  const csv = [
    'name,url,username,password,note',
    'Example,https://example.com/login,alice,new-pw,', // changed password -> updated
    'Example,https://EXAMPLE.com/,alice,new-pw,keep', // now identical -> unchanged
    'New Site,https://new.example/signin,dave,"pw,with""quote",n1', // added
    'Bare Host,bare.example.org,erin,pw-erin,', // bare host -> https, added
    'App Login,android://com.example.app/,frank,pw-frank,', // app login -> invalid
    'No Password,https://empty.example/,grace,,', // empty password -> invalid
    'Bad Url,not a url,heidi,pw-heidi,', // invalid
  ].join('\n');

  const counts = vault.importCsv(csv);
  assert.deepEqual(counts, { added: 2, updated: 1, unchanged: 1, invalid: 3, total: 7 });

  const list = vault.list();
  assert.equal(list.length, 3);
  const alice = list.find((e) => e.username === 'alice');
  assert.equal(alice.id, existing.id, 'update keeps the existing entry id');
  assert.equal(alice.password, 'new-pw');
  assert.equal(alice.notes, 'keep', 'empty imported note keeps existing notes');
  assert.ok(alice.updatedAt >= existing.updatedAt);

  const dave = list.find((e) => e.username === 'dave');
  assert.equal(dave.origin, 'https://new.example');
  assert.equal(dave.site, 'New Site');
  assert.equal(dave.password, 'pw,with"quote');
  assert.equal(dave.notes, 'n1');

  const erin = list.find((e) => e.username === 'erin');
  assert.equal(erin.origin, 'https://bare.example.org');
  assert.equal(erin.site, 'Bare Host');

  // Everything persisted in the encrypted envelope; no plaintext on disk.
  const raw = fs.readFileSync(filePath, 'utf8');
  assert.equal(raw.includes('new-pw'), false);
  const reloaded = new PasswordVault({ filePath, cryptoBox: box });
  reloaded.load();
  assert.deepEqual(reloaded.list(), list);

  // Re-importing the same file is a no-op (unchanged/invalid only).
  const again = vault.importCsv(csv);
  assert.deepEqual(again, { added: 0, updated: 0, unchanged: 4, invalid: 3, total: 7 });
});

test('importCsv: rejects non-passwords CSV without mutating the vault', (t) => {
  const { vault } = makeVault(t);
  vault.add({ origin: 'https://example.com/', username: 'alice', password: 'pw' });
  assert.throws(() => vault.importCsv('foo,bar\n1,2'), /Not a passwords CSV/);
  assert.equal(vault.list().length, 1);
});

test('constructor requires a filePath', () => {
  assert.throws(() => new PasswordVault(), /filePath/);
  assert.throws(() => new PasswordVault({}), /filePath/);
  assert.throws(() => new PasswordVault({ filePath: '   ' }), /filePath/);
});
