'use strict';

// Compromised-password check via the Have I Been Pwned range API
// (k-anonymity): only the first 5 hex characters of the password's SHA-1
// are sent to https://api.pwnedpasswords.com/range/<prefix>; the full hash
// and the password itself never leave this module. Every response line is
// "<suffix>:<count>" for hashes sharing that prefix (padded with decoy
// lines when the Add-Padding header is used).
//
// Pure Node module (fetch is injected in tests) with no Electron imports.

const crypto = require('node:crypto');

const RANGE_ENDPOINT = 'https://api.pwnedpasswords.com/range/';
const DEFAULT_TIMEOUT_MS = 10000;

function sha1Hex(text) {
  return crypto.createHash('sha1').update(String(text), 'utf8').digest('hex').toUpperCase();
}

// Parses one range response body and returns the breach count for the given
// suffix (the 35 hex chars after the 5-char prefix), or 0 when absent.
function parseRangeCount(body, suffix) {
  const wanted = String(suffix).toUpperCase();
  for (const line of String(body).split(/\r?\n/)) {
    const sep = line.indexOf(':');
    if (sep < 0) continue;
    if (line.slice(0, sep).trim().toUpperCase() !== wanted) continue;
    const count = Number.parseInt(line.slice(sep + 1).trim(), 10);
    return Number.isFinite(count) && count > 0 ? count : 0;
  }
  return 0;
}

// Checks one password. Resolves { count } where count > 0 means the
// password appears in known breaches. Rejects on transport/HTTP errors so
// callers can report "unknown" instead of a false "safe".
async function checkPasswordBreach(password, { fetchImpl, timeoutMs } = {}) {
  const doFetch = fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (!doFetch) throw new Error('Breach check unavailable');
  const hash = sha1Hex(password);
  const prefix = hash.slice(0, 5);
  const suffix = hash.slice(5);
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  // RATTLE_HIBP_ENDPOINT overrides the range base URL (tests/probes point
  // it at a local mock; production unset -> the real HIBP endpoint).
  const endpoint = process.env.RATTLE_HIBP_ENDPOINT || RANGE_ENDPOINT;
  const response = await doFetch(`${endpoint}${prefix}`, {
    headers: { 'Add-Padding': 'true', 'User-Agent': 'RattleChrome password check' },
    signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeout)
      : undefined,
  });
  if (!response || response.ok !== true) {
    throw new Error(`Breach check failed (HTTP ${response ? response.status : 'no response'})`);
  }
  const body = await response.text();
  return { count: parseRangeCount(body, suffix) };
}

module.exports = {
  RANGE_ENDPOINT,
  sha1Hex,
  parseRangeCount,
  checkPasswordBreach,
};
