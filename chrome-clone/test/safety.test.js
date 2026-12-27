'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const safety = require('../src/main/safety');

test('dangerous download filenames are detected', () => {
  for (const name of ['setup.exe', 'invoice.PDF.EXE', 'script.bat', 'installer.msi', 'run.ps1', 'archive.apk', 'tool.dll', 'file.exe.']) {
    assert.equal(safety.isDangerousFilename(name), true, name);
  }
  for (const name of ['report.pdf', 'photo.png', 'archive.zip', 'notes.txt', 'noextension', '']) {
    assert.equal(safety.isDangerousFilename(name), false, name);
  }
});

test('normalizeMatchUrl canonicalizes http(s) URLs', () => {
  assert.equal(safety.normalizeMatchUrl('HTTP://Example.COM/Path?A=1#frag'), 'http://example.com/Path?A=1');
  assert.equal(safety.normalizeMatchUrl('https://example.com'), 'https://example.com/');
  assert.equal(safety.normalizeMatchUrl('https://example.com:8443/a'), 'https://example.com:8443/a');
  assert.equal(safety.normalizeMatchUrl('javascript:alert(1)'), '');
  assert.equal(safety.normalizeMatchUrl('not a url'), '');
});

test('parseThreatFeed keeps unique http(s) URLs and ignores comments', () => {
  const text = '# comment\nhttp://phish.example/login\n\nhttps://phish.example/a\nhttp://phish.example/login\nftp://bad.example/x\n';
  assert.deepEqual(safety.parseThreatFeed(text), ['http://phish.example/login', 'https://phish.example/a']);
});

test('classifyUrl matches full URL and URL without query', () => {
  const index = safety.buildThreatIndex([
    'http://phish.example/login',
    'https://bad.example/landing',
    'https://exact.example/page?x=1',
  ]);
  assert.deepEqual(safety.classifyUrl('http://phish.example/login', index), { reason: 'phishing', source: 'feed' });
  assert.deepEqual(safety.classifyUrl('https://bad.example/landing?x=1', index), { reason: 'phishing', source: 'feed' });
  assert.deepEqual(safety.classifyUrl('https://bad.example/landing?utm=2', index), { reason: 'phishing', source: 'feed' });
  assert.deepEqual(safety.classifyUrl('https://exact.example/page?x=1', index), { reason: 'phishing', source: 'feed' });
  assert.equal(safety.classifyUrl('https://exact.example/page?x=2', index), null);
  assert.equal(safety.classifyUrl('https://good.example/', index), null);
  assert.equal(safety.classifyUrl('http://phish.example/login/extra', index), null);
  assert.equal(safety.classifyUrl('chrome://newtab/', index), null);
  assert.equal(safety.classifyUrl('http://phish.example/login', null), null);
});

test('threat list persists, reloads and survives corrupt files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-safety-'));
  const file = path.join(dir, 'threat-list.json');
  try {
    const empty = safety.loadThreatList(file);
    assert.equal(empty.urls.length, 0);
    const saved = safety.saveThreatList(file, { source: 'openphish', urls: ['http://phish.example/login', 'http://phish.example/login', 'nope'] });
    assert.equal(saved.urls.length, 1);
    assert.ok(safety.classifyUrl('http://phish.example/login', saved.index));
    const loaded = safety.loadThreatList(file);
    assert.equal(loaded.source, 'openphish');
    assert.equal(loaded.urls.length, 1);
    assert.ok(safety.classifyUrl('http://phish.example/login', loaded.index));
    fs.writeFileSync(file, '{corrupt', 'utf8');
    assert.equal(safety.loadThreatList(file).urls.length, 0);
    const oversized = path.join(dir, 'oversized.json');
    fs.writeFileSync(oversized, JSON.stringify({ urls: ['http://a.example/x'] }), 'utf8');
    assert.equal(safety.loadThreatList(oversized, 16).urls.length, 0, 'oversized cache files are rejected before reading');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('shouldRefresh enforces max age and handles clock skew', () => {
  const now = 1_700_000_000_000;
  assert.equal(safety.shouldRefresh({ updatedAt: 0 }, now), true);
  assert.equal(safety.shouldRefresh({ updatedAt: now - 1000 }, now), false);
  assert.equal(safety.shouldRefresh({ updatedAt: now - safety.FEED_MAX_AGE_MS - 1 }, now), true);
  assert.equal(safety.shouldRefresh({ updatedAt: now + 60 * 60 * 1000 }, now), true);
});

test('fetchThreatFeed parses a feed response and rejects HTTP errors', async () => {
  const okFetch = async () => new Response('http://a.example/x\nhttps://b.example/y\n', { status: 200 });
  assert.deepEqual(await safety.fetchThreatFeed({ fetchImpl: okFetch }), ['http://a.example/x', 'https://b.example/y']);
  const badFetch = async () => ({ ok: false, status: 503, text: async () => '' });
  await assert.rejects(() => safety.fetchThreatFeed({ fetchImpl: badFetch }), /failed \(503\)/);
});

test('fetchThreatFeed streams with a byte cap and never buffers the whole response', async () => {
  let textCalled = false;
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from('http://a.example/'.padEnd(64, 'x')));
    },
    cancel() { cancelled = true; },
  });
  const response = new Response(body, { status: 200 });
  response.text = async () => { textCalled = true; return 'http://a.example/x'; };
  await assert.rejects(
    () => safety.fetchThreatFeed({ fetchImpl: async () => response, maxBytes: 32 }),
    /too large|could not be read/i,
  );
  assert.equal(textCalled, false, 'response.text() must not allocate an unbounded body');
  assert.equal(cancelled, true, 'the oversized response body is cancelled');
});
