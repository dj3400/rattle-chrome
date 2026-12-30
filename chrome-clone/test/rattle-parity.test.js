'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { resolveInput } = require('../src/shared/url');
const { parseCoreOutput, unescapeCoreField } = require('../src/shared/core-protocol');

const CORE_EXE = path.resolve(__dirname, '..', '..', 'rattle-core', 'bin', 'rattle-browser-core.exe');
const RATTLE_EXE = path.resolve(__dirname, '..', '..', 'rattle-core', 'bin', 'rattle-browser-core.rattle.exe');
const HAVE_CORE = fs.existsSync(CORE_EXE);
const HAVE_RATTLE = fs.existsSync(RATTLE_EXE);

// The same vectors are exercised by the Rust unit tests in rattle-core/src/core.rs.
const VECTORS = [
  '',
  '   ',
  'chrome://newtab',
  'chrome://history',
  'chrome://settings/privacy',
  'chrome://settings/#privacy',
  'chrome://settings?section=privacy',
  'chrome://downloads?q=1',
  'CHROME://Bookmarks',
  'chrome://omnibox',
  'rattle://version/',
  'about:newtab',
  'about:blank/',
  'https://example.com/a?b=1#c',
  'http://localhost:3000/x',
  'https://example.com/path with space',
  'file:///C:/Users/test.html',
  'file:C:/Users/test.html',
  'view-source:https://example.com',
  'view-source://example.com',
  'ftp://example.com/file',
  'localhost',
  'localhost:8080/test',
  '127.0.0.1:5000',
  '127.0.0.1',
  '999.1.1.1',
  '[::1]:8080',
  '[::1]',
  'example.com',
  'EXAMPLE.COM',
  'example.com.',
  'example.com:8080',
  'sub.example.co.uk/path?q=1',
  'hello world',
  'cute cats',
  'café ☕',
  'user@example.com',
  '1.5',
  'example',
  'javascript:alert(1)',
  'a\tb\nc\\d',
  'what.is.this?',
  'xn--bcher-kva.example',
  'foo.bar/baz#frag',
  'foo_bar.example.com',
  'foo--bar.example.com',
  'foo..bar.com',
  'a'.repeat(70) + '.com',
];

test('Rust-dialect core binary exists and passes its self-test', { skip: !HAVE_CORE && 'rattle-browser-core.exe has not been built' }, () => {
  const result = spawnSync(CORE_EXE, ['self-test'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'ok');
});

test('JS resolver and the Rattle-dialect core agree on every vector', { skip: !HAVE_CORE && 'rattle-browser-core.exe has not been built' }, () => {
  for (const input of VECTORS) {
    const js = resolveInput(input);
    const result = spawnSync(CORE_EXE, ['resolve', input], { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 0, `core failed for ${JSON.stringify(input)}: ${result.stderr}`);
    // Electron's main process decodes the core output with parseCoreOutput, so
    // the parity test exercises the exact production parser (including empty
    // trailing query fields and backslash escapes).
    const core = parseCoreOutput(result.stdout);
    assert.ok(core, `protocol parse failed for ${JSON.stringify(input)}: ${JSON.stringify(result.stdout)}`);
    assert.deepEqual(core, js, `mismatch for ${JSON.stringify(input)}`);
  }
});

test('Rattle-compiled core binary exists and passes self-test', { skip: !HAVE_RATTLE && 'rattle-browser-core.rattle.exe has not been built' }, () => {
  const result = spawnSync(RATTLE_EXE, ['self-test'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'ok');
});

test('Rattle-compiled core agrees with the JS resolver on every vector', { skip: !HAVE_RATTLE && 'rattle-browser-core.rattle.exe has not been built' }, () => {
  for (const input of VECTORS) {
    const js = resolveInput(input);
    const result = spawnSync(RATTLE_EXE, ['resolve', input], { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 0, `Rattle core failed for ${JSON.stringify(input)}: ${result.stderr}`);
    const core = parseCoreOutput(result.stdout);
    assert.ok(core, `protocol parse failed for ${JSON.stringify(input)}: ${JSON.stringify(result.stdout)}`);
    assert.deepEqual(core, js, `mismatch for ${JSON.stringify(input)}`);
  }
});

test('core protocol parser keeps an empty trailing query field', { skip: !HAVE_CORE && 'rattle-browser-core.exe has not been built' }, () => {
  const result = spawnSync(CORE_EXE, ['resolve', 'example.com'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  const raw = result.stdout.replace(/\r?\n$/, '');
  assert.equal(raw.split('\t').length, 5, 'core emits five TSV fields even when query is empty');
  const parsed = parseCoreOutput(result.stdout);
  assert.deepEqual(parsed, {
    kind: 'url', page: '', url: 'https://example.com', displayUrl: 'example.com', query: '',
  });
});

test('batch protocol handles embedded tabs and newlines', { skip: !HAVE_CORE && 'rattle-browser-core.exe has not been built' }, () => {
  const lines = ['hello world', 'a\\tb\\nc\\\\d', 'example.com'].join('\n') + '\n';
  const result = spawnSync(CORE_EXE, ['batch'], { input: lines, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  // Split on real newlines only; trimEnd() would strip the trailing tab that
  // represents an empty query field on rows like `example.com`.
  const rows = result.stdout.split(/\r?\n/).filter((line) => line.length > 0);
  assert.equal(rows.length, 3);
  const parsed = rows.map((row) => parseCoreOutput(row));
  assert.equal(parsed[0].kind, 'search');
  assert.equal(parsed[1].query, 'a\tb\nc\\d');
  assert.equal(unescapeCoreField('x\\ty'), 'x\ty');
  assert.equal(parsed[2].url, 'https://example.com');
});
