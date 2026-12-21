'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const update = require('../src/main/update-service');

test('compareVersions orders semantic versions', () => {
  assert.equal(update.compareVersions('0.2.0', '0.1.0'), 1);
  assert.equal(update.compareVersions('0.1.0', '0.1.0'), 0);
  assert.equal(update.compareVersions('0.1.0', '0.1.1'), -1);
  assert.equal(update.compareVersions('v1.10.0', '1.2.9'), 1);
  assert.equal(update.compareVersions('1.0', '1.0.0'), 0);
  assert.equal(update.compareVersions('1.0.0+abc', '1.0.0'), 0);
});

test('parseFeed validates version, URL and hash', () => {
  const feed = update.parseFeed({ version: 'v0.2.0', url: 'https://example.com/RattleChrome.exe', sha256: 'A'.repeat(64), notes: 'Fixes' });
  assert.equal(feed.version, '0.2.0');
  assert.equal(feed.url, 'https://example.com/RattleChrome.exe');
  assert.equal(feed.sha256, 'a'.repeat(64));
  assert.equal(feed.notes, 'Fixes');
  assert.throws(() => update.parseFeed({ version: 'nope' }), /invalid version/);
  assert.throws(() => update.parseFeed({ version: '1.0.0', url: 'file:///etc/passwd' }), /invalid download URL/);
  assert.throws(() => update.parseFeed(null), /not valid JSON/);
});

test('checkForUpdate reports not configured without a feed URL', async () => {
  const result = await update.checkForUpdate({ feedUrl: '', currentVersion: '0.1.0', fetchImpl: async () => { throw new Error('should not fetch'); } });
  assert.deepEqual(result, { configured: false, available: false, currentVersion: '0.1.0', version: '', url: '', sha256: '', notes: '' });
});

test('checkForUpdate and downloadUpdate work against a real local HTTP server', async () => {
  const http = require('node:http');
  const payload = Buffer.from('fake-installer-bytes');
  const digest = crypto.createHash('sha256').update(payload).digest('hex');
  const server = http.createServer((req, res) => {
    if (req.url === '/feed.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '0.2.0', url: `http://127.0.0.1:${server.address().port}/RattleChrome-0.2.0.exe`, sha256: digest, notes: 'Test release' }));
      return;
    }
    if (req.url === '/RattleChrome-0.2.0.exe') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(payload);
      return;
    }
    res.writeHead(404);
    res.end('missing');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-update-'));
  try {
    const result = await update.checkForUpdate({ feedUrl: `${base}/feed.json`, currentVersion: '0.1.0' });
    assert.equal(result.configured, true);
    assert.equal(result.available, true);
    assert.equal(result.version, '0.2.0');
    assert.equal(result.url, `${base}/RattleChrome-0.2.0.exe`);
    assert.equal(result.sha256, digest);

    const upToDate = await update.checkForUpdate({ feedUrl: `${base}/feed.json`, currentVersion: '0.2.0' });
    assert.equal(upToDate.available, false);
    assert.equal(upToDate.url, '');

    const dest = path.join(dir, 'RattleChrome-0.2.0.exe');
    const downloaded = await update.downloadUpdate({ url: result.url, sha256: result.sha256, destPath: dest });
    assert.equal(downloaded.bytes, payload.length);
    assert.deepEqual(fs.readFileSync(dest), payload);

    await assert.rejects(
      () => update.downloadUpdate({ url: result.url, sha256: '0'.repeat(64), destPath: path.join(dir, 'bad.exe') }),
      /SHA-256 verification/
    );
    assert.equal(fs.existsSync(path.join(dir, 'bad.exe')), false);
    assert.equal(update.updateFileName('0.2.0', result.url), 'RattleChrome-0.2.0.exe');
    assert.equal(update.updateFileName('0.2.0', `${base}/download`), 'RattleChrome-0.2.0.exe');
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('checkForUpdate surfaces HTTP and JSON errors', async () => {
  const badStatus = async () => ({ ok: false, status: 500, json: async () => ({}) });
  await assert.rejects(() => update.checkForUpdate({ feedUrl: 'http://x/feed', currentVersion: '0.1.0', fetchImpl: badStatus }), /HTTP 500/);
  const badJson = async () => ({ ok: true, status: 200, json: async () => { throw new Error('bad'); } });
  await assert.rejects(() => update.checkForUpdate({ feedUrl: 'http://x/feed', currentVersion: '0.1.0', fetchImpl: badJson }), /not valid JSON/);
});
