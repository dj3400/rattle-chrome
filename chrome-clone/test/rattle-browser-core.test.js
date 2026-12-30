'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { RattleBrowserCore } = require('../src/main/rattle-browser-core');

// Prefer the committed Rattle-compiled binary (present in fresh checkouts);
// fall back to the local build.
const CANDIDATES = [
  path.resolve(__dirname, '..', '..', 'browser-slice', 'bin', 'browser_slice.exe'),
  path.resolve(__dirname, '..', '..', 'browser-slice', 'target', 'debug', 'browser_slice.exe'),
];
const BROWSER_SLICE_EXE = CANDIDATES.find((candidate) => fs.existsSync(candidate)) || CANDIDATES[0];
const HAVE_SLICE = fs.existsSync(BROWSER_SLICE_EXE);

test('RattleBrowserCore parses state strings', () => {
  const core = new RattleBrowserCore('nonexistent');
  const parsed = core.parseState('active=1 tabs=2 index=1 loading=true');
  assert.equal(parsed.active, 1);
  assert.equal(parsed.tabs, 2);
  assert.equal(parsed.index, 1);
  assert.equal(parsed.loading, true);
});

test('RattleBrowserCore parses empty/none state', () => {
  const core = new RattleBrowserCore('nonexistent');
  const parsed = core.parseState('active=none tabs=0 index=none loading=false');
  assert.equal(parsed.active, null);
  assert.equal(parsed.tabs, 0);
  assert.equal(parsed.index, null);
  assert.equal(parsed.loading, false);
});

test('RattleBrowserCore runs the browser-slice binary end-to-end', { skip: !HAVE_SLICE && 'browser_slice.exe has not been built' }, async () => {
  const core = new RattleBrowserCore(BROWSER_SLICE_EXE);
  core.start();
  try {
    await core.createTab(1, 'Tab One');
    await core.createTab(2, 'Tab Two');
    await core.activateTab(1);
    await core.navigate(1, 'https://example.com/');
    await core.navigate(1, 'https://example.com/a');
    const state = await core.state();
    const parsed = core.parseState(state);
    assert.equal(parsed.active, 1);
    assert.equal(parsed.tabs, 2);
    assert.equal(parsed.index, 1);
    assert.equal(parsed.loading, true);
    await core.finishLoad(1);
    const afterFinish = await core.state();
    assert.equal(core.parseState(afterFinish).loading, false);
    await core.goBack();
    const afterBack = await core.state();
    assert.equal(core.parseState(afterBack).index, 0);
    await core.goForward();
    const afterForward = await core.state();
    assert.equal(core.parseState(afterForward).index, 1);
  } finally {
    await core.quit();
  }
});

test('RattleBrowserCore bookmarks round-trip through the binary', { skip: !HAVE_SLICE && 'browser_slice.exe has not been built' }, async () => {
  const core = new RattleBrowserCore(BROWSER_SLICE_EXE);
  core.start();
  try {
    const first = await core.addBookmark('https://example.com/', 'Example');
    assert.equal(first, 'ok');
    // Duplicate add is a no-op, reported as "exists".
    const second = await core.addBookmark('https://example.com/', 'Example Again');
    assert.equal(second, 'exists');
    const has = await core.hasBookmark('https://example.com/');
    assert.equal(has, 'true');
    const count = await core.bookmarkCount();
    assert.equal(Number(count), 1);
    const list = await core.bookmarkList();
    const parsed = core.parseBookmarkList(list);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].url, 'https://example.com/');
    assert.equal(parsed[0].title, 'Example');
    const removed = await core.removeBookmark('https://example.com/');
    assert.equal(removed, 'ok');
    const missing = await core.removeBookmark('https://example.com/');
    assert.equal(missing, 'missing');
    const after = await core.hasBookmark('https://example.com/');
    assert.equal(after, 'false');
    const countAfter = await core.bookmarkCount();
    assert.equal(Number(countAfter), 0);
  } finally {
    await core.quit();
  }
});

test('RattleBrowserCore closes tabs through the binary', { skip: !HAVE_SLICE && 'browser_slice.exe has not been built' }, async () => {
  const core = new RattleBrowserCore(BROWSER_SLICE_EXE);
  core.start();
  try {
    await core.createTab(1, 'Tab One');
    await core.createTab(2, 'Tab Two');
    await core.activateTab(1);
    let parsed = core.parseState(await core.state());
    assert.equal(parsed.tabs, 2);
    assert.equal(parsed.active, 1);
    const removed = await core.closeTab(1);
    assert.equal(removed, 'ok');
    // The mirror cleared the active tab when it was removed.
    parsed = core.parseState(await core.state());
    assert.equal(parsed.tabs, 1);
    assert.equal(parsed.active, null);
    // Closing an unknown tab reports "missing".
    const missing = await core.closeTab(1);
    assert.equal(missing, 'missing');
    // The remaining tab can still be activated.
    await core.activateTab(2);
    parsed = core.parseState(await core.state());
    assert.equal(parsed.active, 2);
  } finally {
    await core.quit();
  }
});

test('RattleBrowserCore reports per-tab navigation state', { skip: !HAVE_SLICE && 'browser_slice.exe has not been built' }, async () => {
  const core = new RattleBrowserCore(BROWSER_SLICE_EXE);
  core.start();
  try {
    await core.createTab(1, 'Tab One');
    await core.createTab(2, 'Tab Two');
    await core.activateTab(1);
    await core.navigate(1, 'https://example.com/');
    await core.navigate(1, 'https://example.com/a');
    await core.finishLoad(1);
    let nav = core.parseTabState(await core.tabState(1));
    assert.equal(nav.id, 1);
    assert.equal(nav.index, 1);
    assert.equal(nav.historyLen, 2);
    assert.equal(nav.canBack, true);
    assert.equal(nav.canForward, false);
    assert.equal(nav.loading, false);
    await core.goBack();
    nav = core.parseTabState(await core.tabState(1));
    assert.equal(nav.index, 0);
    assert.equal(nav.canBack, false);
    assert.equal(nav.canForward, true);
    // A tab that does not exist reports "missing".
    nav = core.parseTabState(await core.tabState(99));
    assert.equal(nav, null);
  } finally {
    await core.quit();
  }
});

test('RattleBrowserCore history round-trip through the binary', { skip: !HAVE_SLICE && 'browser_slice.exe has not been built' }, async () => {
  const core = new RattleBrowserCore(BROWSER_SLICE_EXE);
  core.start();
  try {
    const first = await core.recordHistory('https://example.com/', 'Example');
    assert.equal(first, 'ok');
    // Re-visit is deduped and reported as "seen".
    const second = await core.recordHistory('https://example.com/', 'Example Updated');
    assert.equal(second, 'seen');
    await core.recordHistory('https://example.com/b', 'B');
    const has = await core.hasHistory('https://example.com/');
    assert.equal(has, 'true');
    const visits = await core.historyVisits('https://example.com/');
    assert.equal(Number(visits), 2);
    const count = await core.historyCount();
    assert.equal(Number(count), 2);
    const list = await core.historyList();
    const parsed = core.parseHistoryList(list);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].url, 'https://example.com/');
    assert.equal(parsed[0].title, 'Example Updated');
    assert.equal(parsed[0].visits, 2);
    assert.equal(parsed[1].url, 'https://example.com/b');
    assert.equal(parsed[1].visits, 1);
    const cleared = await core.clearHistory();
    assert.equal(cleared, 'ok');
    const countAfter = await core.historyCount();
    assert.equal(Number(countAfter), 0);
  } finally {
    await core.quit();
  }
});
