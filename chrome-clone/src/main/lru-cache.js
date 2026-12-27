'use strict';

// Insertion-ordered LRU for small synchronous caches.
function createLruCache(limit) {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('Cache limit must be a positive integer');
  const entries = new Map();
  return {
    get(key) {
      if (!entries.has(key)) return undefined;
      const value = entries.get(key);
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set(key, value) {
      entries.delete(key);
      entries.set(key, value);
      while (entries.size > limit) entries.delete(entries.keys().next().value);
      return this;
    },
    delete(key) {
      return entries.delete(key);
    },
    clear() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}

module.exports = { createLruCache };
