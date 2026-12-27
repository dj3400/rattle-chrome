'use strict';

// Insertion-ordered LRU with an optional entry-byte budget.
function createLruCache(limit, options = {}) {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('Cache limit must be a positive integer');
  const maxBytes = options.maxBytes === undefined ? Infinity : options.maxBytes;
  const byteSize = options.byteSize === undefined ? (() => 0) : options.byteSize;
  if (maxBytes !== Infinity && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
    throw new RangeError('Cache byte limit must be a non-negative safe integer');
  }
  if (typeof byteSize !== 'function') throw new TypeError('byteSize must be a function');
  const entries = new Map(); // key -> { value, size }
  let bytes = 0;
  const remove = (key) => {
    const entry = entries.get(key);
    if (!entry) return false;
    entries.delete(key);
    bytes -= entry.size;
    return true;
  };
  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    set(key, value) {
      const size = byteSize(value);
      if (!Number.isSafeInteger(size) || size < 0) {
        throw new RangeError('byteSize must return a non-negative safe integer');
      }
      // Do not retain an individually oversized value or flush unrelated entries.
      if (size > maxBytes) {
        remove(key);
        return this;
      }
      remove(key);
      const entry = { value, size };
      entries.set(key, entry);
      bytes += size;
      while (entries.size > limit || bytes > maxBytes) remove(entries.keys().next().value);
      return this;
    },
    delete(key) {
      return remove(key);
    },
    clear() {
      entries.clear();
      bytes = 0;
    },
    get size() {
      return entries.size;
    },
    get bytes() {
      return bytes;
    },
  };
}

module.exports = { createLruCache };
