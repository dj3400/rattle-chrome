'use strict';

// Decoder and input bounds for the TSV protocol printed by the Rattle-dialect
// omnibox core (`rattle-browser-core resolve <text>`). Keep helper command
// lines comfortably below Windows' 32,767-character limit.
//
// The core encodes five fields per line as:
//   kind \t page \t url \t display_url \t query \n
// with backslash, tab, newline and carriage return escaped inside each field.
// The query field is commonly empty, so the line legitimately ends in a tab
// before the newline; only the trailing newline may be stripped here.

const CORE_INPUT_MAX_LENGTH = 8192;

function isCoreInputCacheable(text) {
  return typeof text === 'string' && text.length <= CORE_INPUT_MAX_LENGTH;
}

function unescapeCoreField(value) {
  return String(value).replace(/\\([\\tnr])/g, (_match, ch) => ({ '\\': '\\', t: '\t', n: '\n', r: '\r' }[ch]));
}

function parseCoreOutput(stdout) {
  const line = String(stdout == null ? '' : stdout).replace(/\r?\n$/, '');
  const fields = line.split('\t');
  if (fields.length !== 5) return null;
  return {
    kind: fields[0],
    page: unescapeCoreField(fields[1]),
    url: unescapeCoreField(fields[2]),
    displayUrl: unescapeCoreField(fields[3]),
    query: unescapeCoreField(fields[4]),
  };
}

module.exports = { parseCoreOutput, unescapeCoreField, CORE_INPUT_MAX_LENGTH, isCoreInputCacheable };
