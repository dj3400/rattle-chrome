'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { RattleBrowserCore } = require('../src/main/rattle-browser-core');

const BROWSER_SLICE_EXE = path.resolve(__dirname, '..', '..', 'browser-slice', 'target', 'debug', 'browser_slice.exe');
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
    await core.navigateActive('https://example.com/');
    await core.navigateActive('https://example.com/a');
    const state = await core.state();
    const parsed = core.parseState(state);
    assert.equal(parsed.active, 1);
    assert.equal(parsed.tabs, 2);
    assert.equal(parsed.index, 1);
    assert.equal(parsed.loading, true);
    await core.finishLoadActive();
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
