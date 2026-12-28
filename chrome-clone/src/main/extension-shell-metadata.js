'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readFileWithinLimit } = require('./image-utils');

// Shell metadata does not need the extension compatibility shim. Keep this
// reader small so loading it cannot initialize the large shim module.
function readManifestForShell(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  } catch {
    return null;
  }
}

function extensionIconDataUrl(ext, manifest) {
  try {
    const source = (manifest && ((manifest.action && manifest.action.default_icon) || manifest.icons)) || null;
    if (!source) return '';
    let rel = '';
    if (typeof source === 'string') rel = source;
    else if (typeof source === 'object') {
      const keys = Object.keys(source).map((key) => ({ key, n: Number(key) || 0 })).sort((a, b) => b.n - a.n);
      if (keys.length) rel = source[keys[0].key];
    }
    if (!rel) return '';
    const base = path.resolve(ext.path);
    const file = path.resolve(base, String(rel).replace(/^\/+/, ''));
    if (!file.startsWith(base + path.sep) || !fs.existsSync(file)) return '';
    const bytes = readFileWithinLimit(file, 512 * 1024);
    if (!bytes) return '';
    const extName = path.extname(file).toLowerCase();
    const mime = extName === '.svg' ? 'image/svg+xml' : extName === '.webp' ? 'image/webp' : 'image/png';
    return `data:${mime};base64,${bytes.toString('base64')}`;
  } catch {
    return '';
  }
}

module.exports = { readManifestForShell, extensionIconDataUrl };
