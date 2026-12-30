'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  parseExtensionId,
  storeDownloadUrl,
  parseCrxHeader,
  extractZip,
  isSafeZipEntryName,
  installCrxBuffer,
  installCrxFile,
  downloadCrx,
  downloadCrxToFile,
} = require('../src/main/crx');

// Real-world shaped IDs (32 characters, each in a-p).
const ID = 'cjpalhdlnbpafiamejdnhcphjbkeiagm';
const ID_2 = 'ponmlkjihgfedcbaponmlkjihgfedcba';

// ---------------------------------------------------------------------------
// Synthetic ZIP / CRX builders (stored entries only, no external tools)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function u32(value) {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(value >>> 0, 0);
  return buf;
}

/** Build a ZIP archive with stored (uncompressed) entries. */
function buildStoredZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);        // version needed to extract
    local.writeUInt16LE(0x0800, 6);    // general purpose flags: UTF-8 names
    local.writeUInt16LE(0, 8);         // compression method: stored
    local.writeUInt16LE(0, 10);        // modification time
    local.writeUInt16LE(0x0021, 12);   // modification date (1980-01-01)
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);        // extra field length
    locals.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);      // version made by
    central.writeUInt16LE(20, 6);      // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x0021, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);      // extra field length
    central.writeUInt16LE(0, 32);      // comment length
    central.writeUInt16LE(0, 34);      // disk number start
    central.writeUInt16LE(0, 36);      // internal attributes
    central.writeUInt32LE(0, 38);      // external attributes
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + data.length;
  }
  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(Object.keys(entries).length, 8);
  eocd.writeUInt16LE(Object.keys(entries).length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralDir, eocd]);
}

const CRX3_HEADER = Buffer.from([0x0a, 0x04, 0x08, 0x01, 0x12, 0x02, 0x68, 0x69]);

function buildCrx3(zip, header = CRX3_HEADER) {
  return Buffer.concat([Buffer.from('Cr24', 'latin1'), u32(3), u32(header.length), header, zip]);
}

function buildCrx2(zip, publicKey = Buffer.from('fake-public-key-bytes'), signature = Buffer.from('fake-signature-bytes')) {
  return Buffer.concat([
    Buffer.from('Cr24', 'latin1'),
    u32(2),
    u32(publicKey.length),
    u32(signature.length),
    publicKey,
    signature,
    zip,
  ]);
}

function makeTempRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rattle-crx-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const SAMPLE_MANIFEST = JSON.stringify({
  manifest_version: 3,
  name: 'Synthetic Test Extension',
  version: '1.2.3',
  description: 'Created by test/crx.test.js',
}, null, 2);

// ---------------------------------------------------------------------------
// parseExtensionId
// ---------------------------------------------------------------------------

test('parseExtensionId accepts raw IDs, with surrounding whitespace', () => {
  assert.equal(parseExtensionId(ID), ID);
  assert.equal(parseExtensionId(`  ${ID}\n`), ID);
  assert.equal(parseExtensionId(ID_2), ID_2);
  assert.equal(parseExtensionId(`\t ${ID_2} `), ID_2);
});

test('parseExtensionId accepts chromewebstore.google.com detail URLs', () => {
  assert.equal(parseExtensionId(`https://chromewebstore.google.com/detail/ublock-origin/${ID}`), ID);
  assert.equal(parseExtensionId(`https://chromewebstore.google.com/detail/ublock-origin/${ID}/`), ID);
  assert.equal(parseExtensionId(`https://chromewebstore.google.com/detail/ublock-origin/${ID}?hl=en&authuser=0`), ID);
  assert.equal(parseExtensionId(`https://chromewebstore.google.com/detail/ublock-origin/${ID}#reviews`), ID);
  assert.equal(parseExtensionId(`https://chromewebstore.google.com/detail/${ID}`), ID);
  assert.equal(parseExtensionId(`https://www.chromewebstore.google.com/detail/ublock-origin/${ID}`), ID);
  assert.equal(parseExtensionId(`chromewebstore.google.com/detail/ublock-origin/${ID}?hl=en`), ID);
});

test('parseExtensionId accepts chrome.google.com/webstore detail URLs', () => {
  assert.equal(parseExtensionId(`https://chrome.google.com/webstore/detail/ublock-origin/${ID}`), ID);
  assert.equal(parseExtensionId(`https://chrome.google.com/webstore/detail/ublock-origin/${ID}/?hl=en`), ID);
  assert.equal(parseExtensionId(`https://chrome.google.com/webstore/detail/ublock-origin/${ID}?hl=en&gl=US#detail`), ID);
  assert.equal(parseExtensionId(`https://chrome.google.com/webstore/detail/${ID}`), ID);
  assert.equal(parseExtensionId(`http://chrome.google.com/webstore/detail/ublock-origin/${ID}`), ID);
  assert.equal(parseExtensionId(`chrome.google.com/webstore/detail/ublock-origin/${ID}`), ID);
});

test('parseExtensionId rejects malformed IDs and non-store inputs', () => {
  const invalid = [
    '',
    '   ',
    null,
    undefined,
    42,
    {},
    [ID],
    'cjpalhdlnbpafiamejdnhcphjbkeiag',      // 31 chars
    'cjpalhdlnbpafiamejdnhcphjbkeiagmm',    // 33 chars
    'zjpalhdlnbpafiamejdnhcphjbkeiagm',     // z is outside a-p
    'cjpalhdlnbpafiamejdnhcphjbkeiag0',     // 0 is outside a-p
    'CJPALHDLNBPAFIAMEJDNHCPHJBKEIAGM',     // uppercase
    `https://example.com/detail/ublock-origin/${ID}`,
    `https://chromewebstore.google.com/category/${ID}`,
    `https://chromewebstore.google.com/detail/ublock-origin/${ID}/extra`,
    `https://chromewebstore.google.com/detail/ublock-origin/${ID.toUpperCase()}`,
    'https://chromewebstore.google.com/detail/ublock-origin/',
    'https://chromewebstore.google.com/',
    `https://chrome.google.com/detail/ublock-origin/${ID}`,
    `https://chrome.google.com/webstore/category/${ID}`,
    `https://clients2.google.com/service/update2/crx?x=id%3D${ID}%26uc`,
    `javascript:alert('${ID}')`,
    `file:///C:/detail/ublock-origin/${ID}`,
    `not a url ${ID}`,
  ];
  for (const value of invalid) {
    assert.equal(parseExtensionId(value), null, `expected null for ${JSON.stringify(value)}`);
  }
});

// ---------------------------------------------------------------------------
// storeDownloadUrl
// ---------------------------------------------------------------------------

test('storeDownloadUrl builds the standard CRX update URL', () => {
  const url = storeDownloadUrl(ID);
  assert.equal(
    url,
    `https://clients2.google.com/service/update2/crx?response=redirect&prodversion=159.0.0.0&acceptformat=crx2,crx3&x=id%3D${ID}%26uc`,
  );
  const parsed = new URL(url);
  assert.equal(parsed.origin + parsed.pathname, 'https://clients2.google.com/service/update2/crx');
  assert.equal(parsed.searchParams.get('response'), 'redirect');
  assert.equal(parsed.searchParams.get('prodversion'), '159.0.0.0');
  assert.equal(parsed.searchParams.get('acceptformat'), 'crx2,crx3');
  assert.equal(parsed.searchParams.get('x'), `id=${ID}&uc`);
});

test('storeDownloadUrl encodes prodVersion and accepts a custom version', () => {
  const url = storeDownloadUrl(ID_2, '120.0.6099.109 beta+1');
  assert.ok(url.includes('prodversion=120.0.6099.109%20beta%2B1&'), url);
  assert.ok(url.includes(`x=id%3D${ID_2}%26uc`), url);
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get('prodversion'), '120.0.6099.109 beta+1');
  // Empty / null prodVersion falls back to the default.
  assert.ok(storeDownloadUrl(ID, '').includes('prodversion=159.0.0.0&'));
  assert.ok(storeDownloadUrl(ID, null).includes('prodversion=159.0.0.0&'));
});

test('storeDownloadUrl rejects IDs that are not 32 a-p characters', () => {
  assert.throws(() => storeDownloadUrl('not-an-id'), /Invalid extension ID/);
  assert.throws(() => storeDownloadUrl(''), /Invalid extension ID/);
  assert.throws(() => storeDownloadUrl(ID.toUpperCase()), /Invalid extension ID/);
  assert.throws(() => storeDownloadUrl(null), /Invalid extension ID/);
});

// ---------------------------------------------------------------------------
// parseCrxHeader
// ---------------------------------------------------------------------------

test('parseCrxHeader reads a CRX3 header and returns the ZIP view', () => {
  const zip = buildStoredZip({ 'manifest.json': SAMPLE_MANIFEST });
  const crx = buildCrx3(zip);
  const header = parseCrxHeader(crx);
  assert.equal(header.version, 3);
  assert.equal(header.zipOffset, 12 + CRX3_HEADER.length);
  assert.ok(Buffer.isBuffer(header.zip));
  assert.ok(header.zip.equals(zip));
  assert.equal(header.zip.toString('latin1', 0, 2), 'PK');

  // A larger header (e.g. a real protobuf header) moves the offset accordingly.
  const bigHeader = Buffer.alloc(1024, 0x2a);
  const big = parseCrxHeader(buildCrx3(zip, bigHeader));
  assert.equal(big.zipOffset, 12 + 1024);
  assert.ok(big.zip.equals(zip));
});

test('parseCrxHeader accepts Uint8Array views with a non-zero byteOffset', () => {
  const zip = buildStoredZip({ 'manifest.json': SAMPLE_MANIFEST });
  const crx = buildCrx3(zip);
  const padded = Buffer.concat([Buffer.from([0xaa, 0xbb, 0xcc]), crx, Buffer.from([0xdd])]);
  const view = new Uint8Array(padded.buffer, padded.byteOffset + 3, crx.length);
  const header = parseCrxHeader(view);
  assert.equal(header.version, 3);
  assert.ok(header.zip.equals(zip));
});

test('parseCrxHeader reads a CRX2 header and returns the ZIP view', () => {
  const zip = buildStoredZip({ 'manifest.json': SAMPLE_MANIFEST });
  const publicKey = Buffer.alloc(37, 0x11);
  const signature = Buffer.alloc(64, 0x22);
  const crx = buildCrx2(zip, publicKey, signature);
  const header = parseCrxHeader(crx);
  assert.equal(header.version, 2);
  assert.equal(header.zipOffset, 16 + publicKey.length + signature.length);
  assert.ok(header.zip.equals(zip));
});

test('parseCrxHeader rejects non-buffer and truncated inputs', () => {
  const zip = buildStoredZip({ 'manifest.json': SAMPLE_MANIFEST });
  const crx3 = buildCrx3(zip, Buffer.alloc(32, 0x01));
  const crx2 = buildCrx2(zip, Buffer.alloc(37, 0x11), Buffer.alloc(64, 0x22));

  assert.throws(() => parseCrxHeader(null), /Buffer or Uint8Array/);
  assert.throws(() => parseCrxHeader(undefined), /Buffer or Uint8Array/);
  assert.throws(() => parseCrxHeader('Cr24'), /Buffer or Uint8Array/);
  assert.throws(() => parseCrxHeader([0x43, 0x72, 0x32, 0x34]), /Buffer or Uint8Array/);

  assert.throws(() => parseCrxHeader(Buffer.alloc(0)), /Truncated CRX/);
  assert.throws(() => parseCrxHeader(Buffer.from('Cr24')), /Truncated CRX/);
  assert.throws(() => parseCrxHeader(crx3.subarray(0, 11)), /Truncated CRX/);
  // Truncated in the middle of the CRX3 header.
  assert.throws(() => parseCrxHeader(crx3.subarray(0, 20)), /Truncated CRX3/);
  // Header fits, but the ZIP payload is cut off before any ZIP signature.
  assert.throws(() => parseCrxHeader(crx3.subarray(0, 12 + 32)), /ZIP archive/);
  assert.throws(() => parseCrxHeader(crx3.subarray(0, 12 + 32 + 2)), /ZIP archive/);
  assert.throws(() => parseCrxHeader(crx3.subarray(0, 12 + 32 + 4)), /ZIP archive/);
  // CRX2 missing its length fields, and CRX2 whose key/signature run past the end.
  assert.throws(() => parseCrxHeader(crx2.subarray(0, 14)), /Truncated CRX2/);
  assert.throws(() => parseCrxHeader(crx2.subarray(0, 40)), /Truncated CRX2/);
  assert.throws(() => parseCrxHeader(crx2.subarray(0, 16 + 37 + 64 + 2)), /ZIP archive/);
});

test('parseCrxHeader rejects bad magic, versions and non-ZIP payloads', () => {
  const zip = buildStoredZip({ 'manifest.json': SAMPLE_MANIFEST });

  // Plain ZIP / random bytes / HTML are not CRX files.
  assert.throws(() => parseCrxHeader(zip), /Cr24/);
  assert.throws(() => parseCrxHeader(Buffer.from('<html>error</html>')), /Buffer|Truncated|Cr24/);
  assert.throws(() => parseCrxHeader(Buffer.concat([Buffer.from('CR24'), u32(3), u32(0), zip])), /Cr24/);

  // Unsupported versions (0, 1, 4, 0xffffffff).
  for (const version of [0, 1, 4, 0xffffffff]) {
    const bad = Buffer.concat([Buffer.from('Cr24', 'latin1'), u32(version), u32(1000), Buffer.alloc(64)]);
    assert.throws(() => parseCrxHeader(bad), /Unsupported CRX version/, `version ${version}`);
  }

  // CRX3 header size larger than the buffer.
  const hugeHeader = Buffer.concat([Buffer.from('Cr24', 'latin1'), u32(3), u32(0x7fffffff), zip]);
  assert.throws(() => parseCrxHeader(hugeHeader), /Truncated CRX3/);

  // CRX3 header consumes the whole buffer: no ZIP at all.
  const noZip = Buffer.concat([Buffer.from('Cr24', 'latin1'), u32(3), u32(16), Buffer.alloc(16, 0x07)]);
  assert.throws(() => parseCrxHeader(noZip), /ZIP archive/);

  // CRX3 header points at bytes that are not a ZIP signature.
  const notZip = Buffer.concat([
    Buffer.from('Cr24', 'latin1'), u32(3), u32(4), Buffer.from('head'), Buffer.from('this is not a zip archive'),
  ]);
  assert.throws(() => parseCrxHeader(notZip), /ZIP archive/);

  // CRX2 whose payload is not a ZIP.
  const badCrx2 = buildCrx2(Buffer.from('NOPE-not-a-zip-payload'));
  assert.throws(() => parseCrxHeader(badCrx2), /ZIP archive/);
});

// ---------------------------------------------------------------------------
// isSafeZipEntryName
// ---------------------------------------------------------------------------

test('isSafeZipEntryName accepts relative entries and rejects escapes', () => {
  for (const ok of ['manifest.json', 'dir/file.js', '_locales/en/messages.json', 'dir\\file.js', 'a/./b.js']) {
    assert.equal(isSafeZipEntryName(ok), true, ok);
  }
  for (const bad of ['', '../evil.js', 'a/../../evil.js', '/etc/passwd', '\\windows\\system32', 'C:/evil.js', 'C:\\evil.js', 'a\0b', '..', null, undefined, 7]) {
    assert.equal(isSafeZipEntryName(bad), false, String(bad));
  }
});

// ---------------------------------------------------------------------------
// extractZip
// ---------------------------------------------------------------------------

test('extractZip extracts a stored ZIP into destDir with real files', (t) => {
  const root = makeTempRoot(t);
  const zipPath = path.join(root, 'sample.zip');
  fs.writeFileSync(zipPath, buildStoredZip({
    'manifest.json': SAMPLE_MANIFEST,
    'background.js': 'console.log("synthetic background");\n',
    'nested/extra.txt': 'nested file content\n',
  }));
  const dest = path.join(root, 'out', 'nested-dest');
  const returned = extractZip(zipPath, dest);
  assert.equal(returned, path.resolve(dest));
  assert.equal(fs.readFileSync(path.join(dest, 'manifest.json'), 'utf8'), SAMPLE_MANIFEST);
  assert.equal(fs.readFileSync(path.join(dest, 'background.js'), 'utf8'), 'console.log("synthetic background");\n');
  assert.equal(fs.readFileSync(path.join(dest, 'nested', 'extra.txt'), 'utf8'), 'nested file content\n');
});

test('extractZip throws a clear Error when tar fails', (t) => {
  const root = makeTempRoot(t);
  const missing = path.join(root, 'does-not-exist.zip');
  assert.throws(() => extractZip(missing, path.join(root, 'dest')), (error) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /Could not extract extension archive/);
    assert.ok(error.message.length > 'Could not extract extension archive: '.length, 'should include tar stderr');
    return true;
  });
});

test('extractZip supports injected spawn implementations', (t) => {
  const root = makeTempRoot(t);
  const dest = path.join(root, 'dest');
  const zipPath = path.join(root, 'fake.zip');

  let captured = null;
  const okStatus = extractZip(zipPath, dest, {
    spawnSyncImpl(command, args, options) {
      captured = { command, args, options };
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(okStatus, path.resolve(dest));
  assert.deepEqual(captured.args, ['-xf', path.resolve(zipPath), '-C', path.resolve(dest)]);
  assert.equal(captured.options.windowsHide, true);

  assert.throws(() => extractZip(zipPath, dest, {
    spawnSyncImpl: () => ({ status: 1, stdout: '', stderr: 'boom: bad archive' }),
  }), /Could not extract extension archive: boom: bad archive/);

  assert.throws(() => extractZip(zipPath, dest, {
    spawnSyncImpl: () => ({ status: null, error: new Error('spawn tar.exe ENOENT') }),
  }), /spawn tar\.exe ENOENT/);

  let execArgs = null;
  extractZip(zipPath, dest, {
    tarPath: 'C:\\fake\\tar.exe',
    execFileSyncImpl(command, args) {
      execArgs = { command, args };
    },
  });
  assert.equal(execArgs.command, 'C:\\fake\\tar.exe');
  assert.deepEqual(execArgs.args, ['-xf', path.resolve(zipPath), '-C', path.resolve(dest)]);

  assert.throws(() => extractZip(zipPath, dest, {
    execFileSyncImpl: () => { const error = new Error('failed'); error.stderr = 'stderr detail'; throw error; },
  }), /stderr detail/);
});

// ---------------------------------------------------------------------------
// installCrxBuffer
// ---------------------------------------------------------------------------

test('installCrxBuffer strips a CRX3 header, extracts files and cleans up the temp ZIP', (t) => {
  const root = makeTempRoot(t);
  const extensionsRoot = path.join(root, 'extensions');
  const dest = path.join(extensionsRoot, ID);
  const background = 'chrome.runtime.onInstalled.addListener(() => console.log("installed"));\n';
  const crx = buildCrx3(buildStoredZip({
    'manifest.json': SAMPLE_MANIFEST,
    'background.js': background,
    'icons/icon16.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]),
    'nested/deep/data.txt': 'deep content\n',
  }));

  const result = installCrxBuffer(crx, dest);
  assert.equal(result.version, 3);
  assert.equal(result.destDir, path.resolve(dest));
  assert.equal(fs.readFileSync(path.join(dest, 'manifest.json'), 'utf8'), SAMPLE_MANIFEST);
  assert.equal(fs.readFileSync(path.join(dest, 'background.js'), 'utf8'), background);
  assert.deepEqual(
    [...fs.readFileSync(path.join(dest, 'icons', 'icon16.png'))],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff],
  );
  assert.equal(fs.readFileSync(path.join(dest, 'nested', 'deep', 'data.txt'), 'utf8'), 'deep content\n');

  // Only the extension directory should remain next to the archive's temp zip.
  const leftovers = fs.readdirSync(extensionsRoot).filter((name) => name !== ID);
  assert.deepEqual(leftovers, []);
});

test('installCrxBuffer installs CRX2 packages too', (t) => {
  const root = makeTempRoot(t);
  const dest = path.join(root, 'ext', ID_2);
  const crx = buildCrx2(buildStoredZip({
    'manifest.json': JSON.stringify({ manifest_version: 2, name: 'Legacy', version: '0.1' }),
    'script.js': 'var legacy = true;\n',
  }));
  const result = installCrxBuffer(crx, dest);
  assert.equal(result.version, 2);
  assert.equal(result.destDir, path.resolve(dest));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dest, 'manifest.json'), 'utf8')).name, 'Legacy');
  assert.equal(fs.readFileSync(path.join(dest, 'script.js'), 'utf8'), 'var legacy = true;\n');
});

test('installCrxBuffer replaces the destination directory on reinstall', (t) => {
  const root = makeTempRoot(t);
  const dest = path.join(root, 'extensions', ID);
  const first = buildCrx3(buildStoredZip({
    'manifest.json': JSON.stringify({ manifest_version: 3, name: 'First', version: '1.0.0' }),
    'old-only.txt': 'stale file\n',
  }));
  const second = buildCrx3(buildStoredZip({
    'manifest.json': JSON.stringify({ manifest_version: 3, name: 'Second', version: '2.0.0' }),
    'new-only.txt': 'fresh file\n',
  }));

  installCrxBuffer(first, dest);
  assert.ok(fs.existsSync(path.join(dest, 'old-only.txt')));

  const result = installCrxBuffer(second, dest);
  assert.equal(result.version, 3);
  assert.equal(fs.existsSync(path.join(dest, 'old-only.txt')), false, 'stale files must be removed');
  assert.equal(fs.readFileSync(path.join(dest, 'new-only.txt'), 'utf8'), 'fresh file\n');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dest, 'manifest.json'), 'utf8')).name, 'Second');
});

test('installCrxBuffer leaves an existing install intact when the new CRX is invalid', (t) => {
  const root = makeTempRoot(t);
  const dest = path.join(root, 'extensions', ID);
  const good = buildCrx3(buildStoredZip({ 'manifest.json': SAMPLE_MANIFEST }));
  installCrxBuffer(good, dest);

  assert.throws(() => installCrxBuffer(Buffer.from('not a crx at all, just text'), dest), /Cr24/);
  assert.equal(fs.readFileSync(path.join(dest, 'manifest.json'), 'utf8'), SAMPLE_MANIFEST);

  assert.throws(() => installCrxBuffer(Buffer.from('Cr24'), dest), /Truncated CRX/);
  assert.equal(fs.readFileSync(path.join(dest, 'manifest.json'), 'utf8'), SAMPLE_MANIFEST);
});

test('installCrxBuffer rejects archives without a root manifest.json and cleans up', (t) => {
  const root = makeTempRoot(t);
  const extensionsRoot = path.join(root, 'extensions');
  const dest = path.join(extensionsRoot, ID);
  const crx = buildCrx3(buildStoredZip({ 'readme.txt': 'no manifest here' }));
  assert.throws(() => installCrxBuffer(crx, dest), /manifest\.json/);
  assert.equal(fs.existsSync(dest), false, 'partial extraction should be removed');
  assert.deepEqual(fs.readdirSync(extensionsRoot), [], 'temp zip should be removed');
});

test('installCrxBuffer validates its arguments', (t) => {
  const root = makeTempRoot(t);
  assert.throws(() => installCrxBuffer('not a buffer', path.join(root, 'x')), /Buffer or Uint8Array/);
  assert.throws(() => installCrxBuffer(buildCrx3(buildStoredZip({ 'manifest.json': SAMPLE_MANIFEST })), ''), /destination directory/);
  assert.throws(() => installCrxBuffer(buildCrx3(buildStoredZip({ 'manifest.json': SAMPLE_MANIFEST })), null), /destination directory/);
});

// ---------------------------------------------------------------------------
// downloadCrx
// ---------------------------------------------------------------------------

function crxResponse(crx, { ok = true, status = 200, url = 'https://redirector.gvt1.com/edgedl/chrome/crx/final.crx' } = {}) {
  const { response } = streamingCrxResponse([crx], { ok, status, url, contentLength: crx.length });
  return response;
}

test('downloadCrx fetches the store URL, validates the CRX and returns the buffer', async () => {
  const crx = buildCrx3(buildStoredZip({ 'manifest.json': SAMPLE_MANIFEST, 'background.js': '// bg\n' }));
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    return crxResponse(crx);
  };

  const fromId = await downloadCrx(ID, { fetchImpl: fakeFetch });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, storeDownloadUrl(ID));
  assert.equal(fromId.version, 3);
  assert.ok(Buffer.isBuffer(fromId.buffer));
  assert.ok(fromId.buffer.equals(crx));
  assert.equal(fromId.finalUrl, 'https://redirector.gvt1.com/edgedl/chrome/crx/final.crx');

  // Store URLs are normalised to the same update URL; custom prodVersion is passed through.
  const fromUrl = await downloadCrx(`https://chromewebstore.google.com/detail/ublock-origin/${ID}?hl=en`, {
    fetchImpl: fakeFetch,
    prodVersion: '130.0.0.0',
  });
  assert.equal(calls[1].url, storeDownloadUrl(ID, '130.0.0.0'));
  assert.equal(fromUrl.version, 3);
  assert.ok(fromUrl.buffer.equals(crx));

  // CRX2 packages report version 2.
  const crx2 = buildCrx2(buildStoredZip({ 'manifest.json': SAMPLE_MANIFEST }));
  const fromCrx2 = await downloadCrx(ID_2, { fetchImpl: async () => crxResponse(crx2) });
  assert.equal(fromCrx2.version, 2);
  assert.ok(fromCrx2.buffer.equals(crx2));

  // A response without a url falls back to the request URL.
  const noUrl = await downloadCrx(ID, { fetchImpl: async () => crxResponse(crx, { url: '' }) });
  assert.equal(noUrl.finalUrl, storeDownloadUrl(ID));
});

test('downloadCrx rejects invalid IDs before calling fetch', async () => {
  let called = 0;
  const fakeFetch = async () => { called += 1; return crxResponse(Buffer.alloc(0)); };
  await assert.rejects(downloadCrx('not-an-id', { fetchImpl: fakeFetch }), /Invalid Chrome Web Store link or extension ID/);
  await assert.rejects(downloadCrx('', { fetchImpl: fakeFetch }), /Invalid Chrome Web Store link or extension ID/);
  await assert.rejects(downloadCrx(`https://example.com/detail/x/${ID}`, { fetchImpl: fakeFetch }), /Invalid Chrome Web Store link or extension ID/);
  assert.equal(called, 0);
});

test('downloadCrx rejects HTTP errors, network failures and non-CRX responses', async () => {
  await assert.rejects(
    downloadCrx(ID, { fetchImpl: async () => ({ ok: false, status: 404, url: '' }) }),
    /Chrome Web Store download failed with HTTP 404/,
  );
  await assert.rejects(
    downloadCrx(ID, { fetchImpl: async () => ({ ok: false, status: 500 }) }),
    /HTTP 500/,
  );
  await assert.rejects(
    downloadCrx(ID, { fetchImpl: async () => null }),
    /Chrome Web Store download failed/,
  );
  await assert.rejects(
    downloadCrx(ID, { fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND clients2.google.com'); } }),
    /Could not reach the Chrome Web Store: getaddrinfo ENOTFOUND clients2\.google\.com/,
  );

  const html = Buffer.from('<!doctype html><title>Error</title>', 'utf8');
  await assert.rejects(
    downloadCrx(ID, { fetchImpl: async () => crxResponse(html) }),
    /Chrome Web Store returned an invalid CRX package/,
  );

  const truncated = buildCrx3(buildStoredZip({ 'manifest.json': SAMPLE_MANIFEST })).subarray(0, 20);
  await assert.rejects(
    downloadCrx(ID, { fetchImpl: async () => crxResponse(truncated) }),
    /Chrome Web Store returned an invalid CRX package/,
  );

  // A body read failure is reported clearly.
  await assert.rejects(
    downloadCrx(ID, {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        url: '',
        headers: { get: () => null },
        body: {
          getReader() {
            return {
              async read() { throw new Error('socket hang up'); },
              async cancel() {},
              releaseLock() {},
            };
          },
        },
      }),
    }),
    /Could not read the Chrome Web Store response: socket hang up/,
  );
});

test('downloadCrx uses bounded streaming and never falls back to arrayBuffer', async () => {
  const crx = buildCrx3(buildStoredZip({ 'manifest.json': SAMPLE_MANIFEST }));
  const valid = streamingCrxResponse([crx.subarray(0, 11), crx.subarray(11)], { contentLength: crx.length });
  const result = await downloadCrx(ID, { fetchImpl: async () => valid.response, maxBytes: crx.length });
  assert.equal(result.version, 3);
  assert.ok(result.buffer.equals(crx));
  assert.equal(valid.state.arrayBufferCalled, false);
  assert.equal(valid.state.released, true);

  const declared = streamingCrxResponse([crx], { contentLength: crx.length });
  await assert.rejects(
    downloadCrx(ID, { fetchImpl: async () => declared.response, maxBytes: crx.length - 1 }),
    /exceeds the .*byte limit/,
  );
  assert.equal(declared.state.cancelled, true);
  assert.equal(declared.state.arrayBufferCalled, false);

  const streamed = streamingCrxResponse([crx.subarray(0, 20), crx.subarray(20)]);
  await assert.rejects(
    downloadCrx(ID, { fetchImpl: async () => streamed.response, maxBytes: 32 }),
    /exceeds the 32-byte limit/,
  );
  assert.equal(streamed.state.cancelled, true);
  assert.equal(streamed.state.arrayBufferCalled, false);

  let legacyRead = false;
  await assert.rejects(
    downloadCrx(ID, {
      fetchImpl: async () => ({
        ok: true,
        body: null,
        async arrayBuffer() { legacyRead = true; return new ArrayBuffer(crx.length); },
      }),
    }),
    /streaming response body is required/,
  );
  assert.equal(legacyRead, false);
});

// ---------------------------------------------------------------------------
// File-based streaming CRX installation
// ---------------------------------------------------------------------------

test('installCrxFile installs CRX2 and CRX3 files using bounded ZIP copy chunks', (t) => {
  const root = makeTempRoot(t);
  const largePayload = Buffer.alloc(1024 * 1024 + 17, 0x5a);
  const crx3 = buildCrx3(buildStoredZip({
    'manifest.json': SAMPLE_MANIFEST,
    'payload.bin': largePayload,
  }), Buffer.alloc(1024, 0x2a));
  const crx2 = buildCrx2(buildStoredZip({
    'manifest.json': JSON.stringify({ manifest_version: 2, name: 'Legacy file install', version: '0.1' }),
    'script.js': 'var legacyFile = true;\n',
  }));

  for (const [version, crx] of [[3, crx3], [2, crx2]]) {
    const source = path.join(root, `extension-crx${version}.crx`);
    const dest = path.join(root, `installed-crx${version}`);
    fs.writeFileSync(source, crx);
    const result = installCrxFile(source, dest);
    assert.equal(result.version, version);
    assert.equal(result.destDir, path.resolve(dest));
    assert.ok(fs.existsSync(path.join(dest, 'manifest.json')));
  }

  assert.deepEqual(fs.readFileSync(path.join(root, 'installed-crx3', 'payload.bin')), largePayload);
  assert.equal(fs.readFileSync(path.join(root, 'installed-crx2', 'script.js'), 'utf8'), 'var legacyFile = true;\n');
  assert.deepEqual(fs.readdirSync(root).filter((name) => name.startsWith('.crx-extract-')), []);
});

test('installCrxFile rejects invalid input without damaging an existing install and cleans failed extraction', (t) => {
  const root = makeTempRoot(t);
  const dest = path.join(root, 'existing-extension');
  const goodPath = path.join(root, 'good.crx');
  fs.writeFileSync(goodPath, buildCrx3(buildStoredZip({ 'manifest.json': SAMPLE_MANIFEST })));
  installCrxFile(goodPath, dest);

  const invalidPath = path.join(root, 'invalid.crx');
  fs.writeFileSync(invalidPath, Buffer.from('not a CRX package'));
  assert.throws(() => installCrxFile(invalidPath, dest), /Cr24/);
  assert.equal(fs.readFileSync(path.join(dest, 'manifest.json'), 'utf8'), SAMPLE_MANIFEST);

  const noManifestPath = path.join(root, 'no-manifest.crx');
  const noManifestDest = path.join(root, 'no-manifest-extension');
  fs.writeFileSync(noManifestPath, buildCrx3(buildStoredZip({ 'readme.txt': 'missing manifest' })));
  assert.throws(() => installCrxFile(noManifestPath, noManifestDest), /manifest\.json/);
  assert.equal(fs.existsSync(noManifestDest), false);
  assert.deepEqual(fs.readdirSync(root).filter((name) => name.startsWith('.crx-extract-')), []);
});

function streamingCrxResponse(chunks, { ok = true, status = 200, url = 'https://redirector.gvt1.com/final.crx', contentLength = null } = {}) {
  const state = { index: 0, cancelled: false, released: false, arrayBufferCalled: false };
  const body = {
    getReader() {
      return {
        async read() {
          if (state.index >= chunks.length) return { done: true };
          const chunk = chunks[state.index++];
          return { done: false, value: new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength) };
        },
        async cancel() { state.cancelled = true; },
        releaseLock() { state.released = true; },
      };
    },
    async cancel() { state.cancelled = true; },
  };
  const response = {
    ok,
    status,
    url,
    headers: {
      get(name) {
        return name.toLowerCase() === 'content-length' && contentLength !== null ? String(contentLength) : null;
      },
    },
    body,
    async arrayBuffer() {
      state.arrayBufferCalled = true;
      throw new Error('arrayBuffer must not be used for streamed CRX downloads');
    },
  };
  return { response, state };
}

test('downloadCrxToFile streams a valid CRX to disk and can install it without arrayBuffer', async (t) => {
  const root = makeTempRoot(t);
  const crx = buildCrx3(buildStoredZip({ 'manifest.json': SAMPLE_MANIFEST, 'background.js': '// streamed\n' }));
  const chunks = [];
  for (let offset = 0; offset < crx.length; offset += 7) chunks.push(crx.subarray(offset, offset + 7));
  const { response, state } = streamingCrxResponse(chunks, { contentLength: crx.length });
  const crxPath = path.join(root, 'download.crx');

  const result = await downloadCrxToFile(ID, crxPath, { fetchImpl: async () => response });
  assert.equal(result.crxPath, path.resolve(crxPath));
  assert.equal(result.version, 3);
  assert.equal(result.bytes, crx.length);
  assert.equal(result.finalUrl, 'https://redirector.gvt1.com/final.crx');
  assert.ok(fs.readFileSync(crxPath).equals(crx));
  assert.equal(state.arrayBufferCalled, false);
  assert.equal(state.cancelled, false);
  assert.equal(state.released, true);

  const dest = path.join(root, 'installed');
  assert.equal(installCrxFile(crxPath, dest).version, 3);
  assert.equal(fs.readFileSync(path.join(dest, 'manifest.json'), 'utf8'), SAMPLE_MANIFEST);
  assert.deepEqual(fs.readdirSync(root).filter((name) => name.endsWith('.tmp')), []);
});

test('downloadCrxToFile enforces declared and streamed byte caps without replacing existing files', async (t) => {
  const root = makeTempRoot(t);
  const crx = buildCrx3(buildStoredZip({ 'manifest.json': SAMPLE_MANIFEST }));
  const destination = path.join(root, 'existing.crx');
  fs.writeFileSync(destination, 'keep-existing-file');

  const declared = streamingCrxResponse([crx], { contentLength: crx.length });
  await assert.rejects(
    downloadCrxToFile(ID, destination, { fetchImpl: async () => declared.response, maxBytes: crx.length - 1 }),
    /exceeds the .*byte limit/,
  );
  assert.equal(declared.state.cancelled, true);
  assert.equal(declared.state.arrayBufferCalled, false);
  assert.equal(fs.readFileSync(destination, 'utf8'), 'keep-existing-file');

  const streamed = streamingCrxResponse([crx.subarray(0, 20), crx.subarray(20)]);
  const streamedDestination = path.join(root, 'streamed.crx');
  await assert.rejects(
    downloadCrxToFile(ID, streamedDestination, { fetchImpl: async () => streamed.response, maxBytes: 32 }),
    /exceeds the 32-byte limit/,
  );
  assert.equal(streamed.state.cancelled, true);
  assert.equal(streamed.state.arrayBufferCalled, false);
  assert.equal(fs.existsSync(streamedDestination), false);
  assert.deepEqual(fs.readdirSync(root), ['existing.crx']);
});

test('downloadCrxToFile cleans up invalid responses and reports stream read failures', async (t) => {
  const root = makeTempRoot(t);
  const html = Buffer.from('<!doctype html><title>Error</title>');
  const invalid = streamingCrxResponse([html]);
  const invalidPath = path.join(root, 'invalid.crx');
  await assert.rejects(
    downloadCrxToFile(ID, invalidPath, { fetchImpl: async () => invalid.response }),
    /Chrome Web Store returned an invalid CRX package/,
  );
  assert.equal(fs.existsSync(invalidPath), false);

  let reads = 0;
  const failedBody = {
    getReader() {
      return {
        async read() { reads += 1; throw new Error('socket hang up'); },
        async cancel() {},
        releaseLock() {},
      };
    },
    async cancel() {},
  };
  const failedPath = path.join(root, 'failed.crx');
  await assert.rejects(
    downloadCrxToFile(ID, failedPath, {
      fetchImpl: async () => ({ ok: true, status: 200, url: '', headers: { get: () => null }, body: failedBody }),
    }),
    /Could not read the Chrome Web Store response: socket hang up/,
  );
  assert.equal(reads, 1);
  assert.equal(fs.existsSync(failedPath), false);
  assert.deepEqual(fs.readdirSync(root), []);
});
