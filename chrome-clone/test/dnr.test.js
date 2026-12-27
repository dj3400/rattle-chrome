'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  compileRule,
  compileRuleSet,
  compileRuleSetAsync,
  compileUrlFilter,
  createContext,
  resolveRedirect,
  resolveUpgrade,
  ACTION_RANK,
} = require('../src/main/dnr-filter');
const { DnrEngine } = require('../src/main/dnr-engine');

function ctx(url, options = {}) {
  return createContext({
    url,
    resourceType: options.resourceType || 'script',
    method: options.method || 'GET',
    initiatorOrigin: options.initiatorOrigin || '',
    webContentsId: options.webContentsId || 1,
    id: options.id || 1,
  });
}

function findRule(set, url, options) {
  const match = set.match(ctx(url, options));
  return match ? { id: match.id, action: match.action, priority: match.priority, rule: match } : null;
}

test('compileUrlFilter handles domain anchors, wildcards, separators and case', () => {
  const domain = compileUrlFilter('||example.com^', false);
  assert.equal(domain.test('https://example.com/ads.js'), true);
  assert.equal(domain.test('http://sub.example.com:8080/x'), true);
  assert.equal(domain.test('https://notexample.com/x'), false);
  assert.equal(domain.test('https://example.com.evil.test/x'), false);

  const start = compileUrlFilter('|https://track.example/', false);
  assert.equal(start.test('https://track.example/a'), true);
  assert.equal(start.test('http://track.example/a'), false);

  const end = compileUrlFilter('/banner.js|', false);
  assert.equal(end.test('https://cdn.test/banner.js'), true);
  assert.equal(end.test('https://cdn.test/banner.js?x=1'), false);

  const wildcard = compileUrlFilter('||cdn.test/*/ads/*', false);
  assert.equal(wildcard.test('https://cdn.test/a/ads/b'), true);
  assert.equal(wildcard.test('https://cdn.test/a/content/b'), false);

  const sensitive = compileUrlFilter('||Case.test/Ad', true);
  assert.equal(sensitive.test('https://Case.test/Ad'), true);
  assert.equal(sensitive.test('https://case.test/ad'), false);
});

test('compileRule drops unsupported actions and conditions', () => {
  assert.equal(compileRule(null), null);
  assert.equal(compileRule({ id: 1, action: { type: 'modifyHeaders' }, condition: { urlFilter: 'x' } }), null);
  assert.equal(compileRule({ id: 1, action: { type: 'block' }, condition: { urlFilter: 'x', responseHeaders: [] } }), null);
  assert.equal(compileRule({ id: 1, action: { type: 'block' }, condition: { urlFilter: 'x', unknownKey: true } }), null);
  assert.equal(compileRule({ id: 1, action: { type: 'block' }, condition: { regexFilter: '(' } }), null);
  assert.equal(compileRule({ id: 1, action: { type: 'redirect' }, condition: { urlFilter: 'x' } }), null);
  assert.equal(compileRule({ id: 1, action: { type: 'allow' }, condition: { urlFilter: 'x' } }).action, 'allow');
  assert.equal(compileRule({ id: 1, action: { type: 'upgradeScheme' }, condition: { urlFilter: 'x' } }).action, 'upgradeScheme');
});

test('compileRuleSet matches host, path, regex and token rules with priorities', () => {
  const set = compileRuleSet([
    { id: 1, priority: 1, action: { type: 'block' }, condition: { urlFilter: '||ads.example^' } },
    { id: 2, priority: 3, action: { type: 'allow' }, condition: { urlFilter: '||ads.example/allowed.js' } },
    { id: 3, priority: 2, action: { type: 'block' }, condition: { urlFilter: '/promo=banner' } },
    { id: 4, priority: 2, action: { type: 'block' }, condition: { urlFilter: 'banner-script' } },
    { id: 5, priority: 2, action: { type: 'block' }, condition: { urlFilter: 'wild*card' } },
    { id: 6, priority: 2, action: { type: 'block' }, condition: { regexFilter: '^https://track\\.example/[0-9]+\\.js' } },
    { id: 7, priority: 2, action: { type: 'block' }, condition: { regexFilter: '/tracking/[a-z]+\\.gif$' } },
    { id: 8, priority: 1, action: { type: 'block' }, condition: { urlFilter: '*' } },
  ], { runtimeId: 'ext-1', extensionId: 'ext-1' });

  assert.ok(set.stats.compiled >= 7);
  assert.equal(findRule(set, 'https://cdn.ads.example/ad.js').id, 1);
  assert.equal(findRule(set, 'https://ads.example/allowed.js').id, 2);
  assert.equal(findRule(set, 'https://ads.example/allowed.js').action, 'allow');
  assert.equal(findRule(set, 'https://cdn.test/promo=banner').id, 3);
  assert.equal(findRule(set, 'https://cdn.test/banner-script').id, 4);
  assert.equal(findRule(set, 'https://cdn.test/wild-abc-card').id, 5);
  assert.equal(findRule(set, 'https://track.example/123.js').id, 6);
  assert.equal(findRule(set, 'https://track.example/abc.js').id, 8);
  assert.equal(findRule(set, 'https://cdn.test/tracking/pixel.gif').id, 7);
  assert.equal(findRule(set, 'https://clean.example/app.js').id, 8);
});

test('resource types, methods and domain conditions are enforced', () => {
  const set = compileRuleSet([
    { id: 1, priority: 1, action: { type: 'block' }, condition: { urlFilter: '||img.example^', resourceTypes: ['image', 'media'] } },
    { id: 2, priority: 1, action: { type: 'block' }, condition: { urlFilter: '||no-script.example^', excludedResourceTypes: ['script'] } },
    { id: 3, priority: 1, action: { type: 'block' }, condition: { urlFilter: '||post.example^', requestMethods: ['post'] } },
    { id: 4, priority: 1, action: { type: 'block' }, condition: { urlFilter: '||get-only.example^', excludedRequestMethods: ['GET'] } },
    { id: 5, priority: 1, action: { type: 'block' }, condition: { urlFilter: '||third.example^', domainType: 'thirdParty' } },
    { id: 6, priority: 1, action: { type: 'block' }, condition: { urlFilter: '||first.example^', domainType: 'firstParty' } },
    { id: 7, priority: 1, action: { type: 'block' }, condition: { urlFilter: '||widget.example^', initiatorDomains: ['site.example'] } },
    { id: 8, priority: 1, action: { type: 'block' }, condition: { urlFilter: '||excluded.example^', excludedInitiatorDomains: ['safe.example'] } },
    { id: 9, priority: 1, action: { type: 'block' }, condition: { urlFilter: '||safe.example^', excludedRequestDomains: ['safe.example'] } },
  ], { runtimeId: 'ext-2', extensionId: 'ext-2' });

  assert.equal(findRule(set, 'https://img.example/a.png', { resourceType: 'image' }).id, 1);
  assert.equal(findRule(set, 'https://img.example/a.js', { resourceType: 'script' }), null);
  assert.equal(findRule(set, 'https://no-script.example/a.js', { resourceType: 'script' }), null);
  assert.equal(findRule(set, 'https://no-script.example/a.css', { resourceType: 'stylesheet' }).id, 2);
  assert.equal(findRule(set, 'https://post.example/a', { method: 'POST' }).id, 3);
  assert.equal(findRule(set, 'https://post.example/a', { method: 'GET' }), null);
  assert.equal(findRule(set, 'https://get-only.example/a', { method: 'GET' }), null);
  assert.equal(findRule(set, 'https://get-only.example/a', { method: 'PUT' }).id, 4);

  assert.equal(findRule(set, 'https://third.example/a', { initiatorOrigin: 'https://other.test/' }).id, 5);
  assert.equal(findRule(set, 'https://third.example/a', { initiatorOrigin: 'https://third.example/' }), null);
  assert.equal(findRule(set, 'https://first.example/a', { initiatorOrigin: 'https://first.example/' }).id, 6);
  assert.equal(findRule(set, 'https://first.example/a', { initiatorOrigin: 'https://other.test/' }), null);

  assert.equal(findRule(set, 'https://widget.example/a', { initiatorOrigin: 'https://site.example/page' }).id, 7);
  assert.equal(findRule(set, 'https://widget.example/a', { initiatorOrigin: 'https://other.example/' }), null);
  assert.equal(findRule(set, 'https://excluded.example/a', { initiatorOrigin: 'https://safe.example/' }), null);
  assert.equal(findRule(set, 'https://excluded.example/a', { initiatorOrigin: 'https://other.example/' }).id, 8);
  assert.equal(findRule(set, 'https://safe.example/a', { initiatorOrigin: 'https://other.example/' }), null);
});

test('requestDomains rules are indexed and matching keeps domain-list semantics', () => {
  const rules = [];
  for (let i = 0; i < 40; i += 1) {
    rules.push({
      id: 100 + i,
      priority: 1,
      action: { type: 'block' },
      condition: {
        requestDomains: [`sub${i}.example`, `www.sub${i}.example`, `Mirror${i}.Example`, `www.sub${i}.example`],
        resourceTypes: ['script'],
      },
    });
  }
  const set = compileRuleSet(rules, { runtimeId: 'ext-3' });
  assert.equal(set.stats.compiled, 40);
  assert.equal(set.stats.indexedDomains, 120);
  assert.equal(findRule(set, 'https://www.sub7.example/a.js').id, 107);
  assert.equal(findRule(set, 'https://mirror7.example/a.js').id, 107);
  assert.equal(findRule(set, 'https://notsub7.example/a.js'), null);
  assert.equal(findRule(set, 'https://www.sub7.example/a.css', { resourceType: 'stylesheet' }), null);
  for (const rule of set.hostMap.values()) {
    const list = Array.isArray(rule) ? rule : [rule];
    for (const item of list) assert.equal(item.reqDomains, null);
  }
});

test('redirect, extensionPath, regexSubstitution and transform targets resolve', () => {
  const redirectRule = compileRule({
    id: 1, priority: 1, action: { type: 'redirect', redirect: { url: 'https://replacement.example/noop.js' } },
    condition: { urlFilter: 'original.js' },
  });
  assert.equal(resolveRedirect(redirectRule, ctx('https://cdn.example/original.js')), 'https://replacement.example/noop.js');

  const extRule = compileRule({
    id: 2, priority: 1, action: { type: 'redirect', redirect: { extensionPath: '/blocked.html' } },
    condition: { urlFilter: 'blocked-path' },
  });
  extRule.runtimeId = 'abcdefghijklmnopabcdefghijklmnop';
  assert.equal(resolveRedirect(extRule, ctx('https://cdn.example/blocked-path')), 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/blocked.html');

  const regexRule = compileRule({
    id: 3, priority: 1, action: { type: 'redirect', redirect: { regexSubstitution: 'https://clean.example/\\1' } },
    condition: { regexFilter: '^https://ads\\.example/(.*)' },
  });
  assert.equal(resolveRedirect(regexRule, ctx('https://ads.example/banner.js')), 'https://clean.example/banner.js');

  const transformRule = compileRule({
    id: 4, priority: 1,
    action: { type: 'redirect', redirect: { transform: { host: 'cdn.example', path: '/clean.js', queryTransform: { removeParams: ['utm_source'], addParams: [{ key: 'safe', value: '1' }] } } } },
    condition: { urlFilter: 'track.js' },
  });
  const transformed = resolveRedirect(transformRule, ctx('https://tracker.example/track.js?utm_source=ad&keep=yes'));
  assert.equal(transformed, 'https://cdn.example/clean.js?keep=yes&safe=1');

  // Same-URL redirects are ignored so onBeforeRequest cannot loop.
  const selfRule = compileRule({
    id: 5, priority: 1, action: { type: 'redirect', redirect: { transform: { query: '' } } },
    condition: { urlFilter: 'clean' },
  });
  assert.equal(resolveRedirect(selfRule, ctx('https://clean.example/a')), null);
});

test('upgradeScheme upgrades http and ws only', () => {
  const rule = compileRule({ id: 1, action: { type: 'upgradeScheme' }, condition: { urlFilter: '*' } });
  assert.equal(resolveUpgrade(rule, ctx('http://example.com/a')), 'https://example.com/a');
  assert.equal(resolveUpgrade(rule, ctx('ws://example.com/socket')), 'wss://example.com/socket');
  assert.equal(resolveUpgrade(rule, ctx('https://example.com/a')), null);
  assert.equal(resolveUpgrade(rule, ctx('wss://example.com/socket')), null);
});

test('compileRuleSetAsync matches the synchronous compiler and supports all rule kinds', async () => {
  const raw = [
    { id: 1, priority: 1, action: { type: 'block' }, condition: { urlFilter: '||sync.example^' } },
    { id: 2, priority: 2, action: { type: 'allow' }, condition: { urlFilter: '||sync.example/ok' } },
    { id: 3, priority: 1, action: { type: 'redirect', redirect: { extensionPath: 'x.html' } }, condition: { regexFilter: 'token-[0-9]+' } },
    { id: 4, priority: 1, action: { type: 'block' }, condition: { requestDomains: ['many.example'], urlFilter: '/ad' } },
    { id: 5, priority: 1, action: { type: 'block' }, condition: { urlFilter: 'invisible-token' } },
    { id: 6, priority: 1, action: { type: 'block' }, condition: { urlFilter: 'promo=1' } },
    { id: 7, priority: 1, action: { type: 'block' }, condition: { regexFilter: '/pixel-[0-9]+\\.gif$' } },
  ];
  const sync = compileRuleSet(raw, { runtimeId: 'ext-4' });
  const asyncSet = await compileRuleSetAsync(raw, { runtimeId: 'ext-4' }, { sliceMs: 2 });
  assert.equal(asyncSet.stats.compiled, sync.stats.compiled);
  assert.deepEqual(asyncSet.stats, sync.stats);
  const urls = [
    ['https://sync.example/ad.js', {}],
    ['https://sync.example/ok.js', {}],
    ['https://cdn.test/token-123', {}],
    ['https://many.example/ad', {}],
    ['https://other.example/invisible-token', {}],
    ['https://other.example/x?promo=1', {}],
    ['https://other.example/pixel-42.gif', {}],
    ['https://clean.example/a', {}],
  ];
  for (const [url, options] of urls) {
    assert.deepEqual(findRule(asyncSet, url, options)?.id ?? null, findRule(sync, url, options)?.id ?? null, url);
  }
});

test('modifyHeaders rules compile into a dedicated list and match without affecting block decisions', () => {
  const set = compileRuleSet([
    { id: 1, priority: 1, action: { type: 'modifyHeaders', responseHeaders: [{ header: 'Content-Security-Policy', operation: 'append', value: "script-src 'none'" }] }, condition: { urlFilter: '||deloplen.com^' } },
    { id: 2, priority: 208, action: { type: 'modifyHeaders', responseHeaders: [{ header: 'Content-Security-Policy', operation: 'append', value: "script-src-attr 'none'" }] }, condition: { urlFilter: '*', resourceTypes: ['main_frame'], initiatorDomains: ['site.example'], excludedRequestDomains: ['skip.example'] } },
    { id: 3, priority: 1, action: { type: 'modifyHeaders', requestHeaders: [{ header: 'X-Rattle-Test', operation: 'set', value: '1' }, { header: 'DNT', operation: 'remove' }] }, condition: { urlFilter: '*' } },
    { id: 4, priority: 1, action: { type: 'block' }, condition: { urlFilter: '||deloplen.com^' } },
  ], { runtimeId: 'ext-6' });
  assert.equal(set.stats.modify, 3);
  assert.equal(set.modifyRules.length, 3);
  // Normal block/allow matching stays untouched by header-modification rules.
  const blocked = set.match(ctx('https://deloplen.com/a.js', { resourceType: 'script' }));
  assert.equal(blocked.id, 4);
  assert.equal(blocked.action, 'block');
  // URL-filtered response rule matches its domain and resource type only.
  const c1 = ctx('https://deloplen.com/ad.js', { resourceType: 'script' });
  const r1 = set.matchModifyRules(c1, 'response');
  assert.equal(r1.length, 1);
  assert.equal(r1[0].id, 1);
  assert.equal(set.matchModifyRules(ctx('https://deloplen.com/ad.js', { resourceType: 'main_frame' }), 'response')[0].id, 1);
  assert.equal(set.matchModifyRules(ctx('https://clean.example/a.js', { resourceType: 'script' }), 'response'), null);
  // Initiator/domain/resource conditions and priority ordering are honoured.
  const c2 = ctx('https://site.example/page', { resourceType: 'main_frame', initiatorOrigin: 'https://site.example' });
  const r2 = set.matchModifyRules(c2, 'response').map((r) => r.id);
  assert.deepEqual(r2, [2]);
  const c3 = ctx('https://site.example/page', { resourceType: 'main_frame', initiatorOrigin: 'https://other.example' });
  assert.equal(set.matchModifyRules(c3, 'response'), null);
  const c4 = ctx('https://skip.example/page', { resourceType: 'main_frame', initiatorOrigin: 'https://site.example' });
  assert.equal(set.matchModifyRules(c4, 'response'), null);
  const req = set.matchModifyRules(ctx('https://clean.example/a', { resourceType: 'script' }), 'request');
  assert.equal(req.length, 1);
  assert.equal(req[0].id, 3);
  // Invalid modifyHeaders operations are rejected.
  assert.equal(compileRule({ id: 9, action: { type: 'modifyHeaders', responseHeaders: [{ header: 'X-A', operation: 'bogus', value: '1' }] }, condition: { urlFilter: '*' } }), null);
  assert.equal(compileRule({ id: 10, action: { type: 'modifyHeaders', responseHeaders: [{ header: 'X-A', operation: 'set' }] }, condition: { urlFilter: '*' } }), null);
  assert.equal(compileRule({ id: 11, action: { type: 'modifyHeaders', requestHeaders: [{ header: 'X-A', operation: 'remove' }] }, condition: { urlFilter: '*' } }).action, 'modifyHeaders');
});

test('DNR request contexts are released on completion and errors', () => {
  const listeners = {};
  const session = {
    webRequest: {
      onBeforeRequest(_filter, callback) { listeners.before = callback; },
      onCompleted(_filter, callback) { listeners.completed = callback; },
      onErrorOccurred(_filter, callback) { listeners.error = callback; },
    },
    serviceWorkers: { on() {}, getAllRunning() { return {}; } },
    registerPreloadScript() {},
  };
  const engine = new DnrEngine({});
  engine.install(session);
  assert.equal(typeof listeners.before, 'function');
  assert.equal(typeof listeners.completed, 'function');
  assert.equal(typeof listeners.error, 'function');
  const first = engine.contextForRequest({ id: 41, url: 'https://example.com/first', resourceType: 'script' });
  assert.equal(engine.contextForRequest({ id: 41, url: 'https://example.com/first', resourceType: 'script' }), first);
  assert.equal(engine.requestContexts.size, 1);
  listeners.completed({ id: 41 });
  assert.equal(engine.requestContexts.size, 0);
  engine.contextForRequest({ id: 42, url: 'https://example.com/failed', resourceType: 'script' });
  assert.equal(engine.requestContexts.size, 1);
  listeners.error({ id: 42 });
  assert.equal(engine.requestContexts.size, 0);
});

test('action precedence ranks allow above redirect and block at equal priority', () => {
  assert.ok(ACTION_RANK.allow > ACTION_RANK.block);
  assert.ok(ACTION_RANK.allowAllRequests > ACTION_RANK.block);
  const set = compileRuleSet([
    { id: 1, priority: 5, action: { type: 'block' }, condition: { urlFilter: 'tie' } },
    { id: 2, priority: 5, action: { type: 'allow' }, condition: { urlFilter: 'tie' } },
    { id: 3, priority: 6, action: { type: 'block' }, condition: { urlFilter: 'block-wins' } },
    { id: 4, priority: 5, action: { type: 'allow' }, condition: { urlFilter: 'block-wins' } },
  ], { runtimeId: 'ext-5' });
  assert.equal(findRule(set, 'https://tie.example/a').action, 'allow');
  assert.equal(findRule(set, 'https://block-wins.example/a').action, 'block');
});
