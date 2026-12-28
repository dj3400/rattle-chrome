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

// Chrome packages extension files with a fixed 1980-01-01 mtime, so a version
// update can change a file's content while keeping both its size and mtime
// identical (for example loader files that only swap a hashed asset name).
// Size+mtime alone therefore cannot prove two files are equal; verify bytes
// in bounded chunks before treating an existing file as unchanged.
function filesHaveSameContent(first, second) {
  let fdA;
  let fdB;
  try {
    fdA = fs.openSync(first, 'r');
    fdB = fs.openSync(second, 'r');
    const size = 256 * 1024;
    const bufA = Buffer.allocUnsafe(size);
    const bufB = Buffer.allocUnsafe(size);
    for (;;) {
      const readA = fs.readSync(fdA, bufA, 0, size, null);
      const readB = fs.readSync(fdB, bufB, 0, size, null);
      if (readA !== readB) return false;
      if (readA === 0) return true;
      if (!bufA.subarray(0, readA).equals(bufB.subarray(0, readB))) return false;
    }
  } catch {
    return false;
  } finally {
    if (fdA !== undefined) { try { fs.closeSync(fdA); } catch { /* ignore */ } }
    if (fdB !== undefined) { try { fs.closeSync(fdB); } catch { /* ignore */ } }
  }
}

function copyDirSafe(src, dest, options = {}) {
  if (!hasManifest(src)) throw new Error('Extension directory has no manifest.json.');
  const previousDir = options && typeof options.previousDir === 'string' ? options.previousDir : '';
  const reusePrevious = Boolean(previousDir) && previousDir !== dest && fs.existsSync(previousDir);
  const ignore = options && options.ignore instanceof Set ? options.ignore : null;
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
      if (ignore && ignore.has(entry.name.replace(/\\/g, '/')) && !relDir) continue;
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
          if (oldStat.isFile() && oldStat.size === stat.size && oldStat.mtimeMs === stat.mtimeMs
            && filesHaveSameContent(oldFile, from)) {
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
        if (stat.isFile() && stat.size === info.size && stat.mtimeMs === info.mtimeMs
          && filesHaveSameContent(info.abs, existing.abs)) continue;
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

// Cheap change stamp for a Chrome extension version directory. Chrome writes
// package files with a fixed 1980 mtime, but the version directory itself and
// manifest.json receive the real unpack time, so a same-version re-extract is
// still detected without hashing hundreds of files on every sync tick.
function sourceDirStamp(dir) {
  try {
    const dirStat = fs.statSync(dir);
    const manifestStat = fs.statSync(path.join(dir, 'manifest.json'));
    return `${Math.trunc(dirStat.mtimeMs)}:${manifestStat.size}:${Math.trunc(manifestStat.mtimeMs)}`;
  } catch {
    return '';
  }
}

// Verify that an installed extension's entry scripts and one level of static
// relative imports actually exist on disk. Catches stale loader files left by
// an interrupted/same-version Chrome extension update before Electron tries
// (and fails) to register the service worker.
const LOADER_SCAN_MAX_BYTES = 256 * 1024;

function verifyExtensionFiles(dir) {
  try {
    if (!hasManifest(dir)) return false;
    const base = path.resolve(dir);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    if (!manifest || !manifest.manifest_version) return false;
    const bg = manifest.background && typeof manifest.background === 'object' ? manifest.background : null;
    if (bg && typeof bg.service_worker === 'string') {
      const sw = path.resolve(base, String(bg.service_worker).replace(/\\/g, '/'));
      if (!sw.startsWith(base + path.sep) || !fs.existsSync(sw)) return false;
      const queue = [sw];
      const seen = new Set();
      let checked = 0;
      while (queue.length && checked < 10) {
        const file = queue.shift();
        if (seen.has(file)) continue;
        seen.add(file);
        checked += 1;
        // Big bundled workers are already verified by existence; check their
        // size before reading so a multi-megabyte bundle never becomes a
        // main-thread UTF-8 string or import-parsing workload.
        let stat;
        try { stat = fs.statSync(file); } catch { return false; }
        if (!stat.isFile()) return false;
        if (stat.size > LOADER_SCAN_MAX_BYTES) continue;
        let text;
        try { text = fs.readFileSync(file, 'utf8'); } catch { return false; }
        const specs = [];
        for (const match of text.matchAll(/(?:^|[\r\n;])\s*import\s+(?:[^'"\r\n]*?\s+from\s+)?['"]([^'"]+)['"]\s*;?/g)) specs.push(match[1]);
        for (const match of text.matchAll(/importScripts\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.push(match[1]);
        for (const spec of specs) {
          if (!spec || !spec.startsWith('.')) continue;
          const target = path.resolve(path.dirname(file), spec);
          if (!target.startsWith(base + path.sep) || !fs.existsSync(target)) return false;
          queue.push(target);
        }
      }
    }
    if (bg && Array.isArray(bg.scripts)) {
      for (const script of bg.scripts) {
        if (!script) continue;
        const file = path.resolve(base, String(script));
        if (!file.startsWith(base + path.sep) || !fs.existsSync(file)) return false;
      }
    }
    if (bg && typeof bg.page === 'string') {
      const file = path.resolve(base, String(bg.page));
      if (!file.startsWith(base + path.sep) || !fs.existsSync(file)) return false;
    }
    return true;
  } catch {
    return false;
  }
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
  sourceDirStamp,
  verifyExtensionFiles,
};
