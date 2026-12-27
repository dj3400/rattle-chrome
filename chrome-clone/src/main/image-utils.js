'use strict';

const fs = require('node:fs');

function checkMaxBytes(maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new Error('maxBytes must be a non-negative safe integer');
  }
}

/**
 * Read a regular file without allocating a file-data buffer larger than
 * maxBytes. The file is re-checked after reading so a concurrent grow/shrink
 * cannot produce a partial or oversized icon buffer.
 * Returns a Buffer, or null for a non-file/oversized/changed file.
 */
function readFileWithinLimit(filePath, maxBytes) {
  if (typeof filePath !== 'string' || !filePath) throw new Error('A file path is required');
  checkMaxBytes(maxBytes);
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !Number.isSafeInteger(stat.size) || stat.size < 0 || stat.size > maxBytes) return null;
    const size = stat.size;
    const buffer = Buffer.allocUnsafe(size);
    let total = 0;
    while (total < size) {
      const count = fs.readSync(fd, buffer, total, size - total, null);
      if (count === 0) break;
      total += count;
    }
    if (total !== size) return null;
    // Detect growth after fstat without reading an unbounded amount.
    const extra = Buffer.alloc(1);
    if (fs.readSync(fd, extra, 0, 1, null) !== 0) return null;
    return buffer;
  } finally {
    fs.closeSync(fd);
  }
}

async function cancelBody(body) {
  if (body && typeof body.cancel === 'function') {
    try { await body.cancel(); } catch { /* best effort */ }
  }
}

async function cancelReader(reader) {
  if (reader && typeof reader.cancel === 'function') {
    try { await reader.cancel(); } catch { /* best effort */ }
  }
}

/**
 * Read a fetch response body with a hard byte limit. Returns null for empty,
 * oversized, invalid, or non-streaming responses. In particular, this never
 * falls back to response.arrayBuffer(), which could allocate an unbounded body.
 */
async function readBoundedResponseBuffer(response, maxBytes) {
  checkMaxBytes(maxBytes);
  if (!response) return null;
  const declaredLength = response.headers && typeof response.headers.get === 'function'
    ? Number(response.headers.get('content-length') || 0)
    : 0;
  if (declaredLength > maxBytes) {
    await cancelBody(response.body);
    return null;
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    await cancelBody(response.body);
    return null;
  }

  let reader = null;
  let readerActive = false;
  const chunks = [];
  let total = 0;
  try {
    reader = response.body.getReader();
    readerActive = true;
    for (;;) {
      const item = await reader.read();
      if (!item || typeof item.done !== 'boolean') return null;
      if (item.done) {
        readerActive = false;
        break;
      }
      const value = item.value;
      if (!value || typeof value.byteLength !== 'number') return null;
      total += value.byteLength;
      if (total > maxBytes) {
        await cancelReader(reader);
        readerActive = false;
        return null;
      }
      if (value instanceof ArrayBuffer) {
        chunks.push(Buffer.from(value));
      } else if (ArrayBuffer.isView(value)) {
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      } else {
        return null;
      }
    }
    if (!total) return null;
    return Buffer.concat(chunks, total);
  } catch {
    return null;
  } finally {
    if (reader) {
      if (readerActive) await cancelReader(reader);
      try { reader.releaseLock(); } catch { /* best effort */ }
    }
  }
}

function captureImageDataUrl(image, options = {}) {
  if (!image) throw new Error('No captured image is available');
  const opts = options && typeof options === 'object' ? options : {};
  const format = String(opts.format || 'png').toLowerCase();
  if (format === 'png') {
    if (typeof image.toDataURL !== 'function') throw new Error('PNG capture is unavailable');
    const dataUrl = image.toDataURL();
    const prefix = 'data:image/png;base64,';
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith(prefix) || dataUrl.length <= prefix.length) {
      throw new Error('PNG capture returned an invalid image');
    }
    return dataUrl;
  }
  if (format === 'jpeg') {
    if (typeof image.toJPEG !== 'function') throw new Error('JPEG capture is unavailable');
    const requested = Number(opts.quality == null ? 100 : opts.quality);
    const quality = Number.isFinite(requested) ? Math.max(0, Math.min(100, Math.round(requested))) : 100;
    const bytes = image.toJPEG(quality);
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new Error('JPEG capture returned an invalid image');
    return `data:image/jpeg;base64,${bytes.toString('base64')}`;
  }
  throw new Error(`Unsupported capture format: ${format}`);
}

module.exports = { readFileWithinLimit, readBoundedResponseBuffer, captureImageDataUrl };
