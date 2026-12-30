'use strict';

// Post-package trim for the Windows distribution. Rattle's UI and native
// dialogs are English, so keep only the en-US Chromium locale pak instead of
// shipping ~55 unused locale packs (~48 MB). Everything else in the Electron
// runtime (DRM/Widevine, GPU fallback DLLs, ffmpeg, resources) is preserved.
const fs = require('node:fs');
const path = require('node:path');

// Optional arg: distribution root to prune (default: dist). Candidate
// builds in separate directories pass their root so the live dist/ install
// is never touched.
const distRoot = process.argv[2] || 'dist';
const distDir = path.join(__dirname, '..', distRoot, 'Rattle Chrome-win32-x64');
if (!fs.existsSync(distDir)) {
  console.error('[prune-dist] dist directory not found:', distDir);
  process.exit(1);
}

const localesDir = path.join(distDir, 'locales');
const keep = new Set(['en-US.pak']);
let removedFiles = 0;
let removedBytes = 0;
if (fs.existsSync(localesDir)) {
  for (const name of fs.readdirSync(localesDir)) {
    if (!/\.pak$/i.test(name) || keep.has(name)) continue;
    const full = path.join(localesDir, name);
    try {
      const stat = fs.statSync(full);
      if (!stat.isFile()) continue;
      fs.unlinkSync(full);
      removedFiles += 1;
      removedBytes += stat.size;
    } catch (error) {
      console.warn('[prune-dist] could not remove locale', name, error.message);
    }
  }
}

// Drop an accidentally bundled scratch temp directory if an older build left
// one inside resources (app.asar is trimmed by the packager --ignore rules).
const scratchDirs = [
  path.join(distDir, 'resources', 'app', '.tmp-ext-test'),
  path.join(distDir, 'resources', 'app.asar.unpacked', '.tmp-ext-test'),
];
for (const dir of scratchDirs) {
  if (!fs.existsSync(dir)) continue;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`[prune-dist] removed ${removedFiles} locale packs (${(removedBytes / (1024 * 1024)).toFixed(1)} MB)`);
