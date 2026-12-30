'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { RattleBrowserCore, TabIdPool } = require('../src/main/rattle-browser-core');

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
  const parsed = core.parseState('active=1 tabs=2 windows=1 index=1 loading=true');
  assert.equal(parsed.active, 1);
  assert.equal(parsed.tabs, 2);
  assert.equal(parsed.windows, 1);
  assert.equal(parsed.index, 1);
  assert.equal(parsed.loading, true);
});

test('RattleBrowserCore parses empty/none state', () => {
  const core = new RattleBrowserCore('nonexistent');
  const parsed = core.parseState('active=none tabs=0 windows=0 index=none loading=false');
  assert.equal(parsed.active, null);
  assert.equal(parsed.tabs, 0);
  assert.equal(parsed.windows, 0);
  assert.equal(parsed.index, null);
  assert.equal(parsed.loading, false);
});

test('RattleBrowserCore parses protocol v2 replies', () => {
  const core = new RattleBrowserCore('nonexistent');
  assert.deepEqual(core.parseCloseResult('ok|7'), { removed: true, successor: 7 });
  assert.deepEqual(core.parseCloseResult('ok|none'), { removed: true, successor: null });
  assert.deepEqual(core.parseCloseResult('missing'), { removed: false, successor: null });
  assert.deepEqual(core.parseTabList('none'), []);
  const list = core.parseTabList('3|1|2|true|false|true|false;4|0|1|false|false|false|true');
  assert.equal(list.length, 2);
  assert.equal(list[0].id, 3);
  assert.equal(list[0].canBack, true);
  assert.equal(list[1].active, true);
  assert.deepEqual(core.parseTabHistory('1\thttps://a/\thttps://b/'), { index: 1, urls: ['https://a/', 'https://b/'] });
  assert.deepEqual(core.parseTabHistory('0'), { index: 0, urls: [] });
  assert.equal(core.parseTabHistory('missing'), null);
  assert.equal(core.parseTabTitle('title:Hello | World'), 'Hello | World');
  assert.equal(core.parseTabTitle('missing'), null);
  assert.deepEqual(core.parseBookmarkList('none'), []);
  assert.deepEqual(core.parseHistoryList('none'), []);
  assert.equal(core.parseTabState('missing'), null);
  assert.equal(core.parseTabState('exists'), null);
});

// Ownership proof at the unit level: the JS tab-id pool is fed exclusively
// by the core's alloc_ids. A core that allocates from a different base
// changes every id JS can mint — JS no longer invents tab identity itself.
test('TabIdPool takes every id from the core allocator', async () => {
  const fakeCore = {
    isRunning: () => true,
    allocIds: async (n) => (fakeCore.next += n) - n,
    next: 1000000,
  };
  const pool = new TabIdPool(fakeCore);
  assert.equal(await pool.refill(3), 3);
  assert.equal(pool.alloc(), 1000000);
  assert.equal(pool.alloc(), 1000001);
  assert.equal(pool.alloc(), 1000002);
  assert.equal(pool.alloc(), null, 'exhausted pool yields null, never a JS-invented id');
  assert.equal(await pool.refill(2), 2);
  assert.equal(pool.alloc(), 1000003);
  const detached = new TabIdPool(null);
  assert.equal(detached.alloc(), null);
  assert.equal(await detached.refill(5), 0);
});

test('RattleBrowserCore runs the browser-slice binary end-to-end (protocol v2)', { skip: !HAVE_SLICE && 'browser_slice.exe has not been built' }, async () => {
  const core = new RattleBrowserCore(BROWSER_SLICE_EXE);
  core.start();
  try {
    const created = await core.createTab(1, 1, 'Tab One');
    assert.equal(created.id, 1);
    assert.equal(created.historyLen, 0);
    await core.createTab(2, 1, 'Tab Two');
    const activated = await core.activateTab(1);
    assert.equal(activated.id, 1);
    const nav1 = await core.navigate(1, 'https://example.com/');
    assert.equal(nav1.index, 0);
    assert.equal(nav1.loading, true);
    const nav2 = await core.navigate(1, 'https://example.com/a');
    assert.equal(nav2.index, 1);
    assert.equal(nav2.canBack, true);
    assert.equal(nav2.canForward, false);
    const parsed = core.parseState(await core.state());
    assert.equal(parsed.active, 1);
    assert.equal(parsed.tabs, 2);
    assert.equal(parsed.windows, 1);
    assert.equal(parsed.index, 1);
    assert.equal(parsed.loading, true);
    const finished = await core.finishLoad(1);
    assert.equal(finished.loading, false);
    assert.equal(core.parseState(await core.state()).loading, false);
    const afterBack = await core.goBack();
    assert.equal(afterBack.index, 0);
    assert.equal(core.parseState(await core.state()).index, 0);
    const afterForward = await core.goForward();
    assert.equal(afterForward.index, 1);
    assert.equal(core.parseState(await core.state()).index, 1);
  } finally {
    await core.quit();
  }
});

test('RattleBrowserCore allocates unique monotonic ids through the binary', { skip: !HAVE_SLICE && 'browser_slice.exe has not been built' }, async () => {
  const core = new RattleBrowserCore(BROWSER_SLICE_EXE);
  core.start();
  try {
    const pool = new TabIdPool(core);
    assert.equal(await pool.refill(3), 3);
    assert.equal(pool.alloc(), 1);
    assert.equal(pool.alloc(), 2);
    assert.equal(await pool.refill(2), 2);
    assert.equal(pool.alloc(), 3);
    assert.equal(pool.alloc(), 4);
    assert.equal(pool.alloc(), 5);
    assert.equal(await core.allocIds(0), 6, 'alloc_ids(0) peeks without consuming');
  } finally {
    await core.quit();
  }
});

test('RattleBrowserCore close chooses the successor in the core', { skip: !HAVE_SLICE && 'browser_slice.exe has not been built' }, async () => {
  const core = new RattleBrowserCore(BROWSER_SLICE_EXE);
  core.start();
  try {
    await core.createTab(1, 1, 'One');
    await core.createTab(2, 1, 'Two');
    await core.createTab(3, 1, 'Three');
    await core.activateTab(1);
    let parsed = core.parseState(await core.state());
    assert.equal(parsed.tabs, 3);
    assert.equal(parsed.active, 1);
    // Closing the active tab: the core names the next tab as successor and
    // has already made it the active one.
    const closed = await core.closeTab(1);
    assert.deepEqual(closed, { removed: true, successor: 2 });
    parsed = core.parseState(await core.state());
    assert.equal(parsed.tabs, 2);
    assert.equal(parsed.active, 2);
    assert.equal(await core.windowActive(1), 2);
    // Closing a background tab names no successor and keeps activation.
    const background = await core.closeTab(3);
    assert.deepEqual(background, { removed: true, successor: null });
    assert.equal(core.parseState(await core.state()).active, 2);
    // Closing the last remaining (active) tab: successor none.
    const last = await core.closeTab(2);
    assert.deepEqual(last, { removed: true, successor: null });
    parsed = core.parseState(await core.state());
    assert.equal(parsed.tabs, 0);
    assert.equal(parsed.active, null);
    // Closing an unknown tab reports removed=false.
    const missing = await core.closeTab(2);
    assert.deepEqual(missing, { removed: false, successor: null });
  } finally {
    await core.quit();
  }
});

test('RattleBrowserCore close of the last tab selects the previous tab', { skip: !HAVE_SLICE && 'browser_slice.exe has not been built' }, async () => {
  const core = new RattleBrowserCore(BROWSER_SLICE_EXE);
  core.start();
  try {
    await core.createTab(1, 1, 'One');
    await core.createTab(2, 1, 'Two');
    await core.activateTab(2);
    const closed = await core.closeTab(2);
    assert.deepEqual(closed, { removed: true, successor: 1 });
    assert.equal(await core.windowActive(1), 1);
  } finally {
    await core.quit();
  }
});

test('RattleBrowserCore move_tab reorders within the window in the core', { skip: !HAVE_SLICE && 'browser_slice.exe has not been built' }, async () => {
  const core = new RattleBrowserCore(BROWSER_SLICE_EXE);
  core.start();
  try {
    await core.createTab(1, 1, 'A');
    await core.createTab(2, 1, 'B');
    await core.createTab(3, 1, 'C');
    await core.createTab(4, 2, 'D');
    const moved = await core.moveTab(3, 0);
    assert.equal(moved.id, 3);
    let list = await core.tabsInWindow(1);
    assert.deepEqual(list.map((t) => t.id), [3, 1, 2]);
    await core.moveTab(1, 2);
    list = await core.tabsInWindow(1);
    assert.deepEqual(list.map((t) => t.id), [3, 2, 1]);
    const other = await core.tabsInWindow(2);
    assert.deepEqual(other.map((t) => t.id), [4]);
    assert.equal(await core.moveTab(99, 0), null);
    assert.deepEqual(await core.tabsInWindow(99), []);
  } finally {
    await core.quit();
  }
});

test('RattleBrowserCore window registration cascades tab removal', { skip: !HAVE_SLICE && 'browser_slice.exe has not been built' }, async () => {
  const core = new RattleBrowserCore(BROWSER_SLICE_EXE);
  core.start();
  try {
    assert.equal(await core.windowNew(1), 'ok');
    assert.equal(await core.windowNew(1), 'exists');
    await core.createTab(1, 1, 'A');
    await core.createTab(2, 2, 'B');
    await core.activateTab(1);
    assert.equal(await core.windowClose(1), 'ok');
    assert.equal(await core.tabStateParsed(1), null, 'window_close drops its tabs');
    assert.ok(await core.tabStateParsed(2), 'other window unaffected');
    assert.equal(core.parseState(await core.state()).windows, 1, 'window 2 auto-registered by create_tab; window 1 gone');
    assert.equal(await core.windowClose(1), 'missing');
  } finally {
    await core.quit();
  }
});

test('RattleBrowserCore tab history and titles round-trip', { skip: !HAVE_SLICE && 'browser_slice.exe has not been built' }, async () => {
  const core = new RattleBrowserCore(BROWSER_SLICE_EXE);
  core.start();
  try {
    await core.createTab(1, 1, 'A');
    await core.navigate(1, 'https://example.com/old');
    const replaced = await core.replaceUrl(1, 'https://example.com/new');
    assert.equal(replaced.historyLen, 1);
    await core.navigate(1, 'https://example.com/b');
    const history = await core.tabHistory(1);
    assert.equal(history.index, 1);
    assert.deepEqual(history.urls, ['https://example.com/new', 'https://example.com/b']);
    await core.goBack(1);
    const afterBack = await core.tabHistory(1);
    assert.equal(afterBack.index, 0);
    const titled = await core.setTitle(1, 'Hello | World');
    assert.equal(titled.id, 1);
    assert.equal(await core.tabTitle(1), 'Hello | World');
    assert.equal(await core.tabHistory(99), null);
    assert.equal(await core.tabTitle(99), null);
    assert.equal(await core.setTitle(99, 'X'), null);
  } finally {
    await core.quit();
  }
});

test('RattleBrowserCore seedTabHistory restores a whole stack', { skip: !HAVE_SLICE && 'browser_slice.exe has not been built' }, async () => {
  const core = new RattleBrowserCore(BROWSER_SLICE_EXE);
  core.start();
  try {
    await core.createTab(1, 1, 'A');
    const seeded = await core.seedTabHistory(1, ['https://example.com/', 'https://example.com/a', 'https://example.com/b'], 1);
    assert.equal(seeded.historyLen, 3);
    assert.equal(seeded.index, 1);
    assert.equal(seeded.canBack, true);
    assert.equal(seeded.canForward, true);
    assert.equal(seeded.loading, false);
    const history = await core.tabHistory(1);
    assert.deepEqual(history.urls, ['https://example.com/', 'https://example.com/a', 'https://example.com/b']);
    assert.equal(await core.seedTabHistory(99, ['https://example.com/'], 0), null);
  } finally {
    await core.quit();
  }
});

test('RattleBrowserCore bookmarks round-trip through the binary', { skip: !HAVE_SLICE && 'browser_slice.exe has not been built' }, async () => {
  const core = new RattleBrowserCore(BROWSER_SLICE_EXE);
  core.start();
  try {
    // Empty collections reply "none" (never an empty line, which would
    // desynchronize the FIFO reply stream).
    assert.deepEqual(core.parseBookmarkList(await core.bookmarkList()), []);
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

test('RattleBrowserCore reports per-tab navigation state', { skip: !HAVE_SLICE && 'browser_slice.exe has not been built' }, async () => {
  const core = new RattleBrowserCore(BROWSER_SLICE_EXE);
  core.start();
  try {
    await core.createTab(1, 1, 'Tab One');
    await core.createTab(2, 1, 'Tab Two');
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
    await core.goBack(1);
    nav = core.parseTabState(await core.tabState(1));
    assert.equal(nav.index, 0);
    assert.equal(nav.canBack, false);
    assert.equal(nav.canForward, true);
    // A background tab's back/forward must not touch the active tab.
    const tab2Nav = core.parseTabState(await core.tabState(2));
    assert.ok(tab2Nav, 'background tab reports state');
    await core.goForward(2);
    const tab2After = core.parseTabState(await core.tabState(2));
    assert.equal(tab2After.index, 0, 'background tab forward is a no-op');
    const tab1After = core.parseTabState(await core.tabState(1));
    assert.equal(tab1After.index, 0, 'active tab untouched by background go_forward');
    assert.notEqual(tab1After.loading, undefined, 'active tab loading flag readable');
    // Per-tab go_forward on tab 1 works (index 0 -> 1).
    await core.goForward(1);
    const tab1Fwd = core.parseTabState(await core.tabState(1));
    assert.equal(tab1Fwd.index, 1, 'per-tab go_forward on tab 1');
    // A tab that does not exist reports missing for tab_state and go_back.
    nav = core.parseTabState(await core.tabState(99));
    assert.equal(nav, null);
    assert.equal(await core.goBack(99), null);
  } finally {
    await core.quit();
  }
});

test('RattleBrowserCore history round-trip through the binary', { skip: !HAVE_SLICE && 'browser_slice.exe has not been built' }, async () => {
  const core = new RattleBrowserCore(BROWSER_SLICE_EXE);
  core.start();
  try {
    assert.deepEqual(core.parseHistoryList(await core.historyList()), []);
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

test('RattleBrowserCore history seed/remove/rename through the binary', { skip: !HAVE_SLICE && 'browser_slice.exe has not been built' }, async () => {
  const core = new RattleBrowserCore(BROWSER_SLICE_EXE);
  core.start();
  try {
    await core.seedHistory('https://example.com/', 'Example', 7);
    assert.equal(Number(await core.historyVisits('https://example.com/')), 7, 'seed restores exact visit counts');
    await core.seedHistory('https://example.com/', 'Renamed', 3);
    assert.equal(Number(await core.historyVisits('https://example.com/')), 3, 're-seed overwrites, never increments');
    assert.equal(await core.renameHistory('https://example.com/', 'Final'), 'ok');
    let parsed = core.parseHistoryList(await core.historyList());
    assert.equal(parsed[0].title, 'Final');
    assert.equal(parsed[0].visits, 3, 'rename does not count as a visit');
    assert.equal(await core.renameHistory('https://nope.example/', 'X'), 'missing');
    assert.equal(await core.removeHistory('https://example.com/'), 'ok');
    assert.equal(await core.removeHistory('https://example.com/'), 'missing');
    assert.equal(await core.hasHistory('https://example.com/'), 'false');
  } finally {
    await core.quit();
  }
});
