'use strict';

// Unit tests for src/main/breach-check.js. Run with:
//   node --test test/breach-check.test.js
//
// All network access is faked: the fetch double records the request URL so
// tests can prove only the 5-char k-anonymity prefix ever leaves the module.

const test = require('node:test');
const assert = require('node:assert/strict');

const { sha1Hex, parseRangeCount, checkPasswordBreach, RANGE_ENDPOINT } = require('../src/main/breach-check');

// SHA-1('password') = 5BAA61E4C9B93F3F0682250B6CF8331B7EE68FD8 (well-known).
const PASSWORD_HASH = '5BAA61E4C9B93F3F0682250B6CF8331B7EE68FD8';
const PASSWORD_SUFFIX = PASSWORD_HASH.slice(5);

function fakeFetch(body, { ok = true, status = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok, status, text: async () => body };
  };
  return { fetchImpl, calls };
}

test('sha1Hex: uppercase hex digest', () => {
  assert.equal(sha1Hex('password'), PASSWORD_HASH);
  assert.equal(sha1Hex(''), 'DA39A3EE5E6B4B0D3255BFEF95601890AFD80709');
});

test('parseRangeCount: finds suffix case-insensitively, 0 when absent or malformed', () => {
  const body = [
    '003CD215739D7C1B2218670D26F81408237:2',
    `${PASSWORD_SUFFIX}:52373976`,
    '00658BFD1E05761042698D19D32CD9F1A8F:15',
    '',
  ].join('\r\n');
  assert.equal(parseRangeCount(body, PASSWORD_SUFFIX), 52373976);
  assert.equal(parseRangeCount(body, PASSWORD_SUFFIX.toLowerCase()), 52373976);
  assert.equal(parseRangeCount(body.toLowerCase(), PASSWORD_SUFFIX), 52373976);
  assert.equal(parseRangeCount(body, 'F'.repeat(35)), 0);
  assert.equal(parseRangeCount('', PASSWORD_SUFFIX), 0);
  assert.equal(parseRangeCount('no-colons-here\n', PASSWORD_SUFFIX), 0);
  assert.equal(parseRangeCount(`${PASSWORD_SUFFIX}:notanumber`, PASSWORD_SUFFIX), 0);
  assert.equal(parseRangeCount(`${PASSWORD_SUFFIX}:0`, PASSWORD_SUFFIX), 0);
});

test('checkPasswordBreach: sends only the 5-char prefix and returns the count', async () => {
  const body = `003CD215739D7C1B2218670D26F81408237:2\n${PASSWORD_SUFFIX}:52373976\n`;
  const { fetchImpl, calls } = fakeFetch(body);
  const result = await checkPasswordBreach('password', { fetchImpl });
  assert.deepEqual(result, { count: 52373976 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${RANGE_ENDPOINT}5BAA6`);
  // Privacy contract: the request path carries only the 5-char prefix -
  // never the password, the full hash or the suffix.
  const pathTail = calls[0].url.split('/').pop();
  assert.equal(pathTail, '5BAA6');
  assert.equal(pathTail.length, 5);
  assert.equal(calls[0].url.includes(PASSWORD_HASH), false);
  assert.equal(calls[0].url.includes(PASSWORD_SUFFIX), false);
  assert.equal(calls[0].options.headers['Add-Padding'], 'true');
});

test('checkPasswordBreach: count 0 when the suffix is absent (padding decoys ignored)', async () => {
  const body = '003CD215739D7C1B2218670D26F81408237:2\n00658BFD1E05761042698D19D32CD9F1A8F:15\n';
  const { fetchImpl } = fakeFetch(body);
  assert.deepEqual(await checkPasswordBreach('password', { fetchImpl }), { count: 0 });
});

test('checkPasswordBreach: rejects on HTTP error and on transport failure', async () => {
  const httpFail = fakeFetch('nope', { ok: false, status: 503 });
  await assert.rejects(() => checkPasswordBreach('password', { fetchImpl: httpFail.fetchImpl }), /HTTP 503/);

  const throwing = async () => { throw new Error('network down'); };
  await assert.rejects(() => checkPasswordBreach('password', { fetchImpl: throwing }), /network down/);
});
