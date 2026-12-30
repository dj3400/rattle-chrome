'use strict';

// Read-only snapshots of installed-Chrome profile files.
//
// Chrome's profile is NEVER modified: migration/sync code reads copies made
// here (in a temp directory that callers delete afterwards). SQLite files
// are copied together with their -wal/-shm/-journal siblings so the copy is
// a consistent snapshot even while Chrome is running; the copy is then
// opened read-only. Copying may briefly contend with Chrome's file locks —
// we retry a few times and then give up with a clear error instead of ever
// opening the live file writable.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'];

function sleepSync(ms) {
  // Short lock-contention retries; Atomics.wait is available on Node's main
  // thread and keeps this helper synchronous like the other import code.
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* spin fallback */ }
  }
}

function copyWithRetry(source, dest, attempts = 5) {
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      fs.copyFileSync(source, dest);
      return true;
    } catch (error) {
      lastError = error;
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(error.code) || attempt === attempts - 1) throw error;
      sleepSync(200 * (attempt + 1));
    }
  }
  if (lastError) throw lastError;
  return false;
}

// Copy <profileDir>/<fileName> (+ SQLite sidecars) into a fresh temp dir.
// Returns { dir, file } or null when the source file does not exist.
function snapshotProfileFile(profileDir, fileName, tmpRoot = null) {
  const source = path.join(profileDir, fileName);
  if (!fs.existsSync(source)) return null;
  const dir = tmpRoot ? fs.mkdtempSync(path.join(tmpRoot, 'snap-')) : fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-chrome-snap-'));
  const file = path.join(dir, path.basename(fileName));
  copyWithRetry(source, file);
  for (const suffix of SIDECAR_SUFFIXES) {
    const sideSource = source + suffix;
    if (fs.existsSync(sideSource)) {
      try { copyWithRetry(sideSource, file + suffix, 2); } catch { /* torn sidecar: main file still usable */ }
    }
  }
  return { dir, file };
}

function removeSnapshot(snapshot) {
  if (!snapshot || !snapshot.dir) return;
  try { fs.rmSync(snapshot.dir, { recursive: true, force: true }); } catch { /* temp cleanup is best-effort */ }
}

// Open a snapshot copy read-only with node:sqlite and run fn(db). The live
// Chrome file is never opened. Throws a descriptive error when node:sqlite
// is unavailable (plain older Node in tests).
function withReadonlySqlite(file, fn) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch {
    throw new Error('node:sqlite is unavailable in this runtime; cannot read the Chrome database snapshot.');
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return fn(db);
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }
}

module.exports = {
  snapshotProfileFile,
  removeSnapshot,
  withReadonlySqlite,
  copyWithRetry,
};
