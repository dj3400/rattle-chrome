'use strict';

// Browser update client. Rattle Chrome is not distributed through a hosted
// update server, so the feed URL is configured per profile / environment
// (RATTLE_UPDATE_FEED or settings.updateFeed). The feed is JSON:
//   { "version": "0.2.0", "url": "https://host/RattleChrome-0.2.0.exe", "sha256": "...", "notes": "..." }
// The client compares versions, downloads the installer and verifies its hash.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { readBoundedResponseBuffer } = require('./image-utils');

function normalizeVersion(value) {
  return String(value || '').trim().replace(/^v/i, '');
}

function versionParts(value) {
  const clean = normalizeVersion(value).split(/[+-]/)[0];
  return clean.split('.').map((part) => {
    const match = /^\d+/.exec(part);
    return match ? Number(match[0]) : 0;
  });
}

function compareVersions(a, b) {
  const left = versionParts(a);
  const right = versionParts(b);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const l = left[i] || 0;
    const r = right[i] || 0;
    if (l > r) return 1;
    if (l < r) return -1;
  }
  return 0;
}

function parseFeed(json) {
  const data = typeof json === 'string' ? JSON.parse(json) : json;
  if (!data || typeof data !== 'object') throw new Error('Update feed is not valid JSON.');
  const version = normalizeVersion(data.version);
  if (!/^\d+(\.\d+){1,3}([+-][0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error('Update feed has an invalid version.');
  }
  let url = '';
  if (data.url != null) {
    try {
      const parsed = new URL(String(data.url));
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') url = parsed.toString();
    } catch { /* handled below */ }
    if (!url) throw new Error('Update feed has an invalid download URL.');
  }
  let sha256 = '';
  if (typeof data.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(data.sha256.trim())) {
    sha256 = data.sha256.trim().toLowerCase();
  }
  return {
    version,
    url,
    sha256,
    notes: typeof data.notes === 'string' ? data.notes.slice(0, 2000) : '',
  };
}

const DEFAULT_UPDATE_FEED_MAX_BYTES = 1024 * 1024;

async function checkForUpdate({ feedUrl, currentVersion, fetchImpl = globalThis.fetch, timeoutMs = 10000, maxBytes = DEFAULT_UPDATE_FEED_MAX_BYTES }) {
  if (!feedUrl) {
    return { configured: false, available: false, currentVersion: normalizeVersion(currentVersion), version: '', url: '', sha256: '', notes: '' };
  }
  const response = await fetchImpl(feedUrl, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`Update server returned HTTP ${response.status}.`);
  const buffer = await readBoundedResponseBuffer(response, maxBytes);
  if (!buffer) throw new Error('Update feed was too large or could not be read.');
  let data;
  try { data = JSON.parse(buffer.toString('utf8')); } catch { throw new Error('Update feed is not valid JSON.'); }
  const feed = parseFeed(data);
  const current = normalizeVersion(currentVersion);
  const available = compareVersions(feed.version, current) > 0;
  if (available && !feed.url) throw new Error('Update feed does not include a download URL.');
  return {
    configured: true,
    available,
    currentVersion: current,
    version: feed.version,
    url: available ? feed.url : '',
    sha256: available ? feed.sha256 : '',
    notes: feed.notes,
  };
}

const DEFAULT_UPDATE_MAX_BYTES = 512 * 1024 * 1024;

async function downloadUpdate({ url, sha256, destPath, fetchImpl = globalThis.fetch, timeoutMs = 120000, maxBytes = DEFAULT_UPDATE_MAX_BYTES }) {
  let parsed;
  try { parsed = new URL(String(url)); } catch { throw new Error('Invalid update download URL.'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('Invalid update download URL.');
  if (!destPath) throw new Error('A destination path is required.');
  if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new Error('Invalid update download size limit.');
  const response = await fetchImpl(parsed.toString(), { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`Update download failed with HTTP ${response.status}.`);
  const cancelResponse = async () => {
    try {
      if (response.body && typeof response.body.cancel === 'function') await response.body.cancel();
    } catch { /* the response may already be closed or locked */ }
  };
  const declaredLength = Number(response.headers && typeof response.headers.get === 'function'
    ? response.headers.get('content-length')
    : 0) || 0;
  if (declaredLength > maxBytes) {
    await cancelResponse();
    throw new Error('Update download is unexpectedly large.');
  }
  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
  const tmp = `${destPath}.${process.pid}.${Date.now()}.download`;
  const hash = crypto.createHash('sha256');
  let handle = null;
  let reader = null;
  let bytes = 0;
  const writeChunk = async (value) => {
    const chunk = Buffer.from(value);
    if (!chunk.length) return;
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error('Update download is unexpectedly large.');
    hash.update(chunk);
    let offset = 0;
    while (offset < chunk.length) {
      const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset, null);
      if (!bytesWritten) throw new Error('Could not write the update download.');
      offset += bytesWritten;
    }
  };
  try {
    handle = await fs.promises.open(tmp, 'w');
    if (response.body && typeof response.body.getReader === 'function') {
      reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await writeChunk(value);
      }
    } else if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
      for await (const value of response.body) await writeChunk(value);
    } else {
      throw new Error('Update download response does not provide a readable stream.');
    }
    await handle.close();
    handle = null;
    if (!bytes) throw new Error('Update download was empty.');
    const digest = hash.digest('hex');
    if (sha256 && digest !== String(sha256).toLowerCase()) {
      throw new Error('Update file failed SHA-256 verification.');
    }
    await fs.promises.rename(tmp, destPath);
    return { path: destPath, bytes, sha256: sha256 || digest };
  } catch (error) {
    if (reader) {
      try { await reader.cancel(); } catch { /* response may already be closed */ }
    }
    if (handle) {
      try { await handle.close(); } catch { /* best effort cleanup */ }
    }
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    await cancelResponse();
    throw error;
  } finally {
    if (reader) {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  }
}

function updateFileName(version, url) {
  let base = '';
  try { base = path.basename(new URL(String(url)).pathname); } catch { base = ''; }
  base = base.replace(/[^A-Za-z0-9._-]/g, '_');
  if (!base || !path.extname(base)) {
    base = `RattleChrome-${String(version || 'update').replace(/[^0-9A-Za-z._-]/g, '_')}.exe`;
  }
  return base;
}

module.exports = {
  normalizeVersion,
  compareVersions,
  parseFeed,
  checkForUpdate,
  downloadUpdate,
  updateFileName,
};
