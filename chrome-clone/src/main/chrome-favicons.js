'use strict';

// Import site icons directly from the installed Google Chrome profile's
// Favicons SQLite database so bookmarks mirror Chrome's own cached icons.
// The database is copied to a temporary folder first because Chrome keeps it
// open while running. If node:sqlite is unavailable or the file is missing,
// this quietly does nothing and the normal site-favicon fetcher takes over.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const chromeImport = require('./chrome-import');

let memoKey = '';
let memoFailed = false;
let memoRetryAfter = 0;

function faviconHostFor(url) {
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol)) return '';
    const host = parsed.hostname.replace(/^www\./i, '').toLowerCase();
    return /^[a-z0-9.-]+$/.test(host) ? host : '';
  } catch {
    return '';
  }
}

function imageMime(buffer) {
  if (!buffer || buffer.length < 4) return '';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'image/jpeg';
  if (buffer[0] === 0x00 && buffer[1] === 0x00 && buffer[2] === 0x01 && buffer[3] === 0x00) return 'image/x-icon';
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (/^\s*<svg[\s>]/i.test(buffer.toString('utf8', 0, Math.min(buffer.length, 256)))) return 'image/svg+xml';
  return '';
}

function faviconFileFor(chromeDataDir) {
  const profiles = chromeImport.listChromeProfiles(chromeDataDir);
  if (!profiles.length) return '';
  const profile = profiles.find((item) => item.name === 'Default') || profiles[0];
  const file = path.join(profile.dir, 'Favicons');
  return fs.existsSync(file) ? file : '';
}

function candidateScore(width) {
  const w = Number(width) || 0;
  // Prefer the largest icon up to 64px (crisp at 16px on HiDPI displays),
  // then fall back to the smallest oversized icon.
  if (w > 0 && w <= 64) return w;
  return w > 64 ? 64 - Math.min(w - 64, 32) * 0.01 : 0;
}

function readChromeFaviconMap(chromeDataDir, bookmarks) {
  const dbFile = faviconFileFor(chromeDataDir);
  if (!dbFile) return {};
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch {
    return {};
  }
  const bookmarkList = (Array.isArray(bookmarks) ? bookmarks : [])
    .filter((bookmark) => bookmark && typeof bookmark.url === 'string' && faviconHostFor(bookmark.url));
  const neededHosts = new Set(bookmarkList.map((bookmark) => faviconHostFor(bookmark.url)));
  if (!neededHosts.size) return {};
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-chrome-favicons-'));
  const copy = path.join(tmpDir, 'Favicons');
  let db = null;
  try {
    fs.copyFileSync(dbFile, copy);
    for (const suffix of ['-journal', '-wal', '-shm']) {
      if (fs.existsSync(`${dbFile}${suffix}`)) {
        try { fs.copyFileSync(`${dbFile}${suffix}`, `${copy}${suffix}`); } catch { /* ignore */ }
      }
    }
    db = new DatabaseSync(copy, { readOnly: true });
    // Read only lightweight mapping/bitmap metadata first. Icon blobs can add
    // up to many megabytes in Chrome's database; only the handful of icons
    // actually referenced by Rattle bookmarks are decoded.
    const mappings = db.prepare('SELECT page_url AS pageUrl, icon_id AS iconId FROM icon_mapping').all();
    const bitmapMeta = db.prepare('SELECT icon_id AS iconId, width AS width, height AS height FROM favicon_bitmaps WHERE length(image_data) > 0').all();

    const metaByIcon = new Map();
    for (const row of bitmapMeta) {
      const iconId = Number(row && row.iconId);
      if (!Number.isFinite(iconId)) continue;
      const width = Number(row.width) || 0;
      const score = candidateScore(width);
      const current = metaByIcon.get(iconId);
      if (!current || score > current.score) {
        metaByIcon.set(iconId, { width, height: Number(row.height) || 0, score });
      }
    }

    const bestByPage = new Map();
    const bestByHost = new Map();
    for (const row of mappings) {
      if (!row || !row.pageUrl) continue;
      const pageUrl = String(row.pageUrl);
      const host = faviconHostFor(pageUrl);
      if (!host || !neededHosts.has(host)) continue;
      const iconId = Number(row.iconId);
      const meta = metaByIcon.get(iconId);
      if (!meta) continue;
      const candidate = { iconId, width: meta.width, height: meta.height, score: meta.score, host, pageUrl };
      const currentPage = bestByPage.get(pageUrl);
      if (!currentPage || candidate.score > currentPage.score) bestByPage.set(pageUrl, candidate);
      const currentHost = bestByHost.get(host);
      if (!currentHost || candidate.score > currentHost.score) bestByHost.set(host, candidate);
    }

    const chosenByHost = new Map();
    const chosenIcons = new Set();
    for (const bookmark of bookmarkList) {
      const host = faviconHostFor(bookmark.url);
      if (!host || chosenByHost.has(host)) continue;
      let candidate = bestByPage.get(bookmark.url);
      if (!candidate) {
        try {
          const parsed = new URL(bookmark.url);
          candidate = bestByPage.get(`${parsed.origin}/`);
        } catch { /* ignore */ }
      }
      if (!candidate) candidate = bestByHost.get(host);
      if (candidate) {
        chosenByHost.set(host, candidate);
        chosenIcons.add(candidate.iconId);
      }
    }
    if (!chosenIcons.size) return {};

    const blobsByIcon = new Map();
    const iconIds = [...chosenIcons];
    // SQLite parameter limits vary; query in bounded chunks.
    for (let offset = 0; offset < iconIds.length; offset += 400) {
      const chunk = iconIds.slice(offset, offset + 400);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = db.prepare(`
        SELECT icon_id AS iconId, width AS width, image_data AS image
        FROM favicon_bitmaps
        WHERE icon_id IN (${placeholders}) AND length(image_data) > 0
      `).all(...chunk);
      for (const row of rows) {
        if (!row || !row.image) continue;
        const iconId = Number(row.iconId);
        const buffer = Buffer.isBuffer(row.image) ? row.image : Buffer.from(row.image);
        const mime = imageMime(buffer);
        if (!mime) continue;
        const dataUrl = `data:${mime};base64,${buffer.toString('base64')}`;
        if (dataUrl.length > 32000) continue;
        const score = candidateScore(row.width);
        const current = blobsByIcon.get(iconId);
        if (!current || score > current.score) blobsByIcon.set(iconId, { dataUrl, score });
      }
    }

    const result = {};
    for (const [host, candidate] of chosenByHost) {
      const blob = blobsByIcon.get(candidate.iconId);
      if (blob) result[host] = blob.dataUrl;
    }
    return result;
  } catch {
    return {};
  } finally {
    try { if (db) db.close(); } catch { /* ignore */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function syncChromeFavicons({ store, chromeDataDir, now = Date.now() } = {}) {
  if (!store) return { changed: false, count: 0 };
  const dbFile = faviconFileFor(chromeDataDir);
  if (!dbFile) return { changed: false, count: 0 };
  let stat;
  try { stat = fs.statSync(dbFile); } catch { return { changed: false, count: 0 }; }
  const bookmarks = Array.isArray(store.data.bookmarks) ? store.data.bookmarks : [];
  // Skip the SQLite copy/query when every bookmarked host already has an icon
  // cached in the profile; Chrome's 4 MB+ Favicons DB otherwise made startup
  // and bookmark-heavy syncs block the main process.
  const cachedFavicons = store.data.favicons || {};
  let missingFavicon = false;
  for (const bookmark of bookmarks) {
    const host = faviconHostFor(bookmark && bookmark.url);
    if (!host) continue;
    const cached = cachedFavicons[host];
    if (!cached || typeof cached.data !== 'string' || !cached.data) { missingFavicon = true; break; }
  }
  if (!missingFavicon) return { changed: false, count: 0 };
  const bookmarkHash = crypto.createHash('md5')
    .update(bookmarks.map((entry) => String(entry && entry.url || '')).join('\n'))
    .digest('hex');
  // Reading/copying Chrome's Favicons SQLite database is expensive (hundreds
  // of ms on large profiles). It only matters when the bookmark set changes
  // or on an explicit/manual sync, not every time Chrome adds an icon while
  // browsing. Key the memo by bookmarks and retry failures at most every 5 min.
  const realNow = Date.now();
  const key = `${dbFile}:${bookmarkHash}`;
  if (key === memoKey && (!memoFailed || realNow < memoRetryAfter)) {
    return { changed: false, count: 0 };
  }
  memoKey = key;
  const map = readChromeFaviconMap(chromeDataDir, bookmarks);
  if (!Object.keys(map).length) {
    memoFailed = true;
    memoRetryAfter = realNow + 5 * 60 * 1000;
    return { changed: false, count: 0 };
  }
  memoFailed = false;
  memoRetryAfter = 0;
  const entries = {};
  for (const [host, dataUrl] of Object.entries(map)) {
    const existing = store.data.favicons && store.data.favicons[host];
    if (!existing || existing.data !== dataUrl) entries[host] = dataUrl;
  }
  const count = Object.keys(entries).length;
  if (!count) return { changed: false, count: 0 };
  // Keep the timestamp hook for callers that want deterministic state.
  void now;
  const changed = store.setFavicons(entries);
  return { changed, count };
}

module.exports = {
  faviconHostFor,
  imageMime,
  readChromeFaviconMap,
  syncChromeFavicons,
};
