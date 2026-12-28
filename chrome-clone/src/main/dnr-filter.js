'use strict';

const crypto = require('node:crypto');

// A compact declarativeNetRequest (DNR) rule compiler and matcher for Rattle
// Chrome. Electron ships the chrome.declarativeNetRequest API surface for
// extensions, but its network stack does not enforce extension static/dynamic
// rules. Rattle reads the same rulesets and enforces them from the main process
// through session.webRequest.onBeforeRequest.

const RESOURCE_TYPES = [
  'main_frame',
  'sub_frame',
  'stylesheet',
  'script',
  'image',
  'font',
  'object',
  'xmlhttprequest',
  'ping',
  'csp_report',
  'media',
  'websocket',
  'webtransport',
  'webbundle',
  'other',
];

const RESOURCE_BITS = new Map();
for (let i = 0; i < RESOURCE_TYPES.length; i += 1) RESOURCE_BITS.set(RESOURCE_TYPES[i], 1 << i);
const ALL_RESOURCE_MASK = (1 << RESOURCE_TYPES.length) - 1;

const ELECTRON_RESOURCE_MAP = {
  mainFrame: 'main_frame',
  subFrame: 'sub_frame',
  stylesheet: 'stylesheet',
  script: 'script',
  image: 'image',
  font: 'font',
  object: 'object',
  xhr: 'xmlhttprequest',
  ping: 'ping',
  cspReport: 'csp_report',
  media: 'media',
  webSocket: 'websocket',
  other: 'other',
};

const ACTION_RANK = {
  modifyHeaders: 0,
  block: 1,
  redirect: 2,
  upgradeScheme: 2,
  allow: 3,
  allowAllRequests: 3,
};

const SUPPORTED_CONDITION_KEYS = new Set([
  'urlFilter',
  'regexFilter',
  'isUrlFilterCaseSensitive',
  'resourceTypes',
  'excludedResourceTypes',
  'requestMethods',
  'excludedRequestMethods',
  'requestDomains',
  'excludedRequestDomains',
  'initiatorDomains',
  'excludedInitiatorDomains',
  'domainType',
]);

const SUPPORTED_REDIRECT_KEYS = new Set(['url', 'extensionPath', 'regexSubstitution', 'transform']);

const SECOND_LEVEL_SUFFIXES = new Set([
  'ac.uk', 'co.uk', 'gov.uk', 'ltd.uk', 'me.uk', 'net.uk', 'org.uk', 'plc.uk', 'sch.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'asn.au', 'id.au',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp', 'ed.jp', 'gr.jp', 'lg.jp',
  'com.br', 'net.br', 'org.br', 'gov.br', 'edu.br', 'mil.br',
  'co.in', 'net.in', 'org.in', 'gen.in', 'firm.in', 'ind.in', 'ac.in', 'edu.in', 'gov.in', 'res.in',
  'co.nz', 'net.nz', 'org.nz', 'govt.nz', 'ac.nz', 'school.nz',
  'co.za', 'net.za', 'org.za', 'gov.za', 'ac.za', 'web.za',
  'com.mx', 'org.mx', 'gob.mx', 'edu.mx', 'net.mx',
  'com.tr', 'net.tr', 'org.tr', 'gov.tr', 'edu.tr', 'gen.tr',
  'com.tw', 'net.tw', 'org.tw', 'edu.tw', 'gov.tw', 'idv.tw',
  'com.hk', 'net.hk', 'org.hk', 'edu.hk', 'gov.hk', 'idv.hk',
  'com.sg', 'net.sg', 'org.sg', 'edu.sg', 'gov.sg', 'per.sg',
  'com.pl', 'net.pl', 'org.pl', 'biz.pl', 'info.pl', 'edu.pl', 'gov.pl', 'waw.pl',
  'com.ua', 'net.ua', 'org.ua', 'gov.ua', 'edu.ua', 'in.ua', 'kiev.ua', 'kyiv.ua',
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn', 'mil.cn',
  'com.ar', 'net.ar', 'org.ar', 'gov.ar', 'edu.ar', 'gob.ar',
  'com.my', 'net.my', 'org.my', 'gov.my', 'edu.my',
  'co.kr', 'ne.kr', 'or.kr', 're.kr', 'pe.kr', 'go.kr', 'ac.kr', 'mil.kr',
  'co.id', 'net.id', 'or.id', 'ac.id', 'go.id', 'web.id', 'my.id', 'biz.id',
  'co.th', 'in.th', 'ac.th', 'go.th', 'mi.th', 'or.th', 'net.th',
  'com.vn', 'net.vn', 'org.vn', 'edu.vn', 'gov.vn', 'int.vn',
  'com.ph', 'net.ph', 'org.ph', 'edu.ph', 'gov.ph', 'mil.ph',
  'com.eg', 'net.eg', 'org.eg', 'edu.eg', 'gov.eg', 'sci.eg',
  'com.sa', 'net.sa', 'org.sa', 'edu.sa', 'gov.sa', 'med.sa', 'sch.sa',
  'com.pk', 'net.pk', 'org.pk', 'edu.pk', 'gov.pk', 'gob.pk', 'web.pk',
  'com.bd', 'net.bd', 'org.bd', 'edu.bd', 'gov.bd', 'mil.bd', 'ac.bd',
  'com.ng', 'net.ng', 'org.ng', 'edu.ng', 'gov.ng', 'mil.ng', 'name.ng', 'sch.ng',
  'com.co', 'net.co', 'org.co', 'edu.co', 'gov.co', 'mil.co', 'nom.co',
  'com.pe', 'net.pe', 'org.pe', 'edu.pe', 'gob.pe', 'mil.pe', 'nom.pe',
  'com.ec', 'net.ec', 'org.ec', 'edu.ec', 'gov.ec', 'gob.ec', 'mil.ec',
  'com.uy', 'net.uy', 'org.uy', 'edu.uy', 'gub.uy', 'mil.uy',
  'com.py', 'net.py', 'org.py', 'edu.py', 'gov.py', 'mil.py',
  'com.bo', 'net.bo', 'org.bo', 'edu.bo', 'gov.bo', 'gob.bo', 'mil.bo',
  'com.do', 'net.do', 'org.do', 'edu.do', 'gov.do', 'gob.do', 'mil.do',
  'com.gt', 'net.gt', 'org.gt', 'edu.gt', 'gob.gt', 'mil.gt',
  'com.sv', 'org.sv', 'edu.sv', 'gob.sv', 'red.sv',
  'com.hn', 'net.hn', 'org.hn', 'edu.hn', 'gob.hn', 'mil.hn',
  'com.ni', 'net.ni', 'org.ni', 'edu.ni', 'gob.ni', 'mil.ni',
  'com.pa', 'net.pa', 'org.pa', 'edu.pa', 'gob.pa', 'ac.pa', 'sld.pa',
  'com.pr', 'net.pr', 'org.pr', 'edu.pr', 'gov.pr', 'isla.pr',
  'com.ve', 'net.ve', 'org.ve', 'edu.ve', 'gov.ve', 'co.ve',
  'com.cu', 'net.cu', 'org.cu', 'edu.cu', 'gov.cu', 'inf.cu',
  'com.jm', 'net.jm', 'org.jm', 'edu.jm', 'gov.jm', 'mil.jm',
  'com.tt', 'net.tt', 'org.tt', 'edu.tt', 'gov.tt', 'mil.tt',
  'com.bz', 'net.bz', 'org.bz', 'edu.bz', 'gov.bz',
  'com.gy', 'net.gy', 'org.gy', 'edu.gy', 'gov.gy',
  'com.sr', 'net.sr', 'org.sr', 'edu.sr', 'gov.sr',
  'com.kh', 'net.kh', 'org.kh', 'edu.kh', 'gov.kh', 'mil.kh',
  'com.mm', 'net.mm', 'org.mm', 'edu.mm', 'gov.mm',
  'com.la', 'net.la', 'org.la', 'edu.la', 'gov.la',
  'com.mo', 'net.mo', 'org.mo', 'edu.mo', 'gov.mo',
  'com.mt', 'net.mt', 'org.mt', 'edu.mt', 'gov.mt',
  'com.cy', 'net.cy', 'org.cy', 'edu.cy', 'gov.cy',
  'com.na', 'net.na', 'org.na', 'edu.na', 'gov.na',
  'com.bh', 'net.bh', 'org.bh', 'edu.bh', 'gov.bh',
  'com.qa', 'net.qa', 'org.qa', 'edu.qa', 'gov.qa',
  'com.kw', 'net.kw', 'org.kw', 'edu.kw', 'gov.kw',
  'com.om', 'net.om', 'org.om', 'edu.om', 'gov.om',
  'com.jo', 'net.jo', 'org.jo', 'edu.jo', 'gov.jo', 'mil.jo',
  'com.lb', 'net.lb', 'org.lb', 'edu.lb', 'gov.lb',
  'com.sy', 'net.sy', 'org.sy', 'edu.sy', 'gov.sy',
  'com.iq', 'net.iq', 'org.iq', 'edu.iq', 'gov.iq',
  'com.af', 'net.af', 'org.af', 'edu.af', 'gov.af',
  'com.gh', 'net.gh', 'org.gh', 'edu.gh', 'gov.gh', 'mil.gh',
  'com.et', 'net.et', 'org.et', 'edu.et', 'gov.et', 'mil.et',
  'com.tz', 'net.tz', 'org.tz', 'edu.tz', 'gov.tz', 'mil.tz',
  'com.ke', 'net.ke', 'org.ke', 'edu.ke', 'gov.ke', 'ac.ke', 'co.ke', 'or.ke',
  'com.ug', 'net.ug', 'org.ug', 'edu.ug', 'gov.ug', 'mil.ug', 'co.ug', 'ac.ug',
  'com.zw', 'net.zw', 'org.zw', 'edu.zw', 'gov.zw', 'mil.zw', 'co.zw', 'ac.zw',
  'com.zm', 'net.zm', 'org.zm', 'edu.zm', 'gov.zm', 'mil.zm', 'co.zm', 'ac.zm',
  'com.mw', 'net.mw', 'org.mw', 'edu.mw', 'gov.mw', 'mil.mw', 'co.mw', 'ac.mw',
  'com.mz', 'net.mz', 'org.mz', 'edu.mz', 'gov.mz', 'mil.mz', 'co.mz', 'ac.mz',
  'com.ao', 'net.ao', 'org.ao', 'edu.ao', 'gov.ao', 'mil.ao', 'co.ao', 'ed.ao',
  'com.sn', 'net.sn', 'org.sn', 'edu.sn', 'gov.sn', 'mil.sn', 'co.sn', 'ac.sn',
  'com.ci', 'net.ci', 'org.ci', 'edu.ci', 'gov.ci', 'mil.ci', 'co.ci', 'ac.ci',
  'com.cm', 'net.cm', 'org.cm', 'edu.cm', 'gov.cm', 'mil.cm', 'co.cm',
  'com.tn', 'net.tn', 'org.tn', 'edu.tn', 'gov.tn', 'mil.tn', 'co.tn', 'ac.tn',
  'com.dz', 'net.dz', 'org.dz', 'edu.dz', 'gov.dz', 'mil.dz', 'co.dz', 'ac.dz',
  'com.ma', 'net.ma', 'org.ma', 'edu.ma', 'gov.ma', 'mil.ma', 'co.ma', 'ac.ma',
  'com.ly', 'net.ly', 'org.ly', 'edu.ly', 'gov.ly', 'mil.ly', 'co.ly', 'ac.ly',
  'com.sd', 'net.sd', 'org.sd', 'edu.sd', 'gov.sd', 'mil.sd', 'co.sd', 'ac.sd',
]);

const siteCache = new Map();
function siteKey(host) {
  if (!host) return '';
  let cached = siteCache.get(host);
  if (cached !== undefined) return cached;
  let result = host;
  if (host.includes(':') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || !host.includes('.')) {
    result = host;
  } else {
    const labels = host.split('.');
    if (labels.length >= 3 && SECOND_LEVEL_SUFFIXES.has(labels.slice(-2).join('.'))) {
      result = labels.slice(-3).join('.');
    } else if (labels.length >= 2) {
      result = labels.slice(-2).join('.');
    }
  }
  if (siteCache.size > 8192) siteCache.clear();
  siteCache.set(host, result);
  return result;
}

function normalizeDomainList(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  let seen = null;
  for (let i = 0; i < value.length; i += 1) {
    let entry = value[i];
    if (typeof entry !== 'string') continue;
    // Fast path: DNR domain arrays from filter compilers are almost always
    // already lower-case ASCII hostnames. Checking characters directly avoids
    // running a regex on every one of hundreds of thousands of domains.
    let fast = entry.length > 0;
    if (fast) {
      const first = entry.charCodeAt(0);
      const last = entry.charCodeAt(entry.length - 1);
      if (!((first >= 97 && first <= 122) || (first >= 48 && first <= 57))
        || !((last >= 97 && last <= 122) || (last >= 48 && last <= 57))) fast = false;
    }
    if (fast) {
      for (let j = 0; j < entry.length; j += 1) {
        const c = entry.charCodeAt(j);
        if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45 || c === 46)) { fast = false; break; }
      }
    }
    if (fast && !entry.includes('..')) {
      if (value.length > 1) {
        if (!seen) seen = new Set();
        if (seen.has(entry)) continue;
        seen.add(entry);
      }
      out.push(entry);
      continue;
    }
    entry = entry.trim().toLowerCase().replace(/\.+$/, '');
    if (entry.startsWith('*.')) entry = entry.slice(2);
    if (!entry || entry.includes('*') || entry.includes('/')) continue;
    if (value.length > 1) {
      if (!seen) seen = new Set();
      if (seen.has(entry)) continue;
      seen.add(entry);
    }
    out.push(entry);
  }
  if (out.length === 0) return null;
  return out;
}

function addHostRule(hostMap, key, rule) {
  const existing = hostMap.get(key);
  if (existing === undefined) {
    hostMap.set(key, rule);
  } else if (Array.isArray(existing)) {
    existing.push(rule);
  } else {
    hostMap.set(key, [existing, rule]);
  }
}

function normalizeMethods(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (let i = 0; i < value.length; i += 1) {
    if (typeof value[i] === 'string' && value[i]) out.push(value[i].toUpperCase());
  }
  return out.length ? out : null;
}

function resourceMask(types) {
  if (!Array.isArray(types)) return ALL_RESOURCE_MASK;
  let mask = 0;
  for (let i = 0; i < types.length; i += 1) {
    const bit = RESOURCE_BITS.get(types[i]);
    if (bit) mask |= bit;
  }
  return mask;
}

function escapeRegexChar(ch) {
  return /[\\^$.*+?()[\]{}|/]/.test(ch) ? `\\${ch}` : ch;
}

function compileUrlFilter(source, caseSensitive) {
  let pattern = source;
  let domainAnchor = false;
  let startAnchor = false;
  let endAnchor = false;
  if (pattern.startsWith('||')) {
    domainAnchor = true;
    pattern = pattern.slice(2);
  } else if (pattern.startsWith('|')) {
    startAnchor = true;
    pattern = pattern.slice(1);
  }
  if (pattern.endsWith('|')) {
    endAnchor = true;
    pattern = pattern.slice(0, -1);
  }
  let out = '';
  if (domainAnchor) out += '^[a-zA-Z][a-zA-Z0-9+.\\-]*:\\/\\/(?:[^\\/?#@]*@)?(?:[^\\/?#]*\\.)?';
  else if (startAnchor) out += '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') out += '.*';
    else if (ch === '^') out += '(?:[^A-Za-z0-9_\\-.%]|$)';
    else out += escapeRegexChar(ch);
  }
  if (endAnchor) out += '$';
  return new RegExp(out, caseSensitive ? '' : 'i');
}

function longestLiteralToken(source) {
  const parts = source.split(/[*^|]+/);
  let best = '';
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part.length > best.length) best = part;
  }
  return best;
}

function regexLiteralPrefix(source) {
  let i = 0;
  if (source.startsWith('^')) i = 1;
  let out = '';
  for (; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '\\') {
      const next = source[i + 1];
      if (!next || /[dDwWsSbB1-9]/.test(next)) break;
      out += next;
      i += 1;
      continue;
    }
    if ('.*+?^$()[]{}|'.includes(ch)) break;
    out += ch;
  }
  if (out.length < 4) return '';
  if (/^(?:https?|www|com|net|org|html?)$/i.test(out)) return '';
  return out;
}

function compileRedirect(action) {
  if (!action || typeof action !== 'object') return null;
  const redirect = action.redirect;
  if (!redirect || typeof redirect !== 'object') return null;
  for (const key of Object.keys(redirect)) {
    if (!SUPPORTED_REDIRECT_KEYS.has(key)) return null;
  }
  const out = {};
  let usable = false;
  if (typeof redirect.url === 'string' && redirect.url) {
    out.url = redirect.url;
    usable = true;
  }
  if (typeof redirect.extensionPath === 'string' && redirect.extensionPath) {
    out.extensionPath = redirect.extensionPath;
    usable = true;
  }
  if (typeof redirect.regexSubstitution === 'string') {
    out.regexSubstitution = redirect.regexSubstitution;
    usable = true;
  }
  if (redirect.transform && typeof redirect.transform === 'object') {
    out.transform = redirect.transform;
    usable = true;
  }
  return usable ? out : null;
}

function compileHeaderOperations(list) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const op = list[i];
    if (!op || typeof op.header !== 'string' || !op.header.trim()) return null;
    const operation = op.operation;
    if (operation !== 'set' && operation !== 'append' && operation !== 'remove') return null;
    if (operation === 'remove') {
      out.push({ header: op.header.trim(), operation });
    } else {
      if (typeof op.value !== 'string') return null;
      out.push({ header: op.header.trim(), operation, value: op.value });
    }
  }
  return out.length ? out : null;
}

function compileRule(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const actionRaw = raw.action;
  if (!actionRaw || typeof actionRaw.type !== 'string') return null;
  const action = actionRaw.type;
  if (action !== 'block' && action !== 'allow' && action !== 'allowAllRequests' && action !== 'redirect' && action !== 'upgradeScheme' && action !== 'modifyHeaders') {
    return null;
  }
  const condition = raw.condition;
  if (!condition || typeof condition !== 'object') return null;
  for (const key in condition) {
    if (!SUPPORTED_CONDITION_KEYS.has(key)) return null;
  }
  if (condition.responseHeaders || condition.excludedResponseHeaders || condition.tabIds || condition.excludedTabIds) return null;
  // Chrome requires requestMethods only with certain resource types (e.g. not
  // main_frame); our matcher simply honours the field when present.
  // Only attach optional fields when present. The previous fixed 18-property
  // shape cost ~150 bytes for every compiled rule; simple-domain/host rules
  // (the vast majority of ad-block rules) now carry only the fields they use.
  const compiled = {
    id: raw.id,
    priority: Number.isFinite(raw.priority) ? raw.priority : 1,
    action,
    rtMask: ALL_RESOURCE_MASK,
    kind: 'noUrl',
    runtimeId: '',
    stamp: 0,
  };
  const methods = normalizeMethods(condition.requestMethods);
  if (methods) compiled.methods = methods;
  const excludedMethods = normalizeMethods(condition.excludedRequestMethods);
  if (excludedMethods) compiled.excludedMethods = excludedMethods;
  const reqDomains = normalizeDomainList(condition.requestDomains);
  if (reqDomains) compiled.reqDomains = reqDomains;
  const excludedReqDomains = normalizeDomainList(condition.excludedRequestDomains);
  if (excludedReqDomains) compiled.excludedReqDomains = excludedReqDomains;
  const initDomains = normalizeDomainList(condition.initiatorDomains);
  if (initDomains) compiled.initDomains = initDomains;
  const excludedInitDomains = normalizeDomainList(condition.excludedInitiatorDomains);
  if (excludedInitDomains) compiled.excludedInitDomains = excludedInitDomains;
  const domainType = condition.domainType === 'firstParty' ? 1 : condition.domainType === 'thirdParty' ? 2 : 0;
  if (condition.domainType && !domainType) return null;
  if (domainType) compiled.domainType = domainType;
  if (Array.isArray(condition.resourceTypes)) {
    compiled.rtMask = resourceMask(condition.resourceTypes);
    if (!compiled.rtMask) return null;
  }
  if (Array.isArray(condition.excludedResourceTypes)) {
    const excluded = resourceMask(condition.excludedResourceTypes);
    compiled.rtMask &= ~excluded;
    if (!compiled.rtMask) return null;
  }
  if (action === 'redirect') {
    const redirect = compileRedirect(actionRaw);
    if (!redirect) return null;
    compiled.redirect = redirect;
  } else if (action === 'modifyHeaders') {
    const requestHeaders = compileHeaderOperations(actionRaw.requestHeaders);
    const responseHeaders = compileHeaderOperations(actionRaw.responseHeaders);
    if (!requestHeaders && !responseHeaders) return null;
    if (requestHeaders) compiled.requestHeaders = requestHeaders;
    if (responseHeaders) compiled.responseHeaders = responseHeaders;
  }
  const caseSensitive = condition.isUrlFilterCaseSensitive === true;
  if (typeof condition.regexFilter === 'string' && condition.regexFilter) {
    try {
      compiled.regex = new RegExp(condition.regexFilter, caseSensitive ? '' : 'i');
    } catch {
      return null;
    }
    const prefix = caseSensitive ? '' : regexLiteralPrefix(condition.regexFilter);
    if (prefix.length >= 4) {
      compiled.kind = 'tokenRegex';
      compiled.literal = prefix.toLowerCase();
    } else {
      compiled.kind = 'scanRegex';
    }
    return compiled;
  }
  const urlFilter = typeof condition.urlFilter === 'string' ? condition.urlFilter : null;
  if (!urlFilter) {
    compiled.kind = 'noUrl';
    return compiled;
  }
  if (urlFilter === '*') {
    compiled.kind = 'anyUrl';
    return compiled;
  }
  if (!caseSensitive && urlFilter.length >= 4
    && urlFilter.charCodeAt(0) === 124 && urlFilter.charCodeAt(1) === 124
    && urlFilter.charCodeAt(urlFilter.length - 1) === 94) {
    let simpleHost = true;
    for (let i = 2; i < urlFilter.length - 1; i += 1) {
      const c = urlFilter.charCodeAt(i);
      if (!((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 46)) {
        simpleHost = false;
        break;
      }
    }
    if (simpleHost) {
      const hostKey = urlFilter.slice(2, -1).toLowerCase();
      if (hostKey && !hostKey.startsWith('.') && !hostKey.endsWith('.')) {
        compiled.kind = 'simpleDomain';
        compiled.hostKey = hostKey;
        return compiled;
      }
    }
  }
  if (!caseSensitive && !/[*^|]/.test(urlFilter)) {
    // A plain substring rule is answered by the Aho-Corasick token scan; the
    // full regex would never be consulted, so skip compiling/storing it.
    compiled.kind = 'literal';
    compiled.literal = urlFilter.toLowerCase();
    return compiled;
  }
  try {
    compiled.regex = compileUrlFilter(urlFilter, caseSensitive);
  } catch {
    return null;
  }
  if (caseSensitive) {
    compiled.kind = 'scanRegex';
    return compiled;
  }
  if (urlFilter.startsWith('||')) {
    let end = 2;
    while (end < urlFilter.length && !/[/^*|?]/.test(urlFilter[end])) end += 1;
    const hostPart = urlFilter.slice(2, end).toLowerCase();
    const hostComplete = urlFilter[end] !== '*';
    if (hostComplete && /^[a-z0-9.-]+$/.test(hostPart) && hostPart && !hostPart.startsWith('.') && !hostPart.endsWith('.')) {
      compiled.kind = 'hostRegex';
      compiled.hostKey = hostPart;
      return compiled;
    }
  }
  const token = longestLiteralToken(urlFilter).toLowerCase();
  if (token.length >= 2) {
    compiled.kind = 'tokenRegex';
    compiled.literal = token;
    return compiled;
  }
  compiled.kind = 'scanRegex';
  return compiled;
}

function buildAhoCorasick(groups) {
  // Compact trie/Aho-Corasick representation: the previous implementation
  // allocated a JS Map per trie node (~95k Maps for AdGuard + Ghost), which
  // cost ~30 MB in the main process. Adjacency lists in typed arrays keep the
  // same lookup semantics in ~2 MB and avoid per-character Map allocations.
  // groups: [{ token, rules }]
  const head = [-1]; // node -> first edge index (-1 = leaf)
  const fail = [0];
  const out = [null]; // node -> group index array (or null)
  const edgeChar = []; // Uint16 code units
  const edgeTo = [];
  const edgeNext = [];
  const findChild = (node, ch) => {
    for (let e = head[node]; e !== -1; e = edgeNext[e]) {
      if (edgeChar[e] === ch) return edgeTo[e];
    }
    return -1;
  };
  const addChild = (node, ch) => {
    const child = fail.length;
    fail.push(0);
    out.push(null);
    head.push(-1);
    const edge = edgeChar.length;
    edgeChar.push(ch);
    edgeTo.push(child);
    edgeNext.push(head[node]);
    head[node] = edge;
    return child;
  };
  for (let g = 0; g < groups.length; g += 1) {
    const token = groups[g].token;
    let node = 0;
    for (let i = 0; i < token.length; i += 1) {
      const ch = token.charCodeAt(i);
      let child = findChild(node, ch);
      if (child < 0) child = addChild(node, ch);
      node = child;
    }
    if (!out[node]) out[node] = [];
    out[node].push(g);
  }
  const queue = [];
  for (let e = head[0]; e !== -1; e = edgeNext[e]) {
    const child = edgeTo[e];
    fail[child] = 0;
    queue.push(child);
  }
  for (let q = 0; q < queue.length; q += 1) {
    const node = queue[q];
    for (let e = head[node]; e !== -1; e = edgeNext[e]) {
      const ch = edgeChar[e];
      const child = edgeTo[e];
      let f = fail[node];
      let candidate = findChild(f, ch);
      while (f !== 0 && candidate < 0) {
        f = fail[f];
        candidate = findChild(f, ch);
      }
      fail[child] = candidate >= 0 && candidate !== child ? candidate : 0;
      if (out[fail[child]]) {
        if (!out[child]) out[child] = out[fail[child]].slice();
        else out[child] = out[child].concat(out[fail[child]]);
      }
      queue.push(child);
    }
  }
  // Fast transition table for the root state (the state where most URL
  // characters are consumed). Without it every non-matching character scans
  // the root adjacency list linearly, which dominated match time.
  const rootNext = new Uint32Array(128);
  for (let e = head[0]; e !== -1; e = edgeNext[e]) {
    if (edgeChar[e] < 128) rootNext[edgeChar[e]] = edgeTo[e];
  }
  return {
    head: Int32Array.from(head),
    fail: Int32Array.from(fail),
    out,
    edgeChar: Uint16Array.from(edgeChar),
    edgeTo: Int32Array.from(edgeTo),
    edgeNext: Int32Array.from(edgeNext),
    rootNext,
    groups,
  };
}

function acNext(ac, state, ch) {
  for (let e = ac.head[state]; e !== -1; e = ac.edgeNext[e]) {
    if (ac.edgeChar[e] === ch) return ac.edgeTo[e];
  }
  return -1;
}

function matchesDomainList(host, list) {
  if (!host || !list) return false;
  for (let i = 0; i < list.length; i += 1) {
    const domain = list[i];
    if (host === domain || (host.length > domain.length && host.endsWith(`.${domain}`))) return true;
  }
  return false;
}

function ruleMatches(rule, ctx) {
  if (!(rule.rtMask & ctx.rtBit)) return false;
  if (rule.methods && rule.methods.indexOf(ctx.method) === -1) return false;
  if (rule.excludedMethods && rule.excludedMethods.indexOf(ctx.method) !== -1) return false;
  if (rule.reqDomains && !matchesDomainList(ctx.host, rule.reqDomains)) return false;
  if (rule.excludedReqDomains && matchesDomainList(ctx.host, rule.excludedReqDomains)) return false;
  if (rule.initDomains && !matchesDomainList(ctx.initiatorHost, rule.initDomains)) return false;
  if (rule.excludedInitDomains && matchesDomainList(ctx.initiatorHost, rule.excludedInitDomains)) return false;
  if (rule.domainType) {
    const same = siteKey(ctx.host) === siteKey(ctx.initiatorHost || ctx.host);
    if (rule.domainType === 1 ? !same : same) return false;
  }
  if (rule.kind === 'simpleDomain' || rule.kind === 'noUrl' || rule.kind === 'anyUrl') return true;
  if (rule.kind === 'literal') return true;
  if (rule.kind === 'regex' || rule.kind === 'hostRegex' || rule.kind === 'tokenRegex' || rule.kind === 'scanRegex') {
    return rule.regex.test(ctx.url);
  }
  return false;
}

function betterRule(current, candidate) {
  if (!current) return candidate;
  if (candidate.priority > current.priority) return candidate;
  if (candidate.priority < current.priority) return current;
  if (ACTION_RANK[candidate.action] > ACTION_RANK[current.action]) return candidate;
  return current;
}

function considerRule(rule, ctx, stamp, best) {
  if (!rule || rule.stamp === stamp) return best;
  rule.stamp = stamp;
  if (!ruleMatches(rule, ctx)) return best;
  return betterRule(best, rule);
}

// Compact open-addressed domain index. A V8 Map of ~326k domain keys across
// four ad-block rulesets retained ~55 MB because of per-entry table overhead
// and duplicate string storage. Flat parallel arrays plus an Int32Array probe
// table keep the same keys/values in roughly half the heap, and lookups hash
// the domain suffix in place without allocating slice strings.
function buildHostIndex(map) {
  const size = map.size;
  if (!size) return { size: 0, keys: null, values: null, table: null, mask: 0 };
  let capacity = 4;
  while (capacity < size * 2) capacity <<= 1;
  const keys = new Array(size);
  const values = new Array(size);
  const table = new Int32Array(capacity);
  table.fill(-1);
  const mask = capacity - 1;
  let index = 0;
  for (const [key, value] of map) {
    keys[index] = key;
    values[index] = value;
    let h = 2166136261;
    for (let i = 0; i < key.length; i += 1) {
      h ^= key.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    let slot = (h >>> 0) & mask;
    while (table[slot] !== -1) slot = (slot + 1) & mask;
    table[slot] = index;
    index += 1;
  }
  return { size, keys, values, table, mask };
}

function collectHostRules(index, domain) {
  const out = [];
  const { keys, values, table, mask } = index;
  const domainLength = domain.length;
  let start = 0;
  for (;;) {
    let h = 2166136261;
    for (let i = start; i < domainLength; i += 1) {
      h ^= domain.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    let slot = (h >>> 0) & mask;
    const wantedLength = domainLength - start;
    for (;;) {
      const idx = table[slot];
      if (idx === -1) break;
      const key = keys[idx];
      if (key.length === wantedLength) {
        let same = true;
        for (let j = 0; j < wantedLength; j += 1) {
          if (key.charCodeAt(j) !== domain.charCodeAt(start + j)) { same = false; break; }
        }
        if (same) {
          const entry = values[idx];
          if (Array.isArray(entry)) {
            for (let i = 0; i < entry.length; i += 1) out.push(entry[i]);
          } else {
            out.push(entry);
          }
          break;
        }
      }
      slot = (slot + 1) & mask;
    }
    const dot = domain.indexOf('.', start);
    if (dot < 0) break;
    start = dot + 1;
  }
  return out;
}

function matchHostIndex(index, cache, domain, ctx, stamp, best) {
  if (!index || index.size === 0 || !domain) return best;
  let rules = cache.get(domain);
  if (rules === undefined) {
    rules = collectHostRules(index, domain);
    // Bounded host-result cache: repeated resources on the same host (the
    // common case for ad-heavy pages) skip all suffix hashing and probe work.
    if (cache.size >= 4096) cache.clear();
    cache.set(domain, rules);
  }
  for (let i = 0; i < rules.length; i += 1) best = considerRule(rules[i], ctx, stamp, best);
  return best;
}

function lookupHostIndex(index, key) {
  if (!index || !index.size || typeof key !== 'string' || !key) return undefined;
  const { keys, values, table, mask } = index;
  let h = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let slot = (h >>> 0) & mask;
  for (;;) {
    const idx = table[slot];
    if (idx === -1) return undefined;
    if (keys[idx] === key) return values[idx];
    slot = (slot + 1) & mask;
  }
}

// Small Map-like read-only facade so older diagnostics/tests that inspect
// compiledRuleSet.hostMap keep working without retaining a real V8 Map.
function hostIndexFacade(index) {
  return {
    get size() { return index.size; },
    get(key) { return lookupHostIndex(index, key); },
    has(key) { return lookupHostIndex(index, key) !== undefined; },
    keys() { return (index.keys || [])[Symbol.iterator](); },
    values() { return (index.values || [])[Symbol.iterator](); },
    *entries() {
      const keys = index.keys || [];
      const values = index.values || [];
      for (let i = 0; i < keys.length; i += 1) yield [keys[i], values[i]];
    },
  };
}

class CompiledRuleSet {
  constructor(options) {
    this.meta = options.meta || {};
    this.hostIndex = options.hostIndex;
    this.initiatorIndex = options.initiatorIndex;
    this.hostMap = hostIndexFacade(this.hostIndex);
    this.initiatorMap = hostIndexFacade(this.initiatorIndex);
    this.ac = options.ac;
    this.scanRules = options.scanRules;
    this.alwaysRules = options.alwaysRules;
    this.modifyRules = options.modifyRules || [];
    this.stats = options.stats;
    this._stamp = 0;
    this._hostCache = new Map();
    this._initiatorCache = new Map();
  }

  count() {
    return this.stats.compiled;
  }

  // modifyHeaders rules are compiled into a small dedicated list (AdGuard keeps
  // its CSP-injection rules in the session ruleset rather than static ones) so
  // the per-request block/allow hot path never scans them.
  matchModifyRules(ctx, direction) {
    const rules = this.modifyRules;
    if (!rules.length) return null;
    const prop = direction === 'request' ? 'requestHeaders' : 'responseHeaders';
    const stamp = ++this._stamp;
    let matched = null;
    for (let i = 0; i < rules.length; i += 1) {
      const rule = rules[i];
      if (rule.stamp === stamp) continue;
      rule.stamp = stamp;
      if (!rule[prop]) continue;
      if (!ruleMatches(rule, ctx)) continue;
      if (rule.kind === 'simpleDomain' || rule.kind === 'hostRegex') {
        if (!matchesDomainList(ctx.host, [rule.hostKey])) continue;
      } else if (rule.kind === 'literal') {
        if (ctx.urlLower === undefined) ctx.urlLower = ctx.url.toLowerCase();
        if (!ctx.urlLower.includes(rule.literal)) continue;
      }
      if (!matched) matched = [];
      matched.push(rule);
    }
    if (matched && matched.length > 1) {
      matched.sort((a, b) => (a.priority - b.priority) || (a.id - b.id));
    }
    return matched;
  }

  // Allocation-free hot path: this runs for every network request against every
  // active ruleset, so it must not create per-call closures or arrays.
  match(ctx) {
    if (!this.stats.compiled) return null;
    const stamp = ++this._stamp;
    let best = null;
    best = matchHostIndex(this.hostIndex, this._hostCache, ctx.host, ctx, stamp, best);
    if (this.initiatorIndex.size > 0) {
      best = matchHostIndex(this.initiatorIndex, this._initiatorCache, ctx.initiatorHost, ctx, stamp, best);
    }

    if (this.ac) {
      const text = ctx.url;
      const ac = this.ac;
      const head = ac.head;
      const fail = ac.fail;
      const edgeChar = ac.edgeChar;
      const edgeTo = ac.edgeTo;
      const edgeNext = ac.edgeNext;
      const outputs = ac.out;
      const groups = ac.groups;
      const rootNext = ac.rootNext;
      let state = 0;
      for (let i = 0; i < text.length; i += 1) {
        let ch = text.charCodeAt(i);
        // Fold ASCII case in place. Previously createContext allocated a full
        // lowercased copy of every request URL just for this scan.
        if (ch >= 65 && ch <= 90) ch += 32;
        let nextState = 0;
        if (state === 0) {
          if (ch < 128) nextState = rootNext[ch];
          else {
            let edge = head[0];
            while (edge !== -1) {
              if (edgeChar[edge] === ch) { nextState = edgeTo[edge]; break; }
              edge = edgeNext[edge];
            }
          }
        } else {
          nextState = -1;
          let edge = head[state];
          while (edge !== -1) {
            if (edgeChar[edge] === ch) { nextState = edgeTo[edge]; break; }
            edge = edgeNext[edge];
          }
          while (state !== 0 && nextState < 0) {
            state = fail[state];
            if (state === 0) {
              if (ch < 128) nextState = rootNext[ch] || -1;
              else {
                edge = head[0];
                while (edge !== -1) {
                  if (edgeChar[edge] === ch) { nextState = edgeTo[edge]; break; }
                  edge = edgeNext[edge];
                }
              }
              break;
            }
            edge = head[state];
            while (edge !== -1) {
              if (edgeChar[edge] === ch) { nextState = edgeTo[edge]; break; }
              edge = edgeNext[edge];
            }
          }
          if (nextState < 0) nextState = 0;
        }
        state = nextState;
        const output = outputs[state];
        if (output) {
          for (let o = 0; o < output.length; o += 1) {
            const rules = groups[output[o]].rules;
            for (let r = 0; r < rules.length; r += 1) best = considerRule(rules[r], ctx, stamp, best);
          }
        }
      }
    }

    const scan = this.scanRules;
    for (let i = 0; i < scan.length; i += 1) best = considerRule(scan[i], ctx, stamp, best);
    const always = this.alwaysRules;
    for (let i = 0; i < always.length; i += 1) best = considerRule(always[i], ctx, stamp, best);
    return best;
  }
}

function createCompileState(rawRules, meta) {
  return {
    meta,
    rawRules: Array.isArray(rawRules) ? rawRules : null,
    hostMap: new Map(),
    initiatorMap: new Map(),
    tokenMap: new Map(),
    scanRules: [],
    alwaysRules: [],
    modifyRules: [],
    stats: {
      total: Array.isArray(rawRules) ? rawRules.length : 0,
      compiled: 0,
      dropped: 0,
      modify: 0,
      simpleDomain: 0,
      hostRegex: 0,
      literal: 0,
      tokenRegex: 0,
      scan: 0,
      always: 0,
      indexedDomains: 0,
    },
    runtimeId: meta && meta.runtimeId ? meta.runtimeId : '',
  };
}

function addRuleToCompileState(state, rawRule) {
  const rule = compileRule(rawRule);
  if (!rule) {
    state.stats.dropped += 1;
    return;
  }
  rule.runtimeId = state.runtimeId;
  state.stats.compiled += 1;
  if (rule.action === 'modifyHeaders') {
    state.modifyRules.push(rule);
    state.stats.modify += 1;
    return;
  }
  if (rule.kind === 'simpleDomain' || rule.kind === 'hostRegex') {
    addHostRule(state.hostMap, rule.hostKey, rule);
    if (rule.kind === 'simpleDomain') state.stats.simpleDomain += 1;
    else state.stats.hostRegex += 1;
  } else if (rule.kind === 'literal' || rule.kind === 'tokenRegex') {
    const token = rule.literal;
    let group = state.tokenMap.get(token);
    if (!group) {
      group = { token, rules: [] };
      state.tokenMap.set(token, group);
    }
    group.rules.push(rule);
    if (rule.kind === 'literal') state.stats.literal += 1;
    else state.stats.tokenRegex += 1;
  } else if (rule.kind === 'scanRegex') {
    state.scanRules.push(rule);
    state.stats.scan += 1;
  } else if (rule.reqDomains) {
    const domains = rule.reqDomains;
    for (let d = 0; d < domains.length; d += 1) {
      addHostRule(state.hostMap, domains[d], rule);
    }
    // The host-map lookup already verified one of these domains matched.
    rule.reqDomains = null;
    state.stats.indexedDomains += domains.length;
    state.stats.always += 1;
  } else if (rule.initDomains) {
    const domains = rule.initDomains;
    for (let d = 0; d < domains.length; d += 1) {
      addHostRule(state.initiatorMap, domains[d], rule);
    }
    rule.initDomains = null;
    state.stats.indexedDomains += domains.length;
    state.stats.always += 1;
  } else {
    state.alwaysRules.push(rule);
    state.stats.always += 1;
  }
}

function finishCompileState(state) {
  const groups = Array.from(state.tokenMap.values());
  const ac = groups.length ? buildAhoCorasick(groups) : null;
  const hostIndex = buildHostIndex(state.hostMap);
  const initiatorIndex = buildHostIndex(state.initiatorMap);
  state.hostMap = null;
  state.initiatorMap = null;
  return new CompiledRuleSet({
    meta: state.meta,
    hostIndex,
    initiatorIndex,
    ac,
    scanRules: state.scanRules,
    alwaysRules: state.alwaysRules,
    modifyRules: state.modifyRules,
    stats: state.stats,
  });
}

function compileRuleSet(rawRules, meta) {
  const state = createCompileState(rawRules, meta);
  if (!state.rawRules) return finishCompileState(state);
  for (let i = 0; i < state.rawRules.length; i += 1) {
    addRuleToCompileState(state, state.rawRules[i]);
  }
  return finishCompileState(state);
}

// Compiles large rulesets in small slices so the main process stays responsive
// while extensions (and their ad-block filters) initialize in the background.
function compileRuleSetAsync(rawRules, meta, options) {
  const state = createCompileState(rawRules, meta);
  if (!state.rawRules) return Promise.resolve(finishCompileState(state));
  const sliceMs = Math.max(2, (options && options.sliceMs) || 10);
  const raw = state.rawRules;
  let index = 0;
  const schedule = typeof setImmediate === 'function' ? setImmediate : (fn) => setTimeout(fn, 0);
  return new Promise((resolve, reject) => {
    const step = () => {
      try {
        const started = Date.now();
        let sinceClockCheck = 0;
        while (index < raw.length) {
          addRuleToCompileState(state, raw[index]);
          index += 1;
          // Check the clock every few rules instead of every rule; giant
          // requestDomains lists are the only long unit. setImmediate yields to
          // the main event loop/native IPC each slice without the ~4 ms nested
          // timer clamp that stretched startup compilation to several seconds.
          sinceClockCheck += 1;
          if ((sinceClockCheck & 15) === 0 && Date.now() - started >= sliceMs) break;
        }
        if (index < raw.length) {
          schedule(step);
          return;
        }
        state.rawRules = null;
        resolve(finishCompileState(state));
      } catch (error) {
        reject(error);
      }
    };
    schedule(step);
  });
}

function electronResourceType(type) {
  return ELECTRON_RESOURCE_MAP[type] || 'other';
}

function resourceBitForType(type) {
  const mapped = ELECTRON_RESOURCE_MAP[type] || type;
  return RESOURCE_BITS.get(mapped) || RESOURCE_BITS.get('other');
}

function applyTransform(urlString, transform) {
  let url;
  try {
    url = new URL(urlString);
  } catch {
    return null;
  }
  if (typeof transform.scheme === 'string' && transform.scheme) {
    url.protocol = transform.scheme.endsWith(':') ? transform.scheme : `${transform.scheme}:`;
  }
  if (typeof transform.host === 'string' && transform.host) url.hostname = transform.host;
  if (typeof transform.port === 'string') url.port = transform.port;
  if (typeof transform.path === 'string') {
    url.pathname = transform.path.startsWith('/') ? transform.path : `/${transform.path}`;
  }
  if (typeof transform.query === 'string') {
    url.search = transform.query ? (transform.query.startsWith('?') ? transform.query : `?${transform.query}`) : '';
  }
  if (typeof transform.fragment === 'string') {
    url.hash = transform.fragment ? (transform.fragment.startsWith('#') ? transform.fragment : `#${transform.fragment}`) : '';
  }
  if (typeof transform.username === 'string') url.username = transform.username;
  if (typeof transform.password === 'string') url.password = transform.password;
  if (transform.queryTransform && typeof transform.queryTransform === 'object') {
    const qt = transform.queryTransform;
    if (Array.isArray(qt.removeParams)) {
      for (let i = 0; i < qt.removeParams.length; i += 1) {
        try { url.searchParams.delete(String(qt.removeParams[i])); } catch { /* ignore */ }
      }
    }
    if (Array.isArray(qt.addParams)) {
      for (let i = 0; i < qt.addParams.length; i += 1) {
        const param = qt.addParams[i];
        if (!param || typeof param.key !== 'string') continue;
        try { url.searchParams.set(param.key, typeof param.value === 'string' ? param.value : ''); } catch { /* ignore */ }
      }
    }
  }
  return url.href;
}

function dnrSubstitutionToJs(substitution) {
  let out = '';
  for (let i = 0; i < substitution.length; i += 1) {
    const ch = substitution[i];
    if (ch === '\\' && i + 1 < substitution.length && /[0-9]/.test(substitution[i + 1])) {
      const digit = substitution[i + 1];
      out += digit === '0' ? '$&' : `$${digit}`;
      i += 1;
    } else if (ch === '$') {
      out += '$$';
    } else {
      out += ch;
    }
  }
  return out;
}

function resolveRedirect(rule, ctx) {
  const redirect = rule.redirect;
  if (!redirect) return null;
  let target = null;
  if (typeof redirect.url === 'string') {
    target = redirect.url;
  } else if (typeof redirect.extensionPath === 'string') {
    const pathPart = redirect.extensionPath.replace(/^\/+/, '');
    target = `chrome-extension://${rule.runtimeId}/${pathPart}`;
  } else if (typeof redirect.regexSubstitution === 'string' && rule.regex) {
    target = ctx.url.replace(rule.regex, dnrSubstitutionToJs(redirect.regexSubstitution));
  } else if (redirect.transform) {
    target = ctx.url;
  }
  if (!target) return null;
  if (redirect.transform) {
    try {
      target = new URL(target, ctx.url).href;
    } catch {
      return null;
    }
    target = applyTransform(target, redirect.transform);
    if (!target) return null;
  } else if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) {
    try {
      target = new URL(target, ctx.url).href;
    } catch {
      return null;
    }
  }
  if (!target || target === ctx.url) return null;
  if (!/^(?:https?|chrome-extension|ftp):/i.test(target)) return null;
  return target;
}

function resolveUpgrade(rule, ctx) {
  if (ctx.url.startsWith('http://')) return `https://${ctx.url.slice(7)}`;
  if (ctx.url.startsWith('ws://')) return `wss://${ctx.url.slice(5)}`;
  return null;
}

const initiatorHostCache = new Map();
function parseInitiatorHost(raw) {
  const cached = initiatorHostCache.get(raw);
  if (cached !== undefined) return cached;
  let host = '';
  try {
    const parsed = new URL(raw);
    if (parsed.hostname) host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  } catch { /* no initiator */ }
  if (initiatorHostCache.size > 4096) initiatorHostCache.clear();
  initiatorHostCache.set(raw, host);
  return host;
}

function createContext(details) {
  const url = String(details && details.url ? details.url : '');
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const protocol = parsed.protocol;
  if (protocol !== 'http:' && protocol !== 'https:' && protocol !== 'ws:' && protocol !== 'wss:') return null;
  // URL.hostname is already lowercased and IDNA-normalized; strip trailing
  // root dots without allocating a regex replacement on every request.
  let host = parsed.hostname;
  while (host.length > 0 && host.charCodeAt(host.length - 1) === 46) host = host.slice(0, -1);
  let initiatorHost = '';
  const rawInitiator = (details && (details.initiatorOrigin || details.referrer)) || '';
  if (rawInitiator) initiatorHost = parseInitiatorHost(String(rawInitiator));
  const method = String((details && details.method) || 'GET').toUpperCase();
  const resourceType = (details && details.resourceType) || 'other';
  return {
    url,
    host,
    initiatorHost,
    method,
    resourceType,
    rtBit: resourceBitForType(resourceType),
    webContentsId: details && details.webContentsId != null ? details.webContentsId : 0,
    requestId: details && details.id != null ? details.id : 0,
  };
}

// Serialize a CompiledRuleSet's data-only options for transfer across a
// worker boundary or process restart. RegExp objects (token/scan matchers)
// are encoded by the replacer and revived by deserializeCompiledRuleSet.
function serializeCompiledRuleSet(compiled) {
  return JSON.stringify({
    meta: compiled.meta,
    hostIndex: compiled.hostIndex,
    initiatorIndex: compiled.initiatorIndex,
    ac: compiled.ac,
    scanRules: compiled.scanRules,
    alwaysRules: compiled.alwaysRules,
    modifyRules: compiled.modifyRules,
    stats: compiled.stats,
  }, (key, value) => {
    if (value instanceof RegExp) return { __rattleRegex: [value.source, value.flags] };
    return value;
  });
}

function reviveCompiledOptionsValue(key, value) {
  if (value && Array.isArray(value.__rattleRegex) && value.__rattleRegex.length === 2) {
    return new RegExp(value.__rattleRegex[0], value.__rattleRegex[1]);
  }
  return value;
}

// Rebuild a matcher-ready CompiledRuleSet from serializeCompiledRuleSet output.
// The constructor rebuilds the hostMap/initiatorMap facades and runtime caches,
// so reconstruction is O(1) plus the JSON.parse the caller already did.
function deserializeCompiledRuleSet(blobText) {
  const options = JSON.parse(blobText, reviveCompiledOptionsValue);
  return new CompiledRuleSet(options);
}

// Hash runtime rules with the same framing used by the extension shim and the
// main-process engine. Keeping this here lets the compile worker use exactly
// the same fingerprint without importing Electron or the engine.
function runtimeRulesFingerprint(kind, rules) {
  if (!Array.isArray(rules)) return '';
  let payload;
  try {
    payload = JSON.stringify(rules);
  } catch {
    const parts = new Array(rules.length);
    for (let i = 0; i < rules.length; i += 1) {
      const rule = rules[i];
      if (!rule || typeof rule !== 'object') {
        parts[i] = 'null';
        continue;
      }
      try {
        parts[i] = JSON.stringify(rule);
      } catch {
        parts[i] = String(rule.id || '');
      }
    }
    payload = parts.join(';');
  }
  const digest = crypto.createHash('sha1')
    .update(String(kind))
    .update(':')
    .update(String(rules.length))
    .update(':')
    .update(payload)
    .digest('base64url');
  return `${kind}:${rules.length}:${digest}`;
}

module.exports = {
  CompiledRuleSet,
  compileRule,
  compileRuleSet,
  compileRuleSetAsync,
  compileUrlFilter,
  createContext,
  resolveRedirect,
  resolveUpgrade,
  runtimeRulesFingerprint,
  siteKey,
  electronResourceType,
  serializeCompiledRuleSet,
  deserializeCompiledRuleSet,
  RESOURCE_TYPES,
  ACTION_RANK,
};
