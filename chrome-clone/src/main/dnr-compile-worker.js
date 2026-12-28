'use strict';

// Worker thread that reads, parses and compiles an extension's static DNR
// ruleset off the main thread. A 20+ MB / 80k-rule ruleset used to cost the
// browser process ~1s of read + parse + compile on every startup (measured as
// UI hitch spikes while the first pages load); in this worker the same work
// never touches the main event loop. Only the compiled matcher data crosses
// back as a single string.

const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const { compileRuleSet } = require('./dnr-filter.js');

try {
  const { file, meta, disabledRuleIds } = workerData;
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  let rules = raw;
  if (Array.isArray(disabledRuleIds) && disabledRuleIds.length) {
    const disabled = new Set(disabledRuleIds);
    rules = raw.filter((rule) => rule && !disabled.has(rule.id));
  }
  const compiled = compileRuleSet(rules, meta || {});
  // Post the data-only options object: structured clone handles RegExp
  // natively and deserializes at C++ speed (~10x faster on the receiving
  // main thread than a JSON round trip with a reviver, measured).
  parentPort.postMessage({
    ok: true,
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
