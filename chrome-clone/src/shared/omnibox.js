'use strict';

// Local omnibox rows share one ranking pipeline. Chrome does not present all
// history rows before all bookmarks; match quality and frecency decide the
// order, with a small bookmark boost for otherwise equivalent matches.
function matchTier(query, entry) {
  const q = String(query || '').trim().toLowerCase();
  const url = String(entry && entry.url || '').toLowerCase();
  const title = String(entry && entry.title || '').toLowerCase();
  if (!q || (!url && !title)) return 0;
  if (url === q || title === q) return 4;
  if (url.startsWith(q) || title.startsWith(q)) return 3;
  if (url.includes(q) || title.includes(q)) return 2;
  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length > 1 && tokens.every((token) => url.includes(token) || title.includes(token))) return 1;
  return 0;
}

function recencyScore(timestamp, nowMs) {
  const ageDays = Math.max(0, nowMs - (Number(timestamp) || 0)) / 86400000;
  if (ageDays < 1) return 24;
  if (ageDays < 7) return 16;
  if (ageDays < 30) return 8;
  if (ageDays < 90) return 3;
  return 0;
}

function frecencyScore(query, entry, source, nowMs) {
  const visits = source === 'history' ? Math.max(1, Number(entry.visitCount) || 1) : 1;
  let score = Math.log2(1 + visits) * 8 + recencyScore(entry.lastVisitTime || entry.dateAdded, nowMs);
  if (source === 'bookmark') score += 6;
  const hostMatch = /^https?:\/\/([^/?#]+)/i.exec(String(entry.url || ''));
  if (hostMatch) {
    const host = hostMatch[1].toLowerCase();
    const q = String(query || '').trim().toLowerCase();
    if (host === q || host.startsWith(`${q}.`)) score += 18;
  }
  return score;
}

// Returns new row objects tagged with `source`; input entries are not mutated.
// The optional nowMs argument makes the scoring deterministic in tests.
function rankLocalSuggestions(query, history = [], bookmarks = [], limit = 10, nowMs = Date.now()) {
  const ranked = [];
  let sequence = 0;
  for (const [source, entries] of [['history', history], ['bookmark', bookmarks]]) {
    for (const entry of entries || []) {
      if (!entry || !entry.url) continue;
      const tier = matchTier(query, entry);
      if (!tier) continue;
      ranked.push({
        entry,
        source,
        sequence: sequence++,
        score: tier * 1000 + frecencyScore(query, entry, source, nowMs),
      });
    }
  }
  ranked.sort((a, b) => (b.score - a.score) || (a.sequence - b.sequence));
  const seen = new Set();
  const out = [];
  for (const item of ranked) {
    const key = String(item.entry.url).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...item.entry, source: item.source });
    if (out.length >= limit) break;
  }
  return out;
}

module.exports = { matchTier, frecencyScore, rankLocalSuggestions };
