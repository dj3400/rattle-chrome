'use strict';

// A small LRU cache for promise-valued resources. In-flight reads are shared,
// and a failed read is removed only if it is still the current entry.
function createBoundedPromiseCache(limit, loader) {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('Cache limit must be a positive integer');
  if (typeof loader !== 'function') throw new TypeError('Cache loader must be a function');
  const entries = new Map();
  return {
    get(key) {
      const cached = entries.get(key);
      if (cached) {
        entries.delete(key);
        entries.set(key, cached);
        return cached;
      }
      let reading;
      try {
        reading = Promise.resolve(loader(key));
      } catch (error) {
        reading = Promise.reject(error);
      }
      entries.set(key, reading);
      while (entries.size > limit) entries.delete(entries.keys().next().value);
      reading.catch(() => {
        if (entries.get(key) === reading) entries.delete(key);
      });
      return reading;
    },
    clear() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}

module.exports = { createBoundedPromiseCache };
