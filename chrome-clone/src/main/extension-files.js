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

function copyDirSafe(src, dest, options = {}) {
  if (!hasManifest(src)) throw new Error('Extension directory has no manifest.json.');
  const previousDir = options && typeof options.previousDir === 'string' ? options.previousDir : '';
  const reusePrevious = Boolean(previousDir) && previousDir !== dest && fs.existsSync(previousDir);
  let totalBytes = 0;
  let fileCount = 0;
  fs.mkdirSync(dest, { recursive: true });
  // Walk once with Dirent (no lstat per entry like fs.cpSync's filter). Files
  // keep their source mtime via copyFileSync; when replacing an extension, an
  // unchanged file is hard-linked from the previous copy instead of rewritten.
  // That makes extension updates proportional to changed files, not folder size.
  const pending = [['', src]];
  while (pending.length) {
    const [relDir, absDir] = pending.pop();
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch (error) {
      throw new Error(`Extension directory could not be read: ${error.message}`);
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const rel = relDir ? path.join(relDir, entry.name) : entry.name;
      const from = path.join(absDir, entry.name);
      const to = path.join(dest, rel);
      if (entry.isDirectory()) {
        fs.mkdirSync(to, { recursive: true });
        pending.push([rel, from]);
        continue;
      }
      if (!entry.isFile()) continue;
      let stat;
      try {
        stat = fs.statSync(from);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      fileCount += 1;
      if (fileCount > MAX_EXTENSION_FILES) {
        throw new Error(`Extension has too many files to copy (max ${MAX_EXTENSION_FILES}).`);
      }
      totalBytes += stat.size;
      if (totalBytes > MAX_EXTENSION_BYTES) {
        throw new Error('Extension is too large to copy (max 512 MB).');
      }
      let linked = false;
      if (reusePrevious) {
        const oldFile = path.join(previousDir, rel);
        try {
          const oldStat = fs.statSync(oldFile);
          if (oldStat.isFile() && oldStat.size === stat.size && oldStat.mtimeMs === stat.mtimeMs) {
            try {
              fs.linkSync(oldFile, to);
              linked = true;
            } catch {
              linked = false;
            }
          }
        } catch { /* file is new */ }
      }
      if (!linked) fs.copyFileSync(from, to);
    }
  }
}

function scanSourceTree(src) {
  const files = new Map();
  const dirs = new Set();
  let totalBytes = 0;
  let fileCount = 0;
  const pending = [['', src]];
  while (pending.length) {
    const [relDir, absDir] = pending.pop();
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch (error) {
      throw new Error(`Extension directory could not be read: ${error.message}`);
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const rel = relDir ? path.join(relDir, entry.name) : entry.name;
      const abs = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        dirs.add(rel);
        pending.push([rel, abs]);
        continue;
      }
      if (!entry.isFile()) continue;
      let stat;
      try { stat = fs.statSync(abs); } catch { continue; }
      if (!stat.isFile()) continue;
      fileCount += 1;
      if (fileCount > MAX_EXTENSION_FILES) {
        throw new Error(`Extension has too many files to copy (max ${MAX_EXTENSION_FILES}).`);
      }
      totalBytes += stat.size;
      if (totalBytes > MAX_EXTENSION_BYTES) {
        throw new Error('Extension is too large to copy (max 512 MB).');
      }
      files.set(rel, { abs, size: stat.size, mtimeMs: stat.mtimeMs });
    }
  }
  return { files, dirs };
}

function scanDestinationTree(dest) {
  const files = new Map();
  const dirs = new Set();
  const extras = [];
  const pending = [['', dest]];
  while (pending.length) {
    const [relDir, absDir] = pending.pop();
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const rel = relDir ? path.join(relDir, entry.name) : entry.name;
      const abs = path.join(absDir, entry.name);
      if (entry.isSymbolicLink()) {
        extras.push({ rel, abs });
      } else if (entry.isDirectory()) {
        dirs.add(rel);
        pending.push([rel, abs]);
      } else if (entry.isFile()) {
        files.set(rel, { abs });
      } else {
        extras.push({ rel, abs });
      }
    }
  }
  return { files, dirs, extras };
}

function syncDirectoryInPlace(src, dest) {
  // Pre-scan/validate the source before touching the existing extension
  // folder, so limit and read errors never damage a working install.
  const source = scanSourceTree(src);
  const target = scanDestinationTree(dest);
  let changed = 0;
  const tmpSuffix = `.rattle-tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  // Create missing directories shallow-to-deep.
  const sourceDirs = [...source.dirs].sort((a, b) => a.length - b.length);
  for (const rel of sourceDirs) {
    if (!target.dirs.has(rel)) fs.mkdirSync(path.join(dest, rel), { recursive: true });
  }
  // Remove files that no longer exist in the source.
  for (const [rel, info] of target.files) {
    if (!source.files.has(rel)) {
      try { fs.rmSync(info.abs, { force: true }); } catch { /* best effort */ }
    }
  }
  for (const extra of target.extras) {
    try { fs.rmSync(extra.abs, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  // Copy only added/changed files (atomic per-file replace via temp sibling).
  for (const [rel, info] of source.files) {
    const existing = target.files.get(rel);
    if (existing) {
      try {
        const stat = fs.statSync(existing.abs);
        if (stat.isFile() && stat.size === info.size && stat.mtimeMs === info.mtimeMs) continue;
      } catch { /* rewrite */ }
    }
    const to = path.join(dest, rel);
    const tmp = `${to}${tmpSuffix}`;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    try {
      fs.copyFileSync(info.abs, tmp);
      fs.renameSync(tmp, to);
      changed += 1;
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw error;
    }
  }
  // Remove directories that are not part of the source tree (deepest first).
  const extraDirs = [...target.dirs].filter((rel) => !source.dirs.has(rel)).sort((a, b) => b.length - a.length);
  for (const rel of extraDirs) {
    try { fs.rmSync(path.join(dest, rel), { recursive: true, force: true }); } catch { /* best effort */ }
  }
  return changed;
}

function replaceDirFromSource(src, dest) {
  if (!hasManifest(src)) throw new Error('Extension directory has no manifest.json.');
  if (fs.existsSync(dest)) {
    try {
      syncDirectoryInPlace(src, dest);
      return;
    } catch (error) {
      // If an in-place update failed midway (for example a transient file
      // lock), fall back to a complete atomic replacement so the extension
      // ends up consistent with the source.
      let fallbackError = null;
      const tmp = `${dest}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      try {
        copyDirSafe(src, tmp);
        fs.rmSync(dest, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.renameSync(tmp, dest);
        return;
      } catch (fallback) {
        fallbackError = fallback;
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      throw fallbackError || error;
    }
  }
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  try {
    copyDirSafe(src, tmp);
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
