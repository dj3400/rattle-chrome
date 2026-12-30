'use strict';

// Password vault for Rattle Chrome.
//
// Pure Node module (no Electron imports) so it can be unit-tested under
// `node --test`. Encryption is delegated to an injected `cryptoBox`:
//
//   { isAvailable(): boolean, encryptString(text): Buffer, decryptString(buffer): string }
//
// In the app the lead wires Electron's `safeStorage` into that shape. When
// `isAvailable()` is false the vault falls back to an unencrypted (but still
// base64-wrapped) JSON envelope and records `encrypted: false` so the UI can
// warn the user.
//
// File format (passwords.enc):
//   { "v": 1, "encrypted": true|false, "data": "<base64>" }
//   encrypted: true  -> data = base64(cryptoBox.encryptString(JSON.stringify(entries)))
//   encrypted: false -> data = base64(UTF-8 JSON.stringify(entries))
//
// Entry shape:
//   { id, origin, site, username, password, notes, createdAt, updatedAt, lastUsedAt }
//   - origin: normalized `scheme://host[:port]` (lowercase, http/https only, no path)
//   - site:   display name (hostname without a leading "www.")
//   - lastUsedAt: epoch ms or null when never used

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ENVELOPE_VERSION = 1;
const ID_BYTES = 12;

function invalidSiteError() {
  return new Error('Invalid site');
}

// Parses a URL and returns its normalized origin (`scheme://host[:port]`,
// lowercase, no path/query/hash, no credentials). Only http: and https: are
// accepted; anything else throws Error('Invalid site').
function normalizeOrigin(value) {
  if (value == null) throw invalidSiteError();
  const text = String(value).trim();
  if (!text) throw invalidSiteError();
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw invalidSiteError();
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'http:' && protocol !== 'https:') throw invalidSiteError();
  if (!parsed.hostname) throw invalidSiteError();
  // URL#host already lowercases the hostname and includes a non-default port.
  return `${protocol}//${parsed.host}`.toLowerCase();
}

// Returns the hostname of an origin without a leading "www." (the display
// name used for a saved password). Returns '' when the input is not a usable
// http/https URL.
function siteFromOrigin(origin) {
  if (origin == null) return '';
  try {
    const parsed = new URL(String(origin).trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

// ----- CSV import (Chrome/Firefox password exports) -----

const IMPORT_MAX_ROWS = 10000;
const IMPORT_MAX_TEXT = 5000000;

// Minimal RFC 4180-style CSV parser: quoted fields may contain commas,
// quotes (escaped by doubling) and newlines; CRLF and LF endings work.
function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let fieldStarted = false;
  const pushField = () => { row.push(field); field = ''; fieldStarted = false; };
  const pushRow = () => { pushField(); rows.push(row); row = []; };
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; i += 1; continue;
      }
      field += ch; i += 1; continue;
    }
    if (ch === '"' && !fieldStarted && field === '') { quoted = true; fieldStarted = true; i += 1; continue; }
    if (ch === ',') { pushField(); i += 1; continue; }
    if (ch === '\r') { i += 1; continue; }
    if (ch === '\n') { pushRow(); i += 1; continue; }
    field += ch; fieldStarted = true; i += 1;
  }
  if (fieldStarted || field !== '' || row.length > 0) pushRow();
  return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}

// Parses a passwords CSV export into [{name, url, username, password, note}].
// Accepts the Chrome export header (name,url,username,password,note) and
// the Firefox one (url,username,password,...), matched case-insensitively
// by header name. Throws Error('Not a passwords CSV') when the header does
// not contain url + password columns.
function parsePasswordsCsv(text) {
  if (typeof text !== 'string' || text.length > IMPORT_MAX_TEXT) {
    throw new Error('CSV file is too large (max 5 MB).');
  }
  const body = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
  const rows = parseCsvRows(body);
  if (!rows.length) throw new Error('Not a passwords CSV');
  const header = rows[0].map((cell) => String(cell).trim().toLowerCase());
  const col = (...names) => {
    for (const name of names) {
      const idx = header.indexOf(name);
      if (idx >= 0) return idx;
    }
    return -1;
  };
  const urlCol = col('url', 'origin', 'website');
  const passwordCol = col('password');
  if (urlCol < 0 || passwordCol < 0) throw new Error('Not a passwords CSV');
  const nameCol = col('name', 'title');
  const usernameCol = col('username', 'user');
  const noteCol = col('note', 'notes');
  const cell = (r, idx) => (idx >= 0 && idx < r.length ? String(r[idx]) : '');
  return rows.slice(1).map((r) => ({
    name: cell(r, nameCol),
    url: cell(r, urlCol),
    username: cell(r, usernameCol),
    password: cell(r, passwordCol),
    note: cell(r, noteCol),
  }));
}

// Chrome exports sometimes carry bare hosts (example.com) instead of full
// URLs; like the Password Manager page, treat those as https. Anything with
// an explicit scheme is left alone so normalizeOrigin can reject it
// (android:// app logins, file:, ...).
function coerceImportUrl(value) {
  const t = String(value == null ? '' : value).trim();
  if (!t) return t;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return t;
  if (/^[a-z][a-z0-9+.-]*:/i.test(t) && !/^(?:localhost|[a-z0-9-]+(?:\.[a-z0-9-]+)+):\d+(?:[/?#]|$)/i.test(t)) return t;
  return `https://${t}`;
}

function newId() {
  return crypto.randomBytes(ID_BYTES).toString('hex');
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asTimestamp(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function copyEntry(entry) {
  return { ...entry };
}

function compareEntries(a, b) {
  const bySite = a.site.localeCompare(b.site, 'en', { sensitivity: 'base' });
  if (bySite !== 0) return bySite;
  const byUser = a.username.localeCompare(b.username, 'en', { sensitivity: 'base' });
  if (byUser !== 0) return byUser;
  const byOrigin = a.origin.localeCompare(b.origin);
  if (byOrigin !== 0) return byOrigin;
  return (a.createdAt || 0) - (b.createdAt || 0);
}

// Defensively validates deserialized entries. Drops anything that is not a
// usable credential and fills in missing optional fields with defaults.
function sanitizeEntries(input) {
  if (!Array.isArray(input)) return [];
  const now = Date.now();
  const result = [];
  const seenIds = new Set();
  for (const raw of input) {
    if (!isPlainObject(raw)) continue;
    let origin;
    try {
      origin = normalizeOrigin(raw.origin);
    } catch {
      continue;
    }
    if (typeof raw.password !== 'string' || raw.password.length === 0) continue;

    let id;
    if (typeof raw.id === 'string' && raw.id.trim()) id = raw.id.trim();
    else id = newId();
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const username = typeof raw.username === 'string' ? raw.username : '';
    const site = typeof raw.site === 'string' && raw.site.trim()
      ? raw.site.trim()
      : (siteFromOrigin(origin) || origin);
    const notes = typeof raw.notes === 'string' ? raw.notes : '';
    const createdAt = asTimestamp(raw.createdAt) || now;
    const updatedAt = asTimestamp(raw.updatedAt) || createdAt;
    const lastUsedAt = asTimestamp(raw.lastUsedAt);

    result.push({ id, origin, site, username, password: raw.password, notes, createdAt, updatedAt, lastUsedAt });
  }
  return result;
}

class PasswordVault {
  /**
   * @param {object} options
   * @param {string} options.filePath  Absolute path of the vault file (e.g. userData/passwords.enc).
   * @param {object} [options.cryptoBox] Injected OS encryption adapter (Electron safeStorage).
   */
  constructor({ filePath, cryptoBox } = {}) {
    if (typeof filePath !== 'string' || !filePath.trim()) {
      throw new Error('PasswordVault requires a filePath');
    }
    this.filePath = filePath;
    this.cryptoBox = cryptoBox || null;
    this._entries = [];
    this._encrypted = false;
  }

  // ----- crypto adapter helpers -----

  _canEncrypt() {
    const box = this.cryptoBox;
    if (!box || typeof box.isAvailable !== 'function'
      || typeof box.encryptString !== 'function'
      || typeof box.decryptString !== 'function') {
      return false;
    }
    try {
      return Boolean(box.isAvailable());
    } catch {
      return false;
    }
  }

  _canDecrypt() {
    return this._canEncrypt();
  }

  // ----- persistence -----

  /**
   * Reads the vault file into memory. A missing, corrupt, undecryptable or
   * malformed file leaves the vault empty. Never throws.
   * @returns {object[]} the loaded entries (copies, sorted)
   */
  load() {
    this._entries = [];
    this._encrypted = false;
    let raw;
    try {
      raw = fs.readFileSync(this.filePath, 'utf8');
    } catch {
      return [];
    }
    try {
      const envelope = JSON.parse(raw);
      if (!isPlainObject(envelope) || envelope.v !== ENVELOPE_VERSION || typeof envelope.data !== 'string') {
        return [];
      }
      const bytes = Buffer.from(envelope.data, 'base64');
      let jsonText;
      if (envelope.encrypted === true) {
        if (!this._canDecrypt()) return [];
        const decrypted = this.cryptoBox.decryptString(bytes);
        if (Buffer.isBuffer(decrypted)) jsonText = decrypted.toString('utf8');
        else if (typeof decrypted === 'string') jsonText = decrypted;
        else return [];
      } else if (envelope.encrypted === false) {
        jsonText = bytes.toString('utf8');
      } else {
        return [];
      }
      const parsed = JSON.parse(jsonText);
      if (!Array.isArray(parsed)) return [];
      this._entries = sanitizeEntries(parsed);
      this._encrypted = envelope.encrypted === true;
    } catch {
      this._entries = [];
      this._encrypted = false;
    }
    return this.list();
  }

  // Writes `entries` atomically (temp file in the same directory + rename).
  // Updates `_encrypted` only after the write succeeds. Throws on I/O errors.
  _persist(entries) {
    const json = JSON.stringify(entries);
    const useEncryption = this._canEncrypt();
    let data;
    if (useEncryption) {
      const encrypted = this.cryptoBox.encryptString(json);
      if (!Buffer.isBuffer(encrypted)) throw new Error('Password vault encryption failed');
      data = encrypted.toString('base64');
    } else {
      data = Buffer.from(json, 'utf8').toString('base64');
    }
    const envelope = { v: ENVELOPE_VERSION, encrypted: useEncryption, data };
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(envelope), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, this.filePath);
    } catch (error) {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* best effort cleanup */ }
      throw error;
    }
    this._encrypted = useEncryption;
  }

  // Swaps in a new entries array and persists it; rolls memory back if the
  // disk write fails so memory and file never drift apart.
  _commit(nextEntries) {
    const previous = this._entries;
    this._entries = nextEntries;
    try {
      this._persist(nextEntries);
    } catch (error) {
      this._entries = previous;
      throw error;
    }
  }

  // ----- queries -----

  // True when the last save/load used OS encryption (encrypted envelope).
  isEncrypted() {
    return this._encrypted === true;
  }

  // All entries sorted by site, then username. Copies including passwords.
  list() {
    return [...this._entries].sort(compareEntries).map(copyEntry);
  }

  // Entries for a normalized origin (accepts any http/https URL and reduces it
  // to its origin). Invalid input yields an empty array.
  find(origin) {
    let normalized;
    try {
      normalized = normalizeOrigin(origin);
    } catch {
      return [];
    }
    return this._entries
      .filter((entry) => entry.origin === normalized)
      .sort(compareEntries)
      .map(copyEntry);
  }

  // ----- mutations -----

  /**
   * Adds a credential, or updates the existing one with the same origin and
   * username (upsert). `site` defaults to the origin's hostname; `url` is
   * accepted as an alias for `origin`.
   * Throws Error('Invalid site') for bad origins and Error('Password is required')
   * for an empty password.
   */
  add(input) {
    const source = isPlainObject(input) ? input : {};
    const rawOrigin = source.origin != null && String(source.origin).trim() !== '' ? source.origin : source.url;
    const origin = normalizeOrigin(rawOrigin);
    const username = typeof source.username === 'string' ? source.username.trim() : '';
    const password = typeof source.password === 'string' ? source.password : '';
    if (!password) throw new Error('Password is required');

    const providedSite = typeof source.site === 'string' && source.site.trim() ? source.site.trim() : '';
    const now = Date.now();
    const index = this._entries.findIndex((entry) => entry.origin === origin && entry.username === username);
    const next = [...this._entries];
    let saved;

    if (index >= 0) {
      const existing = this._entries[index];
      saved = {
        ...existing,
        site: providedSite || existing.site || siteFromOrigin(origin) || origin,
        password,
        notes: source.notes != null ? String(source.notes) : existing.notes,
        updatedAt: Math.max(now, existing.updatedAt || 0),
      };
      next[index] = saved;
    } else {
      saved = {
        id: newId(),
        origin,
        site: providedSite || siteFromOrigin(origin) || origin,
        username,
        password,
        notes: source.notes != null ? String(source.notes) : '',
        createdAt: now,
        updatedAt: now,
        lastUsedAt: null,
      };
      next.push(saved);
    }

    this._commit(next);
    return copyEntry(saved);
  }

  /**
   * Imports rows from a Chrome/Firefox passwords CSV export in a single
   * commit. A row whose origin+username already exists updates the stored
   * password when it differs (counted as `updated`); an identical row is
   * `unchanged`. Rows with unusable origins (android:// app logins,
   * file:, ...), empty passwords or over-long fields are `invalid`.
   * Returns { added, updated, unchanged, invalid, total }.
   */
  importCsv(text) {
    const parsed = parsePasswordsCsv(text);
    const counts = { added: 0, updated: 0, unchanged: 0, invalid: 0, total: parsed.length };
    const now = Date.now();
    const next = [...this._entries];
    const indexByKey = new Map(next.map((entry, i) => [`${entry.origin}\n${entry.username}`, i]));
    for (const row of parsed.slice(0, IMPORT_MAX_ROWS)) {
      let origin;
      try {
        origin = normalizeOrigin(coerceImportUrl(row.url));
      } catch {
        counts.invalid += 1;
        continue;
      }
      const username = typeof row.username === 'string' ? row.username.trim() : '';
      const password = typeof row.password === 'string' ? row.password : '';
      if (!password || password.length > 1024 || username.length > 320) {
        counts.invalid += 1;
        continue;
      }
      const site = typeof row.name === 'string' && row.name.trim()
        ? row.name.trim().slice(0, 300)
        : (siteFromOrigin(origin) || origin);
      const notes = typeof row.note === 'string' ? row.note.slice(0, 4000) : '';
      const key = `${origin}\n${username}`;
      const index = indexByKey.get(key);
      if (index === undefined) {
        next.push({
          id: newId(), origin, site, username, password, notes,
          createdAt: now, updatedAt: now, lastUsedAt: null,
        });
        indexByKey.set(key, next.length - 1);
        counts.added += 1;
      } else {
        const existing = next[index];
        if (existing.password === password && (!notes || existing.notes === notes)) {
          counts.unchanged += 1;
          continue;
        }
        next[index] = {
          ...existing,
          password,
          notes: notes || existing.notes,
          site: existing.site || site,
          updatedAt: Math.max(now, existing.updatedAt || 0),
        };
        counts.updated += 1;
      }
    }
    if (parsed.length > IMPORT_MAX_ROWS) counts.invalid += parsed.length - IMPORT_MAX_ROWS;
    if (counts.added > 0 || counts.updated > 0) this._commit(next);
    return counts;
  }

  /**
   * Updates a credential by id. Supported patch fields: origin, site,
   * username, password, notes. Returns the updated entry, or null when the id
   * is unknown. Throws on validation errors (bad origin, empty password, or a
   * site+username collision with another entry).
   */
  update(id, patch) {
    const index = this._entries.findIndex((entry) => entry.id === id);
    if (index < 0) return null;
    const existing = this._entries[index];
    const changes = isPlainObject(patch) ? patch : {};

    let origin = existing.origin;
    if ('origin' in changes && changes.origin !== undefined) origin = normalizeOrigin(changes.origin);
    else if ('url' in changes && changes.url !== undefined) origin = normalizeOrigin(changes.url);

    let username = existing.username;
    if ('username' in changes && changes.username !== undefined) {
      username = changes.username == null ? '' : String(changes.username).trim();
    }

    let password = existing.password;
    if ('password' in changes && changes.password !== undefined) {
      const nextPassword = typeof changes.password === 'string' ? changes.password : '';
      if (!nextPassword) throw new Error('Password is required');
      password = nextPassword;
    }

    let site = existing.site;
    if ('site' in changes && changes.site !== undefined) {
      const nextSite = typeof changes.site === 'string' ? changes.site.trim() : '';
      site = nextSite || siteFromOrigin(origin) || origin;
    } else if (origin !== existing.origin) {
      site = siteFromOrigin(origin) || origin;
    }

    let notes = existing.notes;
    if ('notes' in changes && changes.notes !== undefined) {
      notes = changes.notes == null ? '' : String(changes.notes);
    }

    const collision = this._entries.some((entry) => entry.id !== id
      && entry.origin === origin && entry.username === username);
    if (collision) throw new Error('A password for this site and username already exists');

    const updated = { ...existing, origin, site, username, password, notes, updatedAt: Date.now() };
    const next = [...this._entries];
    next[index] = updated;
    this._commit(next);
    return copyEntry(updated);
  }

  // Deletes a credential. Returns true when something was removed.
  remove(id) {
    const index = this._entries.findIndex((entry) => entry.id === id);
    if (index < 0) return false;
    const next = this._entries.filter((_, i) => i !== index);
    this._commit(next);
    return true;
  }

  // Records that a credential was just used (copied/filled). Returns the
  // updated entry, or null when the id is unknown.
  touch(id) {
    const index = this._entries.findIndex((entry) => entry.id === id);
    if (index < 0) return null;
    const updated = { ...this._entries[index], lastUsedAt: Date.now() };
    const next = [...this._entries];
    next[index] = updated;
    this._commit(next);
    return copyEntry(updated);
  }

  // Removes every credential and persists the empty vault.
  clear() {
    this._commit([]);
  }
}

module.exports = {
  PasswordVault,
  normalizeOrigin,
  siteFromOrigin,
  parsePasswordsCsv,
  ENVELOPE_VERSION,
};
