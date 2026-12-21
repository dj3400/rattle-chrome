'use strict';

// Safe extension-directory copying helpers used when mirroring extensions
// from the installed Google Chrome profile into Rattle Chrome's profile.
//
// Shared-folder / OneDrive sync has been removed: bookmarks and extensions now
// sync directly with the local Google Chrome profile (see chrome-sync.js).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Large real-world extensions (for example AdGuard AdBlocker is ~170 MB)
// must fit, while the caps still prevent runaway/unsafe directory copies.
const MAX_EXTENSION_BYTES = 512 * 1024 * 1024;
const MAX_EXTENSION_FILES = 25000;

function hasManifest(dir) {
  try {
    return Boolean(dir) && fs.statSync(path.join(dir, 'manifest.json')).isFile();
  } catch {
    return false;
  }
}

function copyDirSafe(src, dest) {
  if (!hasManifest(src)) throw new Error('Extension directory has no manifest.json.');
  let totalBytes = 0;
  let fileCount = 0;
  fs.mkdirSync(dest, { recursive: true });
  // Native recursive copy is much faster for large extensions (hundreds of
  // files / hundreds of MB). The filter enforces the same limits and skips
  // symlinks so a copied extension cannot escape its directory.
  fs.cpSync(src, dest, {
    recursive: true,
    force: true,
    dereference: false,
    preserveTimestamps: false,
    filter: (from) => {
      const stat = fs.lstatSync(from);
      if (stat.isSymbolicLink()) return false;
      if (stat.isDirectory()) return true;
      if (!stat.isFile()) return false;
      fileCount += 1;
      if (fileCount > MAX_EXTENSION_FILES) {
        throw new Error(`Extension has too many files to copy (max ${MAX_EXTENSION_FILES}).`);
      }
      totalBytes += stat.size;
      if (totalBytes > MAX_EXTENSION_BYTES) {
        throw new Error('Extension is too large to copy (max 512 MB).');
      }
      return true;
    },
  });
}

function replaceDirFromSource(src, dest) {
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  try {
    copyDirSafe(src, tmp);
    if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(tmp, dest);
  } catch (error) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    throw error;
  }
}

module.exports = {
  MAX_EXTENSION_BYTES,
  MAX_EXTENSION_FILES,
  hasManifest,
  copyDirSafe,
  replaceDirFromSource,
};
