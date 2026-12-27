'use strict';

/*
 * Chrome Web Store CRX helpers for Rattle Chrome.
 *
 * Pure Node module (built-in modules only, no Electron, no npm packages).
 * Electron's session.loadExtension() only accepts an unpacked directory, so a
 * store download is handled in three steps:
 *   1. downloadCrx()       fetch the CRX3/CRX2 package from Google's update endpoint
 *   2. parseCrxHeader()    strip the CRX header to get at the ZIP payload
 *   3. installCrxBuffer()  extract that ZIP into a fresh directory
 *
 * The caller (main.js) then loads the returned directory with
 * session.loadExtension(destDir) and persists its own metadata.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const EXTENSION_ID_RE = /^[a-p]{32}$/;
const CRX_MAGIC = 'Cr24';
const CRX_UPDATE_ENDPOINT = 'https://clients2.google.com/service/update2/crx';
const DEFAULT_PROD_VERSION = '156.0.0.0';

// ---------------------------------------------------------------------------
// Extension ID / URL parsing
// ---------------------------------------------------------------------------

function idFromStoreUrl(url) {
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const segments = url.pathname.split('/').filter(Boolean);
  let rest;
  if (host === 'chromewebstore.google.com') {
    if (segments[0] !== 'detail') return null;
    rest = segments.slice(1);
  } else if (host === 'chrome.google.com') {
    if (segments[0] !== 'webstore' || segments[1] !== 'detail') return null;
    rest = segments.slice(2);
  } else {
    return null;
  }
  // /detail/<slug>/<id> is the canonical form; /detail/<id> (no slug) is also
  // produced by some share links. Anything longer is not a detail page.
  if (rest.length < 1 || rest.length > 2) return null;
  const candidate = rest[rest.length - 1];
  return EXTENSION_ID_RE.test(candidate) ? candidate : null;
}

/**
 * Normalise user input to a 32-character Chrome extension ID.
 * Accepts a raw ID (surrounding whitespace is ignored) or a Chrome Web Store
 * detail URL from chromewebstore.google.com or chrome.google.com/webstore.
 * Returns the ID or null when the input is not recognised.
 */
function parseExtensionId(input) {
  if (typeof input !== 'string') return null;
  const value = input.trim();
  if (!value) return null;
  if (EXTENSION_ID_RE.test(value)) return value;

  let url = null;
  try {
    url = new URL(value);
  } catch {
    // Allow scheme-less store links such as "chromewebstore.google.com/detail/slug/id".
    if (/^(?:www\.)?(?:chromewebstore|chrome)\.google\.com\//i.test(value)) {
      try { url = new URL(`https://${value}`); } catch { return null; }
    } else {
      return null;
    }
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  return idFromStoreUrl(url);
}

/**
 * Standard Chrome Web Store CRX update URL. Google answers with a redirect to
 * the signed CRX3 (or legacy CRX2) package for the given extension ID.
 */
function storeDownloadUrl(id, prodVersion = DEFAULT_PROD_VERSION) {
  const extensionId = typeof id === 'string' ? id.trim() : '';
  if (!EXTENSION_ID_RE.test(extensionId)) {
    throw new Error('Invalid extension ID: expected 32 characters in the range a-p');
  }
  const version = prodVersion == null ? DEFAULT_PROD_VERSION : String(prodVersion).trim();
  const prod = version || DEFAULT_PROD_VERSION;
  const x = encodeURIComponent(`id=${extensionId}&uc`);
  return `${CRX_UPDATE_ENDPOINT}?response=redirect&prodversion=${encodeURIComponent(prod)}&acceptformat=crx2,crx3&x=${x}`;
}

// ---------------------------------------------------------------------------
// CRX header parsing
// ---------------------------------------------------------------------------

function toBuffer(buffer) {
  if (Buffer.isBuffer(buffer)) return buffer;
  if (buffer instanceof Uint8Array) return Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  throw new TypeError('CRX data must be a Buffer or Uint8Array');
}

function looksLikeZip(buffer, offset) {
  const remaining = buffer.length - offset;
  if (remaining < 22) return false; // 22 bytes is the smallest possible ZIP (empty EOCD)
  if (buffer[offset] !== 0x50 || buffer[offset + 1] !== 0x4b) return false; // "PK"
  const third = buffer[offset + 2];
  const fourth = buffer[offset + 3];
  // Local file header (03 04, 30-byte header), empty archive EOCD (05 06,
  // 22 bytes) or spanned archive marker (07 08, 26 bytes).
  if (third === 0x03 && fourth === 0x04) return remaining >= 30;
  if (third === 0x05 && fourth === 0x06) return remaining >= 22;
  if (third === 0x07 && fourth === 0x08) return remaining >= 26;
  return false;
}

function readAtMost(fd, buffer, position, length) {
  let total = 0;
  while (total < length) {
    const count = fs.readSync(fd, buffer, total, length - total, position + total);
    if (count === 0) break;
    total += count;
  }
  return total;
}

// Validate only the fixed-size prefix. `fileSize` can be larger than `buf`
// when the caller is parsing a CRX directly from disk.
function parseCrxHeaderMetadata(buf, fileSize) {
  if (buf.length < 12) {
    throw new Error('Truncated CRX file: header is shorter than 12 bytes');
  }
  if (buf.toString('latin1', 0, 4) !== CRX_MAGIC) {
    throw new Error('Not a CRX file: missing "Cr24" magic bytes');
  }
  const version = buf.readUInt32LE(4);
  if (version !== 2 && version !== 3) {
    throw new Error(`Unsupported CRX version: ${version} (expected 2 or 3)`);
  }

  let zipOffset;
  if (version === 3) {
    const headerSize = buf.readUInt32LE(8);
    zipOffset = 12 + headerSize;
    if (zipOffset > fileSize) {
      throw new Error('Truncated CRX3 file: header extends past the end of the data');
    }
  } else {
    if (buf.length < 16) {
      throw new Error('Truncated CRX2 file: missing public key and signature lengths');
    }
    const publicKeyLength = buf.readUInt32LE(8);
    const signatureLength = buf.readUInt32LE(12);
    zipOffset = 16 + publicKeyLength + signatureLength;
    if (zipOffset > fileSize) {
      throw new Error('Truncated CRX2 file: public key and signature extend past the end of the data');
    }
  }

  if (zipOffset >= fileSize) {
    throw new Error('Invalid CRX file: ZIP archive payload is missing or not a ZIP');
  }
  return { version, zipOffset };
}

/**
 * Validate a CRX2/CRX3 header and return the embedded ZIP payload.
 * Returns { version: 2 | 3, zipOffset, zip: Buffer } where `zip` is a view
 * into the input buffer starting at the ZIP local file header.
 * Throws an Error for truncated, malformed or non-CRX data.
 */
function parseCrxHeader(buffer) {
  const buf = toBuffer(buffer);
  const header = parseCrxHeaderMetadata(buf, buf.length);
  if (!looksLikeZip(buf, header.zipOffset)) {
    throw new Error('Invalid CRX file: ZIP archive payload is missing or not a ZIP');
  }
  return { ...header, zip: buf.subarray(header.zipOffset) };
}

function parseCrxFileHeader(crxPath) {
  const fd = fs.openSync(crxPath, 'r');
  try {
    const fileSize = fs.fstatSync(fd).size;
    const prefix = Buffer.alloc(16);
    const prefixLength = readAtMost(fd, prefix, 0, Math.min(prefix.length, fileSize));
    const header = parseCrxHeaderMetadata(prefix.subarray(0, prefixLength), fileSize);
    const signature = Buffer.alloc(30);
    const signatureLength = readAtMost(
      fd,
      signature,
      header.zipOffset,
      Math.min(signature.length, fileSize - header.zipOffset),
    );
    if (!looksLikeZip(signature.subarray(0, signatureLength), 0)) {
      throw new Error('Invalid CRX file: ZIP archive payload is missing or not a ZIP');
    }
    return { ...header, fileSize };
  } finally {
    fs.closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// ZIP extraction (bundled bsdtar on Windows / system tar elsewhere)
// ---------------------------------------------------------------------------

function resolveTarExecutable(override) {
  if (override) return override;
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
    const bundled = path.join(systemRoot, 'System32', 'tar.exe');
    return fs.existsSync(bundled) ? bundled : 'tar.exe';
  }
  return 'tar';
}

/**
 * True when a ZIP entry name stays inside the extraction directory:
 * relative, no drive letter, no NUL, no ".." segment, not absolute.
 */
function isSafeZipEntryName(name) {
  if (typeof name !== 'string' || !name) return false;
  if (name.includes('\0')) return false;
  const normalized = name.replace(/\\/g, '/');
  if (normalized.startsWith('/')) return false;
  if (/^[a-zA-Z]:/.test(normalized)) return false;
  return !normalized.split('/').some((part) => part === '..');
}

/**
 * Extract a ZIP file into destDir (created if needed) using tar.exe/bsdtar.
 * Options (all optional, mainly for tests): tarPath, spawnSyncImpl,
 * execFileSyncImpl. Returns the resolved destination directory.
 */
function extractZip(zipPath, destDir, options = {}) {
  if (typeof zipPath !== 'string' || !zipPath.trim()) throw new Error('extractZip requires a ZIP file path');
  if (typeof destDir !== 'string' || !destDir.trim()) throw new Error('extractZip requires a destination directory');
  const opts = options && typeof options === 'object' ? options : {};
  const zip = path.resolve(zipPath);
  const dest = path.resolve(destDir);
  fs.mkdirSync(dest, { recursive: true });

  const tar = resolveTarExecutable(opts.tarPath);
  const args = ['-xf', zip, '-C', dest];
  const spawnOptions = { windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 };

  if (typeof opts.execFileSyncImpl === 'function') {
    try {
      opts.execFileSyncImpl(tar, args, spawnOptions);
    } catch (error) {
      const detail = String((error && (error.stderr || error.message)) || error).trim();
      throw new Error(`Could not extract extension archive: ${detail || 'tar failed'}`);
    }
    return dest;
  }

  const spawn = typeof opts.spawnSyncImpl === 'function' ? opts.spawnSyncImpl : spawnSync;
  const result = spawn(tar, args, spawnOptions);
  if (!result || result.error) {
    const detail = result && result.error ? result.error.message : 'failed to start tar';
    throw new Error(`Could not extract extension archive: ${detail}`);
  }
  if (result.status !== 0) {
    const stderr = result.stderr ? String(result.stderr).trim() : '';
    const stdout = result.stdout ? String(result.stdout).trim() : '';
    const detail = stderr || stdout || `tar exited with code ${result.status}`;
    throw new Error(`Could not extract extension archive: ${detail}`);
  }
  return dest;
}

// ---------------------------------------------------------------------------
// CRX installation (header strip + extract to a fresh directory)
// ---------------------------------------------------------------------------

/**
 * Install a CRX buffer into destDir. The destination is emptied first so a
 * reinstall never leaves stale files behind; on failure the partial directory
 * is removed and the temporary ZIP is always cleaned up.
 * Returns { version, destDir }. Throws if the CRX is invalid or the archive
 * has no manifest.json at its root.
 */
function installCrxBuffer(buffer, destDir, options = {}) {
  if (typeof destDir !== 'string' || !destDir.trim()) throw new Error('installCrxBuffer requires a destination directory');
  // Validate before touching the destination so a bad download cannot wipe a
  // working installation.
  const header = parseCrxHeader(buffer);
  const dest = path.resolve(destDir);
  const parent = path.dirname(dest);
  fs.mkdirSync(parent, { recursive: true });
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });

  const tmpZip = path.join(
    parent,
    `.crx-extract-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.zip`,
  );
  try {
    fs.writeFileSync(tmpZip, header.zip);
    extractZip(tmpZip, dest, options);
    if (!fs.existsSync(path.join(dest, 'manifest.json'))) {
      throw new Error('Extension archive does not contain a manifest.json at its root');
    }
  } catch (error) {
    fs.rmSync(dest, { recursive: true, force: true });
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    fs.rmSync(tmpZip, { force: true });
  }
  return { version: header.version, destDir: dest };
}

function copyCrxZipToFile(source, destination, header) {
  const input = fs.openSync(source, 'r');
  let output;
  try {
    output = fs.openSync(destination, 'w');
    const remainingBytes = header.fileSize - header.zipOffset;
    const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, remainingBytes));
    let position = header.zipOffset;
    let remaining = remainingBytes;
    while (remaining > 0) {
      const count = fs.readSync(input, buffer, 0, Math.min(buffer.length, remaining), position);
      if (count === 0) throw new Error('CRX file changed while it was being installed');
      let written = 0;
      while (written < count) {
        written += fs.writeSync(output, buffer, written, count - written);
      }
      position += count;
      remaining -= count;
    }
  } finally {
    if (output !== undefined) fs.closeSync(output);
    fs.closeSync(input);
  }
}

/**
 * Install a CRX file without loading the package or ZIP into memory. The ZIP
 * payload is copied in 1 MiB chunks to a temporary file before extraction.
 * Invalid input is rejected before an existing destination is touched.
 */
function installCrxFile(crxPath, destDir, options = {}) {
  if (typeof crxPath !== 'string' || !crxPath.trim()) throw new Error('installCrxFile requires a CRX file path');
  if (typeof destDir !== 'string' || !destDir.trim()) throw new Error('installCrxFile requires a destination directory');
  const source = path.resolve(crxPath);
  // Validate before touching the destination so a bad download cannot wipe a
  // working installation.
  const header = parseCrxFileHeader(source);
  const dest = path.resolve(destDir);
  const parent = path.dirname(dest);
  fs.mkdirSync(parent, { recursive: true });

  const tmpZip = path.join(
    parent,
    `.crx-extract-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.zip`,
  );
  let destinationTouched = false;
  try {
    copyCrxZipToFile(source, tmpZip, header);
    destinationTouched = true;
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(dest, { recursive: true });
    extractZip(tmpZip, dest, options);
    if (!fs.existsSync(path.join(dest, 'manifest.json'))) {
      throw new Error('Extension archive does not contain a manifest.json at its root');
    }
  } catch (error) {
    if (destinationTouched) {
      try { fs.rmSync(dest, { recursive: true, force: true }); } catch { /* best effort cleanup */ }
    }
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    fs.rmSync(tmpZip, { force: true });
  }
  return { version: header.version, destDir: dest };
}

// ---------------------------------------------------------------------------
// Download
// ---------------------------------------------------------------------------

async function readCrxResponseBuffer(response, maxBytes) {
  const declaredLength = response.headers && typeof response.headers.get === 'function'
    ? Number(response.headers.get('content-length') || 0)
    : 0;
  if (declaredLength > maxBytes) {
    if (response.body && typeof response.body.cancel === 'function') {
      try { await response.body.cancel(); } catch { /* best effort */ }
    }
    throw new Error(`Chrome Web Store download exceeds the ${maxBytes}-byte limit`);
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    throw new Error('Could not read the Chrome Web Store response: a streaming response body is required');
  }

  const chunks = [];
  let total = 0;
  let reader = null;
  let readerActive = false;
  const cancelReader = async () => {
    if (!reader || !readerActive || typeof reader.cancel !== 'function') return;
    readerActive = false;
    try { await reader.cancel(); } catch { /* best effort */ }
  };
  try {
    reader = response.body.getReader();
    readerActive = true;
    for (;;) {
      let item;
      try {
        item = await reader.read();
      } catch (error) {
        const detail = error && error.message ? error.message : String(error);
        throw new Error(`Could not read the Chrome Web Store response: ${detail}`);
      }
      if (!item || typeof item.done !== 'boolean') {
        throw new Error('Could not read the Chrome Web Store response: invalid response chunk');
      }
      if (item.done) {
        readerActive = false;
        break;
      }
      const value = item.value;
      if (!value || !Number.isSafeInteger(value.byteLength) || value.byteLength < 0) {
        throw new Error('Could not read the Chrome Web Store response: invalid response chunk');
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await cancelReader();
        throw new Error(`Chrome Web Store download exceeds the ${maxBytes}-byte limit`);
      }
      if (value instanceof ArrayBuffer) chunks.push(Buffer.from(value));
      else if (ArrayBuffer.isView(value)) chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      else throw new Error('Could not read the Chrome Web Store response: invalid response chunk');
    }
    return Buffer.concat(chunks, total);
  } catch (error) {
    await cancelReader();
    throw error;
  } finally {
    if (reader && typeof reader.releaseLock === 'function') {
      try { reader.releaseLock(); } catch { /* best effort */ }
    }
  }
}

/**
 * Download a CRX package for an extension ID or Chrome Web Store URL.
 * Returns { buffer, version, finalUrl }. Rejects on network errors, non-2xx
 * responses and responses that are not a valid CRX package.
 */
async function downloadCrx(id, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const maxBytes = opts.maxBytes == null ? 512 * 1024 * 1024 : Number(opts.maxBytes);
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error('maxBytes must be a positive safe integer');
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('No fetch implementation is available to download extensions');
  }
  const extensionId = parseExtensionId(id);
  if (!extensionId) {
    throw new Error('Invalid Chrome Web Store link or extension ID');
  }
  const url = storeDownloadUrl(extensionId, opts.prodVersion);

  let response;
  try {
    response = await fetchImpl(url, { redirect: 'follow' });
  } catch (error) {
    const detail = error && error.message ? error.message : String(error);
    throw new Error(`Could not reach the Chrome Web Store: ${detail}`);
  }
  if (!response || !response.ok) {
    const status = response && response.status;
    if (response && response.body && typeof response.body.cancel === 'function') {
      try { await response.body.cancel(); } catch { /* best effort */ }
    }
    throw new Error(status
      ? `Chrome Web Store download failed with HTTP ${status}`
      : 'Chrome Web Store download failed');
  }

  const buffer = await readCrxResponseBuffer(response, maxBytes);

  let header;
  try {
    header = parseCrxHeader(buffer);
  } catch (error) {
    throw new Error(`Chrome Web Store returned an invalid CRX package: ${error.message}`);
  }

  const finalUrl = typeof response.url === 'string' && response.url ? response.url : url;
  return { buffer, version: header.version, finalUrl };
}

/**
 * Download a CRX directly to disk using a fixed-size streaming path. The
 * destination is replaced only after the complete body passes the byte cap and
 * CRX validation. Returns { crxPath, version, finalUrl, bytes }.
 */
async function downloadCrxToFile(id, destPath, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (typeof destPath !== 'string' || !destPath.trim()) throw new Error('downloadCrxToFile requires a destination file path');
  const maxBytes = opts.maxBytes == null ? 512 * 1024 * 1024 : Number(opts.maxBytes);
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error('maxBytes must be a positive safe integer');
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('No fetch implementation is available to download extensions');
  }
  const extensionId = parseExtensionId(id);
  if (!extensionId) {
    throw new Error('Invalid Chrome Web Store link or extension ID');
  }
  const url = storeDownloadUrl(extensionId, opts.prodVersion);

  let response;
  try {
    response = await fetchImpl(url, { redirect: 'follow' });
  } catch (error) {
    const detail = error && error.message ? error.message : String(error);
    throw new Error(`Could not reach the Chrome Web Store: ${detail}`);
  }
  if (!response || !response.ok) {
    const status = response && response.status;
    if (response && response.body && typeof response.body.cancel === 'function') {
      try { await response.body.cancel(); } catch { /* best effort */ }
    }
    throw new Error(status
      ? `Chrome Web Store download failed with HTTP ${status}`
      : 'Chrome Web Store download failed');
  }

  const declaredLength = response.headers && typeof response.headers.get === 'function'
    ? Number(response.headers.get('content-length') || 0)
    : 0;
  if (declaredLength > maxBytes) {
    if (response.body && typeof response.body.cancel === 'function') {
      try { await response.body.cancel(); } catch { /* best effort */ }
    }
    throw new Error(`Chrome Web Store download exceeds the ${maxBytes}-byte limit`);
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    throw new Error('Could not read the Chrome Web Store response: a streaming response body is required');
  }

  const destination = path.resolve(destPath);
  const parent = path.dirname(destination);
  fs.mkdirSync(parent, { recursive: true });
  const temporary = path.join(
    parent,
    `.${path.basename(destination)}.${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  let reader = null;
  let fd = null;
  let total = 0;
  let completed = false;
  let readerActive = true;
  try {
    reader = response.body.getReader();
    fd = fs.openSync(temporary, 'w');
    for (;;) {
      let item;
      try {
        item = await reader.read();
      } catch (error) {
        const detail = error && error.message ? error.message : String(error);
        throw new Error(`Could not read the Chrome Web Store response: ${detail}`);
      }
      if (item.done) {
        readerActive = false;
        break;
      }
      if (!item.value || typeof item.value.byteLength !== 'number') {
        throw new Error('Could not read the Chrome Web Store response: invalid response chunk');
      }
      total += item.value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* best effort */ }
        readerActive = false;
        throw new Error(`Chrome Web Store download exceeds the ${maxBytes}-byte limit`);
      }
      fs.writeFileSync(fd, toBuffer(item.value));
    }
    fs.closeSync(fd);
    fd = null;

    let header;
    try {
      header = parseCrxFileHeader(temporary);
    } catch (error) {
      throw new Error(`Chrome Web Store returned an invalid CRX package: ${error.message}`);
    }
    fs.renameSync(temporary, destination);
    completed = true;
    const finalUrl = typeof response.url === 'string' && response.url ? response.url : url;
    return { crxPath: destination, version: header.version, finalUrl, bytes: total };
  } finally {
    if (reader) {
      if (readerActive) {
        try { await reader.cancel(); } catch { /* best effort */ }
      }
      try { reader.releaseLock(); } catch { /* best effort */ }
    }
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* best effort */ }
    }
    if (!completed) {
      try { fs.rmSync(temporary, { force: true }); } catch { /* best effort */ }
    }
  }
}

module.exports = {
  parseExtensionId,
  storeDownloadUrl,
  parseCrxHeader,
  extractZip,
  isSafeZipEntryName,
  installCrxBuffer,
  installCrxFile,
  downloadCrx,
  downloadCrxToFile,
};
