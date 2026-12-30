'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mapPrintOptions, parsePrintRanges } = require('../src/main/print-options');

test('parsePrintRanges parses singles and ranges (1-based in, 0-based out)', () => {
  assert.deepEqual(parsePrintRanges('1-3, 5'), [{ from: 0, to: 2 }, { from: 4, to: 4 }]);
  assert.deepEqual(parsePrintRanges(' 2 - 4 '), [{ from: 1, to: 3 }]);
  assert.equal(parsePrintRanges(''), null);
  assert.equal(parsePrintRanges('abc'), null);
  assert.deepEqual(parsePrintRanges('0-0'), [{ from: 0, to: 0 }]);
});

test('mapPrintOptions defaults: Letter portrait color, default margins', () => {
  const { pdf, print } = mapPrintOptions({});
  assert.equal(pdf.pageSize, 'Letter');
  assert.equal(pdf.landscape, false);
  assert.equal(pdf.color, true);
  assert.equal(pdf.printBackground, true);
  assert.deepEqual(pdf.margins, { marginType: 'default' });
  assert.equal(print.copies, 1);
  assert.equal('duplexMode' in print, false);
  assert.equal('header' in print, false);
});

test('mapPrintOptions maps paper, margins presets and copies clamp', () => {
  assert.equal(mapPrintOptions({ paper: 'A4' }).pdf.pageSize, 'A4');
  assert.deepEqual(mapPrintOptions({ margins: 'none' }).pdf.margins, { marginType: 'none' });
  assert.deepEqual(mapPrintOptions({ margins: 'minimum' }).print.margins,
    { marginType: 'custom', top: 19, bottom: 19, left: 19, right: 19 });
  assert.equal(mapPrintOptions({ copies: 5000 }).print.copies, 999);
  assert.equal(mapPrintOptions({ copies: 0 }).print.copies, 1);
});

test('mapPrintOptions passes page ranges only in range mode', () => {
  const r = mapPrintOptions({ pagesMode: 'range', pageRange: '1-2' });
  assert.deepEqual(r.pdf.pageRanges, [{ from: 0, to: 1 }]);
  assert.deepEqual(r.print.pageRanges, [{ from: 0, to: 1 }]);
  assert.equal('pageRanges' in mapPrintOptions({ pagesMode: 'all', pageRange: '1-2' }).pdf, false);
});

test('duplex maps to Electron duplexMode on the printer path only', () => {
  assert.equal(mapPrintOptions({ duplex: 'long' }).print.duplexMode, 'longEdge');
  assert.equal(mapPrintOptions({ duplex: 'short' }).print.duplexMode, 'shortEdge');
  assert.equal(mapPrintOptions({ duplex: 'single' }).print.duplexMode, 'simplex');
  assert.equal('duplexMode' in mapPrintOptions({ duplex: 'long' }).pdf, false);
  assert.equal('duplexMode' in mapPrintOptions({ duplex: 'bogus' }).print, false);
});

test('headersFooters passes title/url strings to the printer path only', () => {
  const { pdf, print } = mapPrintOptions({ headersFooters: true, headerTitle: 'My Page', headerUrl: 'https://example.com/' });
  assert.equal(print.header, 'My Page');
  assert.equal(print.footer, 'https://example.com/');
  assert.equal('header' in pdf, false);
  const off = mapPrintOptions({ headerTitle: 'My Page' });
  assert.equal('header' in off.print, false);
});
