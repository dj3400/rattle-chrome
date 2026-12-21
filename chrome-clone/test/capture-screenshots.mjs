// Captures polished, OS-composited screenshots of the real Electron app for the docs.
// Usage: node test/capture-screenshots.mjs

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Cdp, getTargets, findTarget, waitFor, delay } from './cdp-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(__dirname, '..');
const ROOT_DIR = path.resolve(APP_DIR, '..');
const DOCS_SHOTS = path.join(ROOT_DIR, 'docs', 'screenshots');
const ELECTRON = path.join(APP_DIR, 'node_modules', 'electron', 'dist', 'electron.exe');
const PROFILE_DIR = path.join(APP_DIR, 'test', '.capture-profile');
const HELPER = path.join(__dirname, 'capture-window.ps1');

const isShell = (t) => t.type === 'page' && /\/src\/renderer\/index\.html$/.test(t.url);
const isFind = (t) => t.type === 'page' && /\/src\/renderer\/find\.html$/.test(t.url);
const isTab = (t) => t.type === 'page' && !isShell(t) && !isFind(t);

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

function startArticleSite() {
  const body = `<!doctype html><html><head><meta charset="utf-8"><title>Chrome 159 UI Reverse-Engineering Notes</title>
  <style>
    body{font-family:'Segoe UI',Arial,sans-serif;margin:0;background:#ffffff;color:#202124}
    header{border-bottom:1px solid #e8eaed;padding:18px 48px;display:flex;align-items:center;gap:12px;font-weight:600;font-size:18px}
    main{max-width:820px;margin:0 auto;padding:38px 32px 120px}
    h1{font-size:34px;line-height:42px;margin:0 0 10px;font-weight:650;letter-spacing:-0.4px}
    .meta{color:#5f6368;font-size:13px;margin-bottom:28px}
    h2{font-size:21px;margin:28px 0 10px}
    p{font-size:16px;line-height:27px;color:#3c4043;margin:0 0 14px}
    code{background:#f1f3f4;border-radius:4px;padding:1px 5px;font-family:Consolas,monospace;font-size:14px}
    aside{background:#f8f9fa;border-left:3px solid #1a73e8;padding:12px 16px;margin:22px 0;color:#3c4043;font-size:15px;line-height:24px}
  </style></head><body>
  <header><span style="width:22px;height:22px;border-radius:50%;background:#1a73e8;display:inline-block"></span> Field Notes</header>
  <main>
    <h1 id="articleTitle">Reverse-engineering Chrome 159&rsquo;s browser UI</h1>
    <div class="meta">Local demo page &middot; 6 min read &middot; Used to exercise find-in-page</div>
    <p>Chrome&rsquo;s top chrome is built from three horizontal bands: the tab strip, the toolbar with the omnibox, and the optional bookmarks bar. In Chrome 159 on Windows 11 the light tab strip uses <code>#d3e3fd</code>, the toolbar is white, and the dark toolbar is <code>#3c3c3c</code>.</p>
    <h2>Measuring the tab strip</h2>
    <p>Each tab is 240 pixels wide and 34 pixels tall, with 9 pixel rounded top corners. The active tab is filled with the toolbar colour and seamless with the toolbar below it, while inactive tabs are transparent over the tab strip. The close button only appears on the active or hovered tab.</p>
    <h2>The omnibox</h2>
    <p>The address bar is 36 pixels tall and sits in a 46 pixel toolbar. When focused it grows a two pixel border: <code>#0b57d0</code> in light mode and <code>#a8c7fa</code> in dark mode. Chrome resolves omnibox text into either a URL or a Google search.</p>
    <aside>This page is served from a tiny local HTTP server while the screenshot script runs. It never touches the public internet, and every occurrence of Chrome in this article is a find-in-page match.</aside>
    <h2>New Tab page</h2>
    <p>The New Tab page centres a 270 by 92 pixel Google logo above a 758 by 46 pixel search field. Two shortcut tiles and an Add shortcut tile sit below it, and the Customize Chrome chip is pinned to the bottom-right corner.</p>
    <p>Chrome keeps its browser chrome in a separate layer from page content. That separation is what makes it possible to inspect tab strip geometry, colours and typography independently of whatever page is loaded.</p>
  </main></body></html>`;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(body);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

function attach(cdp, label) {
  cdp.on('Runtime.exceptionThrown', (p) => console.log(`  [exception ${label}]`, p.exceptionDetails.exception?.description || p.exceptionDetails.text));
}

async function connect(target, label = target.url) {
  const cdp = await Cdp.connect(target.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  attach(cdp, label);
  return cdp;
}

const KEY = { l: ['l', 'KeyL', 76], h: ['h', 'KeyH', 72], o: ['o', 'KeyO', 79], j: ['j', 'KeyJ', 74], f: ['f', 'KeyF', 70], t: ['t', 'KeyT', 84] };

async function chord(cdp, name, { ctrl = false, shift = false } = {}) {
  const [key, code, vk] = KEY[name];
  const base = { key, code, modifiers: (ctrl ? 2 : 0) | (shift ? 8 : 0), windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

const tabTarget = (port, predicate, label) => findTarget(port, (t) => isTab(t) && predicate(t), { label });

async function main() {
  fs.mkdirSync(DOCS_SHOTS, { recursive: true });
  fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const now = Date.now();
  const history = [
    ['Chrome Releases', 'https://chromereleases.googleblog.com/', 40, 3],
    ['Google Chrome - Download', 'https://www.google.com/chrome/', 95, 1],
    ['GitHub - anthropics/rattle', 'https://github.com/anthropics/rattle', 240, 4],
    ['MDN Web Docs', 'https://developer.mozilla.org/en-US/', 600, 2],
    ['Electron', 'https://www.electronjs.org/', 780, 1],
    ['Hacker News', 'https://news.ycombinator.com/', 1900, 5],
    ['Rust Programming Language', 'https://www.rust-lang.org/', 2700, 2],
    ['Wikipedia', 'https://www.wikipedia.org/', 2900, 1],
  ].map(([title, url, minutesAgo, visitCount], index) => ({
    id: `h${index + 1}`, title, url, visitCount, lastVisitTime: now - minutesAgo * 60 * 1000,
  }));
  const bookmarks = [
    ['GitHub', 'https://github.com/', 1],
    ['MDN Web Docs', 'https://developer.mozilla.org/', 2],
    ['Hacker News', 'https://news.ycombinator.com/', 3],
    ['Rust Programming Language', 'https://www.rust-lang.org/', 4],
    ['Wikipedia', 'https://www.wikipedia.org/', 5],
  ].map(([title, url, d]) => ({ id: `b${d}`, title, url, dateAdded: now - d * 3600 * 1000 }));
  const downloads = [
    { id: 'd1', filename: 'rattle-browser-core.exe', url: 'https://downloads.example.com/rattle-browser-core.exe', path: path.join(PROFILE_DIR, 'Downloads', 'rattle-browser-core.exe'), state: 'completed', totalBytes: 140288, receivedBytes: 140288, startTime: now - 5400 * 1000, endTime: now - 5394 * 1000, paused: false },
    { id: 'd2', filename: 'Chrome-UI-notes.pdf', url: 'https://downloads.example.com/Chrome-UI-notes.pdf', path: path.join(PROFILE_DIR, 'Downloads', 'Chrome-UI-notes.pdf'), state: 'completed', totalBytes: 486132, receivedBytes: 486132, startTime: now - 3600 * 1000, endTime: now - 3598 * 1000, paused: false },
  ];
  fs.writeFileSync(path.join(PROFILE_DIR, 'profile.json'), JSON.stringify({
    version: 1,
    settings: { theme: 'dark', bookmarksBar: true, homepage: 'chrome://newtab/', searchEngine: 'google', startup: 'newtab', restoreTabs: false, confirmToQuit: false, downloadDirectory: '' },
    bookmarks, history, downloads, extensions: [],
    shortcuts: [{ title: 'Web Store', url: 'https://chromewebstore.google.com/' }],
    session: { tabs: [], activeIndex: 0, closed: [] },
  }, null, 2));
  fs.writeFileSync(path.join(PROFILE_DIR, 'threat-list.json'), JSON.stringify({
    updatedAt: Date.now(),
    source: 'capture-seed',
    urls: ['http://phishing.example/'],
  }));

  const { server, port: sitePort } = await startArticleSite();
  const cdpPort = await freePort();
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  env.RATTLE_DISABLE_THREAT_FEED = '1';
  env.RATTLE_CHROME_DATA_DIR = path.join(APP_DIR, 'test', '.capture-no-chrome');
  const child = spawn(ELECTRON, [APP_DIR, `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${PROFILE_DIR}`, '--no-session-restore'], { env, stdio: 'ignore', windowsHide: false });
  let exited = false;
  child.on('exit', () => { exited = true; });
  const connections = [];
  const track = (cdp) => { connections.push(cdp); return cdp; };
  let currentOut = '';
  let activeShell = null;

  async function captureTarget(target, label) {
    if (!target) return null;
    const cdp = await connect(target, label);
    try {
      const res = await cdp.send('Page.captureScreenshot', { format: 'png' });
      return `data:image/png;base64,${res.data}`;
    } finally {
      try { cdp.close(); } catch { /* ignore */ }
    }
  }

  async function captureActiveTab() {
    const active = await activeShell.evaluate(`(() => {
      const node = document.querySelector('.tab.active');
      return node ? { url: node.dataset.url || '', title: node.querySelector('.tab-title')?.textContent || '' } : null;
    })()`);
    const targets = await getTargets(cdpPort);
    const target = (active && targets.find((t) => isTab(t) && t.url === active.url))
      || (active && targets.find((t) => isTab(t) && t.title === active.title));
    return captureTarget(target, 'shot-tab');
  }

  async function captureFind() {
    const targets = await getTargets(cdpPort);
    const target = targets.find((t) => isFind(t));
    return captureTarget(target, 'shot-find');
  }

  async function shot(name, options = {}) {
    await delay(450);
    // Build the composite in the shell renderer: hide the native tab view with
    // the app's own overlay mechanism, then show a CDP screenshot of the active
    // tab under the browser chrome. This is deterministic even when the window
    // is occluded and captures popups/menus above the page correctly.
    const hadOverlay = await activeShell.evaluate(`(() => { const img = document.querySelector('#contentSnapshot'); return Boolean(img && !img.hidden && img.src); })()`);
    const originalSrc = hadOverlay
      ? await activeShell.evaluate(`document.querySelector('#contentSnapshot').src`)
      : null;
    if (hadOverlay) {
      // Menu/popup overlay has detached the native view; re-attach it briefly
      // so CDP can capture the live page, then restore the overlay.
      await activeShell.evaluate(`(async () => { await window.browserAPI.setOverlay(false); return true; })()`);
    }
    const tabShot = await captureActiveTab();
    const findShot = options.find ? await captureFind() : null;
    if (hadOverlay) {
      await activeShell.evaluate(`(async () => { await window.browserAPI.setOverlay(true); return true; })()`);
    } else {
      await activeShell.evaluate(`(async () => { await window.browserAPI.setOverlay(true); return true; })()`);
    }
    if (tabShot) {
      await activeShell.evaluate(`(async (src) => {
        const img = document.querySelector('#contentSnapshot');
        const bar = document.querySelector('#bookmarksBar');
        if (!img) return false;
        img.style.top = (bar && !bar.hidden ? 120 : 86) + 'px';
        img.src = src;
        img.hidden = false;
        try { await img.decode(); } catch { /* ignore */ }
        return true;
      })(${JSON.stringify(tabShot)})`);
    }
    if (findShot) {
      const findBox = await activeShell.evaluate(`(() => {
        const bar = document.querySelector('#bookmarksBar');
        const top = (bar && !bar.hidden ? 120 : 86) + 8;
        return { left: Math.max(8, innerWidth - 390 - 12), top, width: 390, height: 56 };
      })()`);
      await activeShell.evaluate(`(async (src, box) => {
        const old = document.querySelector('#captureFindOverlay');
        if (old) old.remove();
        const img = document.createElement('img');
        img.id = 'captureFindOverlay';
        img.src = src;
        img.style.cssText = 'position:absolute;z-index:50;pointer-events:none;left:' + box.left + 'px;top:' + box.top + 'px;width:' + box.width + 'px;height:' + box.height + 'px';
        document.body.appendChild(img);
        try { await img.decode(); } catch { /* ignore */ }
        return true;
      })(${JSON.stringify(findShot)}, ${JSON.stringify(findBox)})`);
    }
    await activeShell.evaluate(`(async () => {
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
      return true;
    })()`);
    await delay(180);
    try {
      const result = await activeShell.send('Page.captureScreenshot', { format: 'png' });
      currentOut = path.join(DOCS_SHOTS, name);
      fs.writeFileSync(currentOut, Buffer.from(result.data, 'base64'));
      console.log(`  ${name}: captured -> ${currentOut}`);
    } finally {
      await activeShell.evaluate(`(() => { const img = document.querySelector('#captureFindOverlay'); if (img) img.remove(); return true; })()`).catch(() => {});
      if (!hadOverlay) {
        await activeShell.evaluate(`(async () => {
          const img = document.querySelector('#contentSnapshot');
          if (img) { img.hidden = true; img.removeAttribute('src'); }
          await window.browserAPI.setOverlay(false);
          return true;
        })()`).catch(() => {});
        await delay(120);
      } else if (originalSrc) {
        await activeShell.evaluate(`(async (src) => {
          const img = document.querySelector('#contentSnapshot');
          if (img) { img.src = src; }
          return true;
        })(${JSON.stringify(originalSrc)})`).catch(() => {});
        await delay(100);
      }
    }
  }

  async function typeOmnibox(shell, text) {
    await shell.evaluate(`(() => { const i = document.querySelector('#omniboxInput'); i.focus(); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  }
  async function enterOmnibox(shell) {
    await shell.evaluate(`(() => { document.querySelector('#omniboxInput').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true })); return true; })()`);
  }
  async function focusOmniboxFrom(shell, tabCdp) {
    await chord(tabCdp, 'l', { ctrl: true });
    await waitFor(async () => (await shell.evaluate(`document.activeElement?.id === 'omniboxInput' && document.querySelector('#omnibox').classList.contains('focused') && document.hasFocus()`)) === true, { label: 'omnibox focus', timeout: 6000 });
  }

  try {
    console.log('Launching capture session...');
    const shellTarget = await findTarget(cdpPort, isShell, { label: 'shell', timeout: 20000 });
    const shell = track(await connect(shellTarget, 'shell'));
    activeShell = shell;
    await waitFor(async () => (await shell.evaluate(`document.querySelectorAll('.tab').length`)) === 1, { label: 'first tab' });
    const ntp0Target = await tabTarget(cdpPort, (t) => t.url === 'rattle://newtab/', 'initial NTP');
    const ntp0 = track(await connect(ntp0Target, 'ntp0'));
    await waitFor(async () => (await ntp0.evaluate(`document.querySelectorAll('.ntp-shortcut').length`)) >= 2, { label: 'NTP ready' });
    await waitFor(async () => (await shell.evaluate(`document.activeElement?.id === 'omniboxInput'`)) === true, { label: 'NTP omnibox focus', timeout: 4000 });
    await shot('01-newtab-dark.png');

    await chord(ntp0, 'h', { ctrl: true });
    let historyTarget = await tabTarget(cdpPort, (t) => t.url.startsWith('rattle://history'), 'history');
    const historyCdp = track(await connect(historyTarget, 'history'));
    await waitFor(async () => (await historyCdp.evaluate(`document.querySelectorAll('.row-title').length`)) >= 5, { label: 'history rows' });
    await shot('02-history-dark.png');

    await chord(historyCdp, 'o', { ctrl: true, shift: true });
    const bookmarksTarget = await tabTarget(cdpPort, (t) => t.url.startsWith('rattle://bookmarks'), 'bookmarks');
    const bookmarksCdp = track(await connect(bookmarksTarget, 'bookmarks'));
    await waitFor(async () => (await bookmarksCdp.evaluate(`document.querySelectorAll('.row-title').length`)) >= 4, { label: 'bookmark rows' });
    await shot('03-bookmarks-dark.png');

    await chord(bookmarksCdp, 'j', { ctrl: true });
    const downloadsTarget = await tabTarget(cdpPort, (t) => t.url.startsWith('rattle://downloads'), 'downloads');
    const downloadsCdp = track(await connect(downloadsTarget, 'downloads'));
    await waitFor(async () => (await downloadsCdp.evaluate(`document.body.innerText.includes('rattle-browser-core.exe')`)) === true, { label: 'downloads rows' });
    await shot('04-downloads-dark.png');

    await focusOmniboxFrom(shell, downloadsCdp);
    await typeOmnibox(shell, 'chrome://settings/');
    await enterOmnibox(shell);
    const settingsTarget = await tabTarget(cdpPort, (t) => t.url.startsWith('rattle://settings'), 'settings');
    const settingsCdp = track(await connect(settingsTarget, 'settings'));
    await waitFor(async () => (await settingsCdp.evaluate(`document.querySelectorAll('.theme-card').length === 3 && document.querySelectorAll('.theme-card.selected').length === 1`)) === true, { label: 'settings ready' });
    await shot('05-settings-dark.png');

    await settingsCdp.evaluate(`document.querySelector('.theme-card[data-theme-value="light"]').click()`);
    await waitFor(async () => (await shell.evaluate(`document.documentElement.dataset.theme`)) === 'light', { label: 'light theme' });
    await waitFor(async () => (await settingsCdp.evaluate(`document.documentElement.dataset.theme`)) === 'light', { label: 'settings light' });
    await shot('06-settings-light.png');

    await shell.evaluate(`document.querySelector('#newTabBtn').click()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelectorAll('.tab').length`)) === 2, { label: 'second tab' });
    const ntpLightTarget = await tabTarget(cdpPort, (t) => t.url === 'rattle://newtab/' && t.id !== ntp0Target.id, 'light NTP');
    const ntpLight = track(await connect(ntpLightTarget, 'ntpLight'));
    await waitFor(async () => (await ntpLight.evaluate(`document.querySelectorAll('.ntp-shortcut').length`)) >= 2, { label: 'light NTP ready' });
    await waitFor(async () => (await shell.evaluate(`document.activeElement?.id === 'omniboxInput' && document.querySelector('#omnibox').classList.contains('focused')`)) === true, { label: 'light NTP focus', timeout: 5000 });
    await shot('07-newtab-light.png');

    await shell.evaluate(`document.querySelector('#menuBtn').click()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#menu').hidden`)) === false, { label: 'light menu open' });
    await shot('08-menu-light.png');
    await shell.evaluate(`document.querySelector('#menuBtn').click()`);
    await delay(200);

    await typeOmnibox(shell, 'chrome');
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#omniboxDropdown').hidden === false && document.querySelectorAll('.omni-row').length >= 2 && document.querySelector('.omni-row.selected .row-primary')?.textContent?.toLowerCase().includes('chrome')`)) === true, { label: 'omnibox suggestions', timeout: 9000 });
    await shot('09-omnibox-suggestions-light.png');
    await shell.evaluate(`(() => { const i = document.querySelector('#omniboxInput'); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true })); return true; })()`);
    await delay(300);

    const articleUrl = `http://127.0.0.1:${sitePort}/`;
    await ntpLight.evaluate(`(() => { const input = document.querySelector('#ntpSearchInput'); input.value = ${JSON.stringify(articleUrl)}; input.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#ntpSearchForm').requestSubmit(); return true; })()`);
    const articleTarget = await tabTarget(cdpPort, (t) => t.url === articleUrl, 'article page');
    const articleCdp = track(await connect(articleTarget, 'article'));
    await waitFor(async () => (await articleCdp.evaluate(`document.querySelector('#articleTitle')?.textContent || ''`)).includes('Reverse-engineering Chrome 159'), { label: 'article loaded' });
    await chord(articleCdp, 'f', { ctrl: true });
    const findOverlayTarget = await findTarget(cdpPort, isFind, { label: 'find overlay', timeout: 8000 });
    const findCdp = track(await connect(findOverlayTarget, 'find'));
    await waitFor(async () => (await findCdp.evaluate(`document.readyState === 'complete' && !!document.querySelector('#findInput')`)) === true, { label: 'find ready' });
    await delay(250);
    await findCdp.evaluate(`(() => { const input = document.querySelector('#findInput'); input.value = 'Chrome'; input.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await waitFor(async () => /^\d+\/[1-9]\d*$/.test(await findCdp.evaluate(`document.querySelector('#findCount').textContent`)), { label: 'find matches', timeout: 6000 });
    await shot('10-find-in-page-light.png', { find: true });
    await findCdp.evaluate(`document.querySelector('#findClose').click()`);
    await delay(250);

    // Switch back to dark via the Settings tab opened earlier.
    await shell.evaluate(`(() => { const tab = [...document.querySelectorAll('.tab')].find((node) => node.querySelector('.tab-title')?.textContent === 'Settings'); tab.click(); return true; })()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('.tab.active .tab-title')?.textContent`)) === 'Settings', { label: 'settings tab active' });
    await delay(350);
    await settingsCdp.evaluate(`document.querySelector('.theme-card[data-theme-value="dark"]').click()`);
    await waitFor(async () => (await shell.evaluate(`document.documentElement.dataset.theme`)) === 'dark', { label: 'dark theme' });
    await waitFor(async () => (await shell.evaluate(`document.activeElement?.id === 'omniboxInput'`)) === false, { label: 'omnibox idle' });
    await shell.evaluate(`document.querySelector('#menuBtn').click()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#menu').hidden`)) === false, { label: 'dark menu open' });
    await shot('11-menu-dark.png');
    await shell.evaluate(`document.querySelector('#menuBtn').click()`);
    await delay(200);

    // Error page for an unreachable local port.
    await shell.evaluate(`document.querySelector('#newTabBtn').click()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelectorAll('.tab').length`)) === 3, { label: 'error tab created' });
    await waitFor(async () => (await shell.evaluate(`document.activeElement?.id === 'omniboxInput' && document.querySelector('#omnibox').classList.contains('focused')`)) === true, { label: 'error tab omnibox focus', timeout: 5000 });
    await typeOmnibox(shell, 'http://127.0.0.1:9/');
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#omniboxDropdown').hidden`)) === false, { label: 'error URL suggestion', timeout: 5000 }).catch(() => {});
    await enterOmnibox(shell);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#omniboxDropdown').hidden && document.querySelector('#contentSnapshot').hidden`)) === true, { label: 'error navigation settled', timeout: 6000 }).catch(() => {});
    try {
      await findTarget(cdpPort, (t) => isTab(t) && t.url.startsWith('rattle://error'), { label: 'error page', timeout: 8000 });
      await delay(900);
    } catch {
      console.log('  note: error page did not appear for port 9; capturing whatever is shown');
    }
    await shot('12-error-page-dark.png');

    // Version page; by now several tabs are open, showing the multi-tab strip.
    const errorTarget = (await getTargets(cdpPort)).find((t) => isTab(t) && (t.url.startsWith('rattle://error') || t.url === 'http://127.0.0.1:9/'));
    let errorCdp = null;
    if (errorTarget) {
      errorCdp = track(await connect(errorTarget, 'error'));
      await focusOmniboxFrom(shell, errorCdp);
    }
    await typeOmnibox(shell, 'chrome://version/');
    await enterOmnibox(shell);
    const versionTarget = await tabTarget(cdpPort, (t) => t.url.startsWith('rattle://version'), 'version page');
    const versionCdp = track(await connect(versionTarget, 'version'));
    await waitFor(async () => (await versionCdp.evaluate(`document.querySelectorAll('.kv-row, .version-row, .kv').length`)) >= 1 || (await versionCdp.evaluate(`document.body.innerText.includes('Chromium')`)) === true, { label: 'version page rendered' });
    await shot('13-version-dark.png');

    // Password Manager page with one saved entry.
    await shell.evaluate(`window.browserAPI.command({ type: 'tab:new', url: 'rattle://password-manager/' }); true`);
    const pwTarget = await tabTarget(cdpPort, (t) => t.url.includes('password'), 'password manager');
    const pwCdp = track(await connect(pwTarget, 'passwords'));
    await waitFor(async () => (await pwCdp.evaluate(`document.readyState === 'complete' && (document.querySelector('#pwSummary')?.textContent || '').includes('saved password')`)) === true, { label: 'password page ready' });
    await pwCdp.evaluate(`window.chromeClone.action('passwords.add', { origin: 'https://example.com', site: 'example.com', username: 'ada@example.com', password: 'demo-password', notes: '' }).then(() => true)`);
    await waitFor(async () => (await pwCdp.evaluate(`document.querySelector('#pwList')?.textContent || ''`)).includes('ada@example.com'), { label: 'password row' });
    await shot('14-password-manager-dark.png');

    // AI Mode page.
    await shell.evaluate(`window.browserAPI.command({ type: 'tab:new', url: 'rattle://ai-mode/' }); true`);
    const aiTarget = await tabTarget(cdpPort, (t) => t.url.includes('ai-mode'), 'ai mode');
    const aiCdp = track(await connect(aiTarget, 'ai-mode'));
    await waitFor(async () => (await aiCdp.evaluate(`document.readyState === 'complete' && document.querySelector('#aiModel')?.value === 'gemini-2.5-flash'`)) === true, { label: 'ai page ready' });
    await shot('15-ai-mode-dark.png');

    // Safe Browsing warning page for a seeded threat URL.
    await shell.evaluate(`window.browserAPI.command({ type: 'tab:new', url: 'http://phishing.example/' }); true`);
    const safetyTarget = await tabTarget(cdpPort, (t) => t.url.startsWith('rattle://safe-browsing'), 'safe browsing page');
    const safetyCdp = track(await connect(safetyTarget, 'safe browsing'));
    await waitFor(async () => (await safetyCdp.evaluate(`document.querySelector('#sbUrl')?.textContent === 'http://phishing.example/'`)) === true, { label: 'safe browsing ready' });
    await shot('16-safe-browsing-dark.png');

    // Local article page with the translate bubble and permission chip.
    await shell.evaluate(`window.browserAPI.command({ type: 'tab:new', url: ${JSON.stringify(articleUrl)} }); true`);
    const article2Target = await tabTarget(cdpPort, (t) => t.url === articleUrl && t.id !== articleTarget.id, 'article for translate');
    const article2Cdp = track(await connect(article2Target, 'article translate'));
    await waitFor(async () => (await article2Cdp.evaluate(`document.querySelector('#articleTitle')?.textContent || ''`)).includes('Reverse-engineering Chrome 159'), { label: 'article 2 loaded' });
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#translateBtn').hidden === false`)) === true, { label: 'translate button shown' });
    await shell.evaluate(`document.querySelector('#translateBtn').click(); true`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#translateBubble').hidden === false`)) === true, { label: 'translate bubble shown' });
    await shot('17-translate-bubble-dark.png');
    await shell.evaluate(`document.querySelector('#translateBtn').click(); true`);
    await delay(200);
    await article2Cdp.evaluate(`Notification.requestPermission(); true`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#permissionPrompt').hidden === false`)) === true, { label: 'permission chip shown', timeout: 6000 });
    await shot('18-permission-chip-dark.png');
    await shell.evaluate(`document.querySelector('#permissionBlock').click(); true`);
    await delay(300);

    const finalTabs = await shell.evaluate(`[...document.querySelectorAll('.tab')].map((t) => t.querySelector('.tab-title')?.textContent)`);
    console.log('Final tab strip:', finalTabs.join(' | '));
    await shell.evaluate(`window.browserAPI.command({ type: 'window:exit' }); true`).catch(() => {});
    await waitFor(async () => exited, { label: 'capture app exit', timeout: 8000 });
    console.log('Done.');
  } catch (error) {
    console.error('Capture FAILED:', error.stack || error.message);
    if (currentOut) console.error('Last screenshot:', currentOut);
    process.exitCode = 1;
  } finally {
    for (const cdp of connections) cdp.close();
    if (!exited) {
      try { child.kill(); } catch { /* ignore */ }
      await delay(400);
    }
    server.close();
  }
}

main();
