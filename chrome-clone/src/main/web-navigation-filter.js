'use strict';

// This function is embedded verbatim into the extension service-worker shim.
// Keep it self-contained: the shim runs in a Chromium worker without Node globals.
function webNavigationEventFilterMatches(filter, details) {
  if (!filter) return true;
  if (typeof filter !== 'object' || Array.isArray(filter)) return false;
  if (filter.url === undefined) return true;
  if (!Array.isArray(filter.url)) return false;
  if (filter.url.length === 0) return true;

  const rawUrl = details && typeof details.url === 'string' ? details.url : '';
  let parsed;
  try { parsed = new URL(rawUrl); } catch { return false; }

  const defaultPorts = { http: 80, https: 443, ws: 80, wss: 443, ftp: 21 };
  const scheme = parsed.protocol.endsWith(':') ? parsed.protocol.slice(0, -1) : parsed.protocol;
  const defaultPort = Object.prototype.hasOwnProperty.call(defaultPorts, scheme) ? defaultPorts[scheme] : -1;
  const canonicalUrl = (clearQuery) => {
    const copy = new URL(rawUrl);
    copy.username = '';
    copy.password = '';
    copy.hash = '';
    if (clearQuery) copy.search = '';
    if (copy.port && defaultPort === Number(copy.port)) copy.port = '';
    return copy.href;
  };
  const fullUrl = canonicalUrl(false);
  const originAndPath = canonicalUrl(true);
  const hostnameWithBrackets = parsed.hostname || '';
  const hostname = hostnameWithBrackets.startsWith('[') && hostnameWithBrackets.endsWith(']')
    ? hostnameWithBrackets.slice(1, -1) : hostnameWithBrackets;
  const path = parsed.pathname || '/';
  const hasQuery = parsed.search !== '' || /\?/.test(parsed.href.split('#')[0]);
  const query = parsed.search.startsWith('?') ? parsed.search.slice(1) : '';
  const queryDelimiter = '\uE000';
  const canonicalQuery = (value, prepend, append) => {
    let result = value.replace(/&/g, queryDelimiter);
    if (prepend) result = queryDelimiter + result;
    if (append) result += queryDelimiter;
    return result;
  };
  const normalizedQuery = hasQuery ? canonicalQuery(query, true, true) : '';
  const hostSuffix = (value) => `${value.replace(/\.+$/, '')}.`;
  const hostPrefix = (value) => !value ? '.' : value.startsWith('.') ? value : `.${value}`;
  const canonicalHost = (value) => hostPrefix(hostSuffix(value));
  const normalizedHost = canonicalHost(hostname);
  const hostForContains = `.${hostname}`;
  const port = parsed.port ? Number(parsed.port) : defaultPort;

  const parseIPv4 = (value) => {
    const parts = value.split('.');
    if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return null;
    let result = 0n;
    for (const part of parts) result = (result << 8n) | BigInt(Number(part));
    return result;
  };
  const parseIPv6 = (value) => {
    let input = value;
    const lastColon = input.lastIndexOf(':');
    const possibleIPv4 = input.slice(lastColon + 1);
    if (possibleIPv4.includes('.')) {
      const ipv4 = parseIPv4(possibleIPv4);
      if (ipv4 === null) return null;
      const high = ((ipv4 >> 16n) & 65535n).toString(16);
      const low = (ipv4 & 65535n).toString(16);
      input = `${input.slice(0, lastColon + 1)}${high}:${low}`;
    }
    const halves = input.split('::');
    if (halves.length > 2) return null;
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    if ([...left, ...right].some((part) => !/^[0-9a-fA-F]{1,4}$/.test(part))) return null;
    const missing = 8 - left.length - right.length;
    if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing <= 0)) return null;
    const groups = [...left, ...Array(missing).fill('0'), ...right];
    if (groups.length !== 8) return null;
    let result = 0n;
    for (const group of groups) result = (result << 16n) | BigInt(parseInt(group, 16));
    return result;
  };
  const parseIp = (value) => {
    const text = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
    if (text.includes(':')) {
      const ipv6 = parseIPv6(text);
      return ipv6 === null ? null : { version: 6, bits: 128, value: ipv6 };
    }
    const ipv4 = parseIPv4(text);
    return ipv4 === null ? null : { version: 4, bits: 32, value: ipv4 };
  };
  const cidrMatches = (block) => {
    if (typeof block !== 'string') return false;
    const slash = block.lastIndexOf('/');
    if (slash <= 0) return false;
    const ip = parseIp(hostname);
    const network = parseIp(block.slice(0, slash));
    const prefixText = block.slice(slash + 1);
    if (!ip || !network || ip.version !== network.version || !/^\d+$/.test(prefixText)) return false;
    const prefix = Number(prefixText);
    if (!Number.isSafeInteger(prefix) || prefix < 0 || prefix > ip.bits) return false;
    const shift = BigInt(ip.bits - prefix);
    return (ip.value >> shift) === (network.value >> shift);
  };
  const regexMatches = (pattern, value) => {
    let source = pattern;
    let flags = '';
    const leadingFlags = /^\(\?([ims]+)\)/.exec(source);
    if (leadingFlags) {
      flags = leadingFlags[1];
      source = source.slice(leadingFlags[0].length);
    }
    let translated = '';
    let inCharacterClass = false;
    let unicode = false;
    const escapeLiteral = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (let index = 0; index < source.length; index += 1) {
      const char = source[index];
      if (char === '[') { inCharacterClass = true; translated += char; continue; }
      if (char === ']' && inCharacterClass) { inCharacterClass = false; translated += char; continue; }
      if (char === '\\') {
        const next = source[index + 1];
        if (next === undefined) { translated += char; continue; }
        if (next === 'Q' && !inCharacterClass) {
          const end = source.indexOf('\\E', index + 2);
          if (end < 0) return false;
          translated += escapeLiteral(source.slice(index + 2, end));
          index = end + 1;
          continue;
        }
        if ((next === 'A' || next === 'z') && !inCharacterClass) {
          translated += next === 'A' ? '^' : '$';
          index += 1;
          continue;
        }
        // RE2 rejects backreferences and byte-oriented \\C; do not let
        // JavaScript give those patterns different, broader semantics.
        if (/[1-9C]/.test(next)) return false;
        if (next === 'p' || next === 'P') unicode = true;
        translated += `\\${next}`;
        index += 1;
        continue;
      }
      if (!inCharacterClass && (source.startsWith('(?=', index) || source.startsWith('(?!', index)
        || source.startsWith('(?<=', index) || source.startsWith('(?<!', index))) return false;
      if (!inCharacterClass && source.startsWith('(?P<', index)) {
        const end = source.indexOf('>', index + 4);
        if (end < 0) return false;
        translated += `(?<${source.slice(index + 4, end)}>`;
        index = end;
        continue;
      }
      translated += char;
    }
    try { return new RegExp(translated, `${flags}${unicode ? 'u' : ''}`).test(value); } catch { return false; }
  };

  return filter.url.some((criterion) => {
    if (!criterion || typeof criterion !== 'object' || Array.isArray(criterion)) return false;
    const checkString = (key, predicate) => {
      if (criterion[key] === undefined) return true;
      return typeof criterion[key] === 'string' && predicate(criterion[key]);
    };
    if (!checkString('hostContains', (value) => hostForContains.includes(value))) return false;
    if (!checkString('hostEquals', (value) => normalizedHost === canonicalHost(value))) return false;
    if (!checkString('hostPrefix', (value) => normalizedHost.startsWith(hostPrefix(value)))) return false;
    if (!checkString('hostSuffix', (value) => normalizedHost.endsWith(hostSuffix(value)))) return false;
    if (!checkString('pathContains', (value) => path.includes(value))) return false;
    if (!checkString('pathEquals', (value) => path === value)) return false;
    if (!checkString('pathPrefix', (value) => path.startsWith(value))) return false;
    if (!checkString('pathSuffix', (value) => path.endsWith(value))) return false;
    if (!checkString('queryContains', (value) => value.startsWith('?')
      ? normalizedQuery.includes(canonicalQuery(value.slice(1), true, false))
      : query.includes(value))) return false;
    if (!checkString('queryEquals', (value) => {
      const text = value.startsWith('?') ? value.slice(1) : value;
      return normalizedQuery.includes(canonicalQuery(text, true, true));
    })) return false;
    if (!checkString('queryPrefix', (value) => {
      const text = value.startsWith('?') ? value.slice(1) : value;
      return normalizedQuery.includes(canonicalQuery(text, true, false));
    })) return false;
    if (!checkString('querySuffix', (value) => {
      if (value.startsWith('?')) {
        const text = value.slice(1);
        return normalizedQuery.includes(canonicalQuery(text, true, true));
      }
      return normalizedQuery.includes(canonicalQuery(value, false, true));
    })) return false;
    if (!checkString('urlContains', (value) => fullUrl.includes(value))) return false;
    if (!checkString('urlEquals', (value) => fullUrl === value)) return false;
    if (!checkString('urlMatches', (value) => regexMatches(value, fullUrl))) return false;
    if (!checkString('originAndPathMatches', (value) => regexMatches(value, originAndPath))) return false;
    if (!checkString('urlPrefix', (value) => fullUrl.startsWith(value))) return false;
    if (!checkString('urlSuffix', (value) => fullUrl.endsWith(value))) return false;
    if (criterion.schemes !== undefined) {
      if (!Array.isArray(criterion.schemes) || !criterion.schemes.includes(scheme)) return false;
    }
    if (criterion.ports !== undefined) {
      if (!Array.isArray(criterion.ports) || !criterion.ports.some((range) => {
        if (typeof range === 'number' && Number.isInteger(range)) return port === range;
        if (Array.isArray(range) && range.length === 2
          && Number.isInteger(range[0]) && Number.isInteger(range[1])) {
          return port >= range[0] && port <= range[1];
        }
        return false;
      })) return false;
    }
    if (criterion.cidrBlocks !== undefined) {
      if (!Array.isArray(criterion.cidrBlocks) || !criterion.cidrBlocks.some(cidrMatches)) return false;
    }
    return true;
  });
}

module.exports = { webNavigationEventFilterMatches };
