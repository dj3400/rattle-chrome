'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildBookmarksHtml, parseBookmarksHtml } = require('../src/main/bookmarks-transfer');

const NOW = 1735689600; // 2025-01-01T00:00:00Z

test('export writes the Netscape header and root folders', () => {
  const html = buildBookmarksHtml([
    { url: 'https://example.com/', title: 'Example', folder: 'Bookmarks bar', dateAdded: NOW * 1000 },
  ], { nowSeconds: NOW });
  assert.match(html, /<!DOCTYPE NETSCAPE-Bookmark-file-1>/);
  assert.match(html, /<H3 ADD_DATE="1735689600">Bookmarks bar<\/H3>/);
  assert.match(html, /<A HREF="https:\/\/example\.com\/" ADD_DATE="1735689600">Example<\/A>/);
  assert.match(html, /Other bookmarks/);
  assert.match(html, /Mobile bookmarks/);
});

test('export nests subfolders and escapes markup', () => {
  const html = buildBookmarksHtml([
    { url: 'https://a.test/?x=1&y="2"', title: 'A <B> & C', folder: 'Bookmarks bar/Work/Dev', dateAdded: NOW * 1000 },
  ], { nowSeconds: NOW });
  assert.match(html, /<H3 ADD_DATE="1735689600">Work<\/H3>/);
  assert.match(html, /<H3 ADD_DATE="1735689600">Dev<\/H3>/);
  assert.match(html, /HREF="https:\/\/a\.test\/\?x=1&amp;y=&quot;2&quot;"/);
  assert.match(html, />A &lt;B&gt; &amp; C<\/A>/);
});

test('export tolerates junk entries and missing dates', () => {
  const html = buildBookmarksHtml([null, {}, { url: 'https://b.test/' }], { nowSeconds: NOW });
  assert.match(html, /<A HREF="https:\/\/b\.test\/" ADD_DATE="1735689600">https:\/\/b\.test\/<\/A>/);
});

test('round trip: parse(export(x)) preserves url/title/folder/date', () => {
  const input = [
    { url: 'https://example.com/', title: 'Example', folder: 'Bookmarks bar', dateAdded: NOW * 1000 + 999 },
    { url: 'https://dev.test/', title: 'Dev Docs', folder: 'Bookmarks bar/Work/Dev', dateAdded: (NOW - 60) * 1000 },
    { url: 'https://other.test/', title: 'Loose', folder: 'Random Stuff', dateAdded: (NOW - 120) * 1000 },
    { url: 'https://m.test/', title: 'Mobile', folder: 'Mobile bookmarks', dateAdded: (NOW - 180) * 1000 },
  ];
  const parsed = parseBookmarksHtml(buildBookmarksHtml(input, { nowSeconds: NOW }));
  assert.deepEqual(parsed, [
    { url: 'https://example.com/', title: 'Example', folder: 'Bookmarks bar', dateAdded: NOW * 1000 },
    { url: 'https://dev.test/', title: 'Dev Docs', folder: 'Bookmarks bar/Work/Dev', dateAdded: (NOW - 60) * 1000 },
    { url: 'https://other.test/', title: 'Loose', folder: 'Other bookmarks/Random Stuff', dateAdded: (NOW - 120) * 1000 },
    { url: 'https://m.test/', title: 'Mobile', folder: 'Mobile bookmarks', dateAdded: (NOW - 180) * 1000 },
  ]);
});

test('import parses a Chrome-shaped file (capitalized roots, entities, loose links)', () => {
  const chromeFile = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<TITLE>Bookmarks</TITLE>',
    '<DL><p>',
    '    <DT><H3 ADD_DATE="1700000000">Bookmarks Bar</H3>',
    '    <DL><p>',
    '        <DT><A HREF="https://example.org/" ADD_DATE="1700000100">Ex &amp; Co</A>',
    '        <DT><H3 ADD_DATE="1700000200">Sub</H3>',
    '        <DL><p>',
    '            <DT><A HREF="https://sub.test/?a=1&amp;b=2" ADD_DATE="1700000300">S</A>',
    '        </DL><p>',
    '    </DL><p>',
    '    <DT><A HREF="https://loose.test/" ADD_DATE="1700000400">Loose</A>',
    '</DL><p>',
  ].join('\n');
  assert.deepEqual(parseBookmarksHtml(chromeFile), [
    { url: 'https://example.org/', title: 'Ex & Co', folder: 'Bookmarks bar', dateAdded: 1700000100000 },
    { url: 'https://sub.test/?a=1&b=2', title: 'S', folder: 'Bookmarks bar/Sub', dateAdded: 1700000300000 },
    { url: 'https://loose.test/', title: 'Loose', folder: 'Other bookmarks', dateAdded: 1700000400000 },
  ]);
});

test('import of empty or garbage input yields no entries', () => {
  assert.deepEqual(parseBookmarksHtml(''), []);
  assert.deepEqual(parseBookmarksHtml('<html><body>nope</body></html>'), []);
  assert.deepEqual(parseBookmarksHtml(null), []);
});
