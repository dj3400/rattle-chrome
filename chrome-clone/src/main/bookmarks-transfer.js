'use strict';

// Netscape bookmark-file export/import (the format Chrome reads and writes
// for "Export bookmarks" / "Import bookmarks"). Pure functions over the
// store's bookmark records ({ url, title, folder, dateAdded }) where folder
// is a slash path rooted at one of ROOTS. The Rattle core only models the
// flat url/title set; folder structure lives in the persisted projection.

const ROOTS = ['Bookmarks bar', 'Other bookmarks', 'Mobile bookmarks'];

// Chrome writes capitalized root names; accept any casing on import.
const ROOT_BY_LOWER = new Map(ROOTS.map((root) => [root.toLowerCase(), root]));
ROOT_BY_LOWER.set('bookmarks bar', 'Bookmarks bar');
ROOT_BY_LOWER.set('other bookmarks', 'Other bookmarks');
ROOT_BY_LOWER.set('mobile bookmarks', 'Mobile bookmarks');
ROOT_BY_LOWER.set('bookmarks', 'Bookmarks bar');
ROOT_BY_LOWER.set('other', 'Other bookmarks');

function escapeHtml(value, attr) {
  let out = String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  if (attr) out = out.replace(/"/g, '&quot;');
  return out;
}

function decodeEntities(value) {
  return String(value == null ? '' : value)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16) || 0))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10) || 0))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function toSeconds(ms, fallback) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  // Store timestamps are ms; tolerate already-seconds values.
  return Math.floor(n > 4102444800 ? n / 1000 : n);
}

// Split a store folder path into [root, ...subfolders], canonicalizing the
// root and folding unknown roots under "Other bookmarks".
function canonicalParts(folder) {
  const parts = String(folder || '')
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean);
  if (!parts.length) return ['Bookmarks bar'];
  const root = ROOT_BY_LOWER.get(parts[0].toLowerCase());
  if (root) return [root, ...parts.slice(1)];
  return ['Other bookmarks', ...parts];
}

function makeNode(name) {
  return { name, children: new Map(), bookmarks: [] };
}

// Build the standard NETSCAPE-Bookmark-file-1 document. `nowSeconds` is
// injectable for deterministic output (folder ADD_DATEs fall back to it).
function buildBookmarksHtml(bookmarks, options = {}) {
  const now = Number.isFinite(options.nowSeconds) ? Math.floor(options.nowSeconds) : Math.floor(Date.now() / 1000);
  const roots = new Map(ROOTS.map((root) => [root, makeNode(root)]));
  for (const raw of Array.isArray(bookmarks) ? bookmarks : []) {
    if (!raw || !raw.url) continue;
    const parts = canonicalParts(raw.folder);
    let node = roots.get(parts[0]);
    for (const segment of parts.slice(1)) {
      if (!node.children.has(segment)) node.children.set(segment, makeNode(segment));
      node = node.children.get(segment);
    }
    node.bookmarks.push({
      url: String(raw.url),
      title: String(raw.title || raw.url),
      seconds: toSeconds(raw.dateAdded, now),
    });
  }

  const lines = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>Bookmarks</TITLE>',
    '<H1>Bookmarks</H1>',
    '<DL><p>',
  ];

  function earliest(node) {
    let min = node.bookmarks.reduce((m, b) => Math.min(m, b.seconds), Infinity);
    for (const child of node.children.values()) min = Math.min(min, earliest(child));
    return Number.isFinite(min) ? min : now;
  }

  function renderNode(node, depth) {
    const indent = '    '.repeat(depth);
    for (const bookmark of node.bookmarks) {
      lines.push(`${indent}<DT><A HREF="${escapeHtml(bookmark.url, true)}" ADD_DATE="${bookmark.seconds}">${escapeHtml(bookmark.title)}</A>`);
    }
    for (const child of node.children.values()) {
      lines.push(`${indent}<DT><H3 ADD_DATE="${earliest(child)}">${escapeHtml(child.name)}</H3>`);
      lines.push(`${indent}<DL><p>`);
      renderNode(child, depth + 1);
      lines.push(`${indent}</DL><p>`);
    }
  }

  for (const root of roots.values()) {
    lines.push(`    <DT><H3 ADD_DATE="${earliest(root)}">${escapeHtml(root.name)}</H3>`);
    lines.push('    <DL><p>');
    renderNode(root, 2);
    lines.push('    </DL><p>');
  }
  lines.push('</DL><p>');
  return `${lines.join('\n')}\n`;
}

function parseAttrs(text) {
  const attrs = {};
  const re = /([A-Za-z][A-Za-z0-9_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let match;
  while ((match = re.exec(text || ''))) {
    attrs[match[1].toUpperCase()] = match[2] != null ? match[2] : (match[3] != null ? match[3] : match[4]);
  }
  return attrs;
}

// Parse a NETSCAPE-Bookmark-file-1 document into store-shaped entries:
// [{ url, title, folder, dateAdded(ms) }]. Malformed input yields [].
function parseBookmarksHtml(html) {
  const source = String(html == null ? '' : html);
  const entries = [];
  const stack = []; // folder names, outermost DL first
  let pendingFolder = null;
  const tagRe = /<(\/?)(DL|H3|A)\b([^>]*)>([^<]*)/gi;
  let match;
  while ((match = tagRe.exec(source))) {
    const closing = match[1] === '/';
    const tag = match[2].toUpperCase();
    const attrsText = match[3] || '';
    const text = match[4] || '';
    if (closing) {
      if (tag === 'DL') stack.pop();
      continue;
    }
    if (tag === 'H3') {
      pendingFolder = decodeEntities(text).trim();
    } else if (tag === 'DL') {
      if (pendingFolder) {
        stack.push(pendingFolder);
        pendingFolder = null;
      } else {
        stack.push(null);
      }
    } else if (tag === 'A') {
      const attrs = parseAttrs(attrsText);
      const url = decodeEntities(attrs.HREF || '').trim();
      if (!url) continue;
      const folderParts = stack.filter(Boolean);
      if (pendingFolder) folderParts.push(pendingFolder);
      const parts = folderParts.length ? canonicalParts(folderParts.join('/')) : ['Other bookmarks'];
      const seconds = Number(attrs.ADD_DATE);
      entries.push({
        url,
        title: decodeEntities(text).trim() || url,
        folder: parts.join('/'),
        dateAdded: Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) * 1000 : 0,
      });
    }
  }
  return entries;
}

module.exports = { buildBookmarksHtml, parseBookmarksHtml, canonicalParts, ROOTS };
