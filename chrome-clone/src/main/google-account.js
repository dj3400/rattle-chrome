'use strict';

// Helpers for reading the signed-in Google account from the browser's own
// Google session cookies (the same ListAccounts endpoint Chromium uses).
// Responses are either a JSON payload or an HTML wrapper that postMessages an
// escaped JSON string, e.g. window.parent.postMessage('["gaia.l.a.r",[]]', ...).

const { readBoundedResponseBuffer } = require('./image-utils');

const DEFAULT_ACCOUNT_MAX_BYTES = 1024 * 1024;

function decodeJsString(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[++i];
    if (next === undefined) break;
    if (next === 'x') {
      const hex = raw.slice(i + 1, i + 3);
      if (/^[0-9a-f]{2}$/i.test(hex)) {
        out += String.fromCharCode(parseInt(hex, 16));
        i += 2;
      } else {
        out += 'x';
      }
    } else if (next === 'u') {
      const hex = raw.slice(i + 1, i + 5);
      if (/^[0-9a-f]{4}$/i.test(hex)) {
        out += String.fromCharCode(parseInt(hex, 16));
        i += 4;
      } else {
        out += 'u';
      }
    } else if (next === 'n') {
      out += '\n';
    } else if (next === 'r') {
      out += '\r';
    } else if (next === 't') {
      out += '\t';
    } else {
      out += next;
    }
  }
  return out;
}

function extractJson(body) {
  const text = String(body || '').trim();
  if (!text) return null;

  const postMatch = /postMessage\(\s*(['"])((?:\\[\s\S]|(?!\1)[^\\])*)\1/.exec(text);
  if (postMatch) {
    try {
      return JSON.parse(decodeJsString(postMatch[2]));
    } catch {
      // Fall through to raw parsing below.
    }
  }

  let raw = text;
  if (raw.startsWith(")]}'")) raw = raw.slice(4).trim();
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function normalizePicture(value) {
  let photo = String(value || '').trim();
  if (!photo) return '';
  if (photo.startsWith('//')) photo = `https:${photo}`;
  else if (photo.startsWith('http://')) photo = `https://${photo.slice(7)}`;
  if (!/^https:\/\//i.test(photo)) return '';
  return photo;
}

function accountFromArray(item) {
  if (!Array.isArray(item)) return null;
  // Standard response row: ["gaia.l.a", <gaia id>, <display name>, <email>, <photo url>, ...]
  let gaiaId = '';
  let name = '';
  let email = '';
  let picture = '';

  if (typeof item[3] === 'string' && /^[^@\s]+@[^@\s]+$/.test(item[3])) {
    gaiaId = String(item[1] ?? '');
    name = String(item[2] || '');
    email = item[3];
    picture = String(item[4] || '');
  } else {
    // Tolerate account objects or reordered fields from future Google changes:
    // pick the first email, nearby display name and photo URL.
    const strings = [];
    for (const value of item) {
      if (typeof value === 'string') strings.push(value);
      else if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const nested of Object.values(value)) {
          if (typeof nested === 'string') strings.push(nested);
        }
      }
    }
    const emailIdx = strings.findIndex((value) => /^[^@\s]+@[^@\s]+$/.test(value));
    if (emailIdx === -1) return null;
    email = strings[emailIdx];
    picture = strings.find((value) => /^(https?:)?\/\//i.test(value)) || '';
    const photoIdx = strings.indexOf(picture);
    name = strings.find((value, index) => (
      index !== emailIdx
      && index !== photoIdx
      && value
      && value !== email
      && !/^(https?:)?\/\//i.test(value)
      && !/^gaia\./i.test(value)
      && !/^\d+$/.test(value)
    )) || '';
    gaiaId = strings.find((value) => /^\d{10,}$/.test(value)) || '';
  }

  if (!/^[^@\s]+@[^@\s]+$/.test(email)) return null;
  const cleanName = name.trim().slice(0, 120);
  return {
    gaiaId: String(gaiaId).slice(0, 64),
    email: email.trim().slice(0, 254),
    name: cleanName || email.split('@')[0],
    picture: normalizePicture(picture),
    primary: true,
  };
}

function parseListAccounts(body) {
  const parsed = extractJson(body);
  if (!Array.isArray(parsed)) return [];

  let rows = [];
  if (parsed[0] === 'gaia.l.a.r' && Array.isArray(parsed[1])) rows = parsed[1];
  else if (Array.isArray(parsed[1])) rows = parsed[1];
  else rows = parsed;

  const accounts = [];
  for (const row of rows) {
    const account = accountFromArray(row);
    if (!account) continue;
    account.primary = accounts.length === 0;
    accounts.push(account);
  }
  return accounts;
}

function firstAccount(body) {
  return parseListAccounts(body)[0] || null;
}

async function readListAccountsResponse(response, options = {}) {
  const maxBytes = options.maxBytes === undefined ? DEFAULT_ACCOUNT_MAX_BYTES : options.maxBytes;
  const buffer = await readBoundedResponseBuffer(response, maxBytes);
  if (!buffer) return { read: false, accounts: [], bytes: 0 };
  return { read: true, accounts: parseListAccounts(buffer.toString('utf8')), bytes: buffer.length };
}

function sanitizeAccount(account) {
  if (!account || typeof account !== 'object') return null;
  const email = String(account.email || '').trim().slice(0, 254);
  if (!/^[^@\s]+@[^@\s]+$/.test(email)) return null;
  const name = String(account.name || '').trim().slice(0, 120) || email.split('@')[0];
  return {
    gaiaId: String(account.gaiaId || '').slice(0, 64),
    email,
    name,
    picture: normalizePicture(account.picture),
    signedInAt: Number.isFinite(account.signedInAt) ? account.signedInAt : Date.now(),
    lastCheckedAt: Number.isFinite(account.lastCheckedAt) ? account.lastCheckedAt : Date.now(),
  };
}

module.exports = {
  decodeJsString,
  extractJson,
  parseListAccounts,
  firstAccount,
  readListAccountsResponse,
  sanitizeAccount,
};
