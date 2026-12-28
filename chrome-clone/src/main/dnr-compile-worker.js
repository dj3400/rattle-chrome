'use strict';

// Worker thread that reads/parses static DNR files or compiles in-memory
// dynamic/session rules off the main thread. Static files avoid a large
// structured-clone transfer; runtime rules can be passed directly because
// they originate from JSON-like extension state. The compiled matcher and
// (for runtime rules) its fingerprint cross back as data-only options.

const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const { compileRuleSet, runtimeRulesFingerprint } = require('./dnr-filter.js');

try {
  const { file, meta, disabledRuleIds, rules: inlineRules, kind, fingerprint } = workerData;
  const raw = Array.isArray(inlineRules)
    ? inlineRules
    : (file ? JSON.parse(fs.readFileSync(file, 'utf8')) : inlineRules);
  let rules = raw;
  if (Array.isArray(disabledRuleIds) && disabledRuleIds.length) {
    const disabled = new Set(disabledRuleIds);
    rules = raw.filter((rule) => rule && !disabled.has(rule.id));
  }
  const compiled = compileRuleSet(rules, meta || {});
  // Post the data-only options object: structured clone handles RegExp
  // natively and deserializes at C++ speed (~10x faster on the receiving
  // main thread than a JSON round trip with a reviver, measured).
  const runtimeFingerprint = kind
    ? (fingerprint || runtimeRulesFingerprint(kind, raw))
    : '';
  parentPort.postMessage({
    ok: true,
    fingerprint: runtimeFingerprint,
    options: {
      meta: compiled.meta,
      hostIndex: compiled.hostIndex,
      initiatorIndex: compiled.initiatorIndex,
      ac: compiled.ac,
      scanRules: compiled.scanRules,
      alwaysRules: compiled.alwaysRules,
      modifyRules: compiled.modifyRules,
      stats: compiled.stats,
    },
  });
} catch (error) {
  parentPort.postMessage({ ok: false, error: String(error && error.message || error) });
}
