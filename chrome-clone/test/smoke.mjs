// End-to-end smoke test for Rattle Chrome.
//
// Launches the real Electron app against a throw-away profile, serves a tiny
// local website, drives the UI through the Chrome DevTools Protocol, and
// asserts on both the shell chrome and the rendered page contents.
//
// Usage: npm run smoke

import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Cdp, getTargets, findTarget, waitFor, delay } from './cdp-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(__dirname, '..');
const ELECTRON = path.join(APP_DIR, 'node_modules', 'electron', 'dist', 'electron.exe');
const PROFILE_DIR = path.join(APP_DIR, 'test', '.smoke-profile');
const DOWNLOAD_DIR = path.join(APP_DIR, 'test', '.smoke-downloads');
const OUTPUT_DIR = path.join(APP_DIR, 'test-output');

const pageErrors = [];
const consoleErrors = [];
let passed = 0;

function ok(name, detail = '') {
  passed += 1;
  console.log(`  ok  ${name}${detail ? ` — ${detail}` : ''}`);
}

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`Assertion failed: ${message} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  }
}

function bringWindowToFront(pid) {
  // Rattle now uses Chromium's native occlusion detection, so a test window
  // launched behind other desktop apps is legitimately throttled/hidden.
  // Bring the app window to the foreground before driving UI geometry checks.
  try {
    const script = `Add-Type 'using System;using System.Runtime.InteropServices;public class SmokeWin{[DllImport("user32.dll")]public static extern bool ShowWindow(IntPtr h,int n);[DllImport("user32.dll")]public static extern bool SetForegroundWindow(IntPtr h);[DllImport("user32.dll")]public static extern bool SetWindowPos(IntPtr h,IntPtr a,int x,int y,int cx,int cy,uint f);}'; $p=Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue; if($p -and $p.MainWindowHandle -ne [IntPtr]::Zero){$h=$p.MainWindowHandle;[SmokeWin]::ShowWindow($h,9)|Out-Null;[SmokeWin]::SetWindowPos($h,[IntPtr](-1),0,0,0,0,3)|Out-Null;[SmokeWin]::SetWindowPos($h,[IntPtr](-2),0,0,0,0,3)|Out-Null;[SmokeWin]::SetForegroundWindow($h)|Out-Null}`;
    execFileSync('powershell', ['-NoProfile', '-Command', script], { stdio: 'ignore', timeout: 4000 });
  } catch { /* best effort */ }
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function startSite() {
  const extensionEvents = [];
  const UPDATE_PAYLOAD = 'RATTLE SMOKE UPDATE PAYLOAD\n';
  const UPDATE_SHA256 = crypto.createHash('sha256').update(UPDATE_PAYLOAD).digest('hex');
  // Small audible WAV used to exercise Chrome's autoplay rules in the smoke run.
  const toneWav = (() => {
    const sampleRate = 8000;
    const samples = sampleRate * 2;
    const data = Buffer.alloc(samples * 2);
    for (let i = 0; i < samples; i += 1) {
      data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 8000), i * 2);
    }
    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + data.length, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(data.length, 40);
    return Buffer.concat([header, data]);
  })();
  const html = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
    <link rel="icon" href="/favicon.ico">
    <style>body{font-family:Segoe UI,Arial,sans-serif;margin:40px;line-height:1.5}h1{font-size:30px}
    a{color:#1a73e8}.spacer{height:1400px}</style></head><body>${body}</body></html>`;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/favicon.ico') {
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(png.length), 'Cache-Control': 'no-store' });
      res.end(png);
      return;
    }
    if (url.pathname === '/tone.wav') {
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': String(toneWav.length), 'Cache-Control': 'no-store' });
      res.end(toneWav);
      return;
    }
    if (url.pathname === '/autoplay') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html('Autoplay Smoke', `<h1 id="autoplayTitle">Autoplay policy</h1>
        <audio id="tone" preload="auto" src="/tone.wav"></audio>
        <button id="playTone" type="button">Play tone</button>
        <script>
          window.__autoplayState = 'pending';
          const tone = document.getElementById('tone');
          window.__tone = tone;
          tone.play().then(() => { window.__autoplayState = 'played'; }).catch((error) => { window.__autoplayState = 'blocked:' + error.name; });
          document.getElementById('playTone').addEventListener('click', () => {
            tone.play().then(() => { window.__autoplayState = 'played'; }).catch((error) => { window.__autoplayState = 'blocked:' + error.name; });
          });
        </script>`));
      return;
    }
    if (url.pathname === '/translate') {
      const q = url.searchParams.get('q') || '';
      const body = JSON.stringify([[[`Hola ${q}`, q, null, null, 10]], null, 'en']);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(body);
      return;
    }
    if (url.pathname === '/translate-page') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html('Translate Smoke', '<h1 id="trTitle">Hello world</h1><p id="trBody">Good morning</p>'));
      return;
    }
    if (url.pathname === '/api/perms') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html('Permissions Smoke', `<h1>Permissions</h1>
        <script>
          window.askNotify = () => Notification.requestPermission().then((result) => { window.__permResult = result; });
          window.askGeo = () => navigator.geolocation.getCurrentPosition(
            () => { window.__geoResult = 'granted'; },
            () => { window.__geoResult = 'denied'; });
        </script>`));
      return;
    }
    if (url.pathname === '/api/screenshare') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      // getDisplayMedia requires a trusted user gesture (like the autoplay
      // unlock path), so the page exposes an in-page button and the smoke
      // test clicks it via Input.dispatchMouseEvent.
      res.end(html('Screen Share Smoke', `<h1 id="shareTitle">Screen share</h1>
        <button id="askShareBtn" type="button">Share screen</button>
        <script>
          window.__shareResult = 'pending';
          document.getElementById('askShareBtn').addEventListener('click', () => {
            navigator.mediaDevices.getDisplayMedia({ video: true }).then((stream) => {
              window.__shareResult = 'granted';
              window.__shareStream = stream;
            }).catch((error) => {
              window.__shareResult = 'denied:' + (error && error.name || 'unknown');
            });
          });
        </script>`));
      return;
    }
    if (url.pathname === '/dangerous') {
      const payload = Buffer.from('rattle dangerous download payload\n', 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(payload.length),
        'Content-Disposition': 'attachment; filename="smoke-danger.exe"',
      });
      res.end(payload);
      return;
    }
    if (url.pathname === '/phishing-smoke') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html('Bypass OK', '<h1 id="bypassTitle">Bypassed warning</h1>'));
      return;
    }
    if (url.pathname === '/update-feed.json') {
      const host = req.headers.host || '127.0.0.1';
      const feed = JSON.stringify({
        version: '9.9.9',
        url: `http://${host}/rattle-update.bin`,
        sha256: UPDATE_SHA256,
        notes: 'Smoke test update.',
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(feed);
      return;
    }
    if (url.pathname === '/rattle-update.bin') {
      const payload = Buffer.from(UPDATE_PAYLOAD, 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.length) });
      res.end(payload);
      return;
    }
    if (url.pathname === '/openai/chat/completions' && req.method === 'POST') {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        let last = '';
        try {
          const parsed = JSON.parse(raw);
          const user = (parsed.messages || []).filter((item) => item.role === 'user').pop();
          last = user ? user.content : '';
        } catch { /* ignore */ }
        const answer = `Mock AI reply: ${last}`;
        const body = JSON.stringify({ choices: [{ message: { role: 'assistant', content: answer } }] });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(body);
      });
      return;
    }
    if (url.pathname === '/extension-events' && req.method === 'POST') {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        try { extensionEvents.push(JSON.parse(raw)); } catch { /* ignore malformed events */ }
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
        res.end('ok');
      });
      return;
    }
    if (url.pathname === '/dnr-page') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html('DNR Smoke', `<h1 id="dnrTitle">Declarative Net Request smoke page</h1>
        <script src="/dnr-blocked.js"></script>
        <script src="/dnr-dynamic.js"></script>
        <script src="/dnr-ok.js"></script>`));
      return;
    }
    if (url.pathname === '/dnr-blocked.js' || url.pathname === '/dnr-dynamic.js' || url.pathname === '/dnr-ok.js') {
      const flag = url.pathname === '/dnr-blocked.js' ? '__dnrBlockedLoaded'
        : url.pathname === '/dnr-dynamic.js' ? '__dnrDynamicLoaded' : '__dnrOkLoaded';
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`window.${flag} = true;`);
      return;
    }
    if (url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html('Smoke Home', `<h1 id="home-title">Welcome to the local smoke site</h1>
        <p id="needle">alpha needle omega</p>
        <p><a id="nextLink" href="/second">Go to the second page</a></p>
        <div class="spacer"></div>
        <p id="needle-two">bottom needle for find-in-page</p>`));
      return;
    }
    if (url.pathname === '/second') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html('Smoke Second', `<h1 id="second-title">The second local page</h1>
        <p>This page verifies link navigation, the address bar and bookmarks.</p>
        <p><a id="backLink" href="/">Back to the first page</a></p>`));
      return;
    }
    if (url.pathname === '/download') {
      const payload = Buffer.from('rattle download payload\n'.repeat(1024), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(payload.length),
        'Content-Disposition': 'attachment; filename="rattle-smoke.txt"',
      });
      res.end(payload);
      return;
    }
    if (url.pathname === '/extension-download-redirect') {
      res.writeHead(302, { Location: '/extension-download' });
      res.end();
      return;
    }
    if (url.pathname === '/extension-download') {
      const payload = Buffer.from(`extension download ${req.headers['x-rattle-smoke'] || 'missing'}\n`, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Content-Length': String(payload.length),
        'Content-Disposition': 'attachment; filename="server-name.txt"',
      });
      res.end(payload);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, extensionEvents }));
  });
}

function attachDiagnostics(cdp, label) {
  cdp.on('Runtime.exceptionThrown', (params) => {
    const details = params.exceptionDetails || {};
    pageErrors.push(`${label}: ${details.exception?.description || details.text || 'uncaught exception'}`);
  });
  cdp.on('Runtime.consoleAPICalled', (params) => {
    if (params.type !== 'error') return;
    const text = (params.args || []).map((arg) => arg.value ?? arg.description ?? '').join(' ');
    consoleErrors.push(`${label}: ${text}`);
  });
}

async function connectTarget(target, label = target.url) {
  const cdp = await Cdp.connect(target.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable').catch(() => {});
  attachDiagnostics(cdp, label);
  return cdp;
}

const isShell = (target) => target.type === 'page' && /\/src\/renderer\/index\.html$/.test(target.url);
const isFind = (target) => target.type === 'page' && /\/src\/renderer\/find\.html$/.test(target.url);

function tabTarget(port, predicate, label) {
  return findTarget(port, (target) => target.type === 'page' && !isShell(target) && !isFind(target) && predicate(target), { label });
}

async function pressKey(cdp, key, code, modifiers = 0, vk = 0) {
  const base = { key, code, modifiers, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

// Real browser input via CDP has isTrusted=true, unlike page-dispatched
// synthetic events, so it exercises the real autoplay unlock path.
async function trustedClick(cdp, selector) {
  const rect = await cdp.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
  })()`);
  if (!rect) throw new Error('trustedClick: missing element ' + selector);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', buttons: 1, clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', buttons: 0, clickCount: 1 });
}

const KEY = {
  f: ['f', 'KeyF', 70],
  h: ['h', 'KeyH', 72],
  t: ['t', 'KeyT', 84],
  w: ['w', 'KeyW', 87],
  l: ['l', 'KeyL', 76],
  e: ['e', 'KeyE', 69],
  escape: ['Escape', 'Escape', 27],
  delete: ['Delete', 'Delete', 46],
};

async function chord(cdp, name, { ctrl = false, shift = false, alt = false } = {}) {
  const [key, code, vk] = KEY[name];
  const modifiers = (alt ? 1 : 0) | (ctrl ? 2 : 0) | (shift ? 8 : 0);
  await pressKey(cdp, key, code, modifiers, vk);
}

async function screenshot(cdp, name) {
  try {
    const result = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUTPUT_DIR, name), Buffer.from(result.data, 'base64'));
  } catch (error) {
    console.log(`  note: screenshot ${name} skipped (${error.message})`);
  }
}

async function typeInOmnibox(shell, text) {
  await shell.evaluate(`(() => {
    const input = document.querySelector('#omniboxInput');
    input.focus();
    input.value = ${JSON.stringify(text)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
}

let smokeWindowPid = null;

// Ctrl+L is only meaningful while the app window holds OS foreground focus.
// Other desktop apps can steal focus mid-run, so re-foreground and retry.
async function focusOmniboxViaShortcut(shell, tabCdp) {
  await waitFor(async () => {
    if (smokeWindowPid) bringWindowToFront(smokeWindowPid);
    await chord(tabCdp, 'l', { ctrl: true });
    return (await shell.evaluate(`document.activeElement?.id === 'omniboxInput' && document.querySelector('#omnibox').classList.contains('focused') && document.hasFocus()`)) === true;
  }, { label: 'omnibox focused via Ctrl+L', timeout: 8000, interval: 500 });
}

async function pressEnterInOmnibox(shell) {
  await shell.evaluate(`(() => {
    const input = document.querySelector('#omniboxInput');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
    return true;
  })()`);
}

async function navigateViaOmnibox(shell, text) {
  await typeInOmnibox(shell, text);
  await pressEnterInOmnibox(shell);
}

async function verifyMiddleClickBackground(shell, page, selector, expectedUrl, label) {
  const before = await shell.evaluate(`(() => ({
    count: document.querySelectorAll('.tab').length,
    ids: [...document.querySelectorAll('.tab')].map((node) => node.dataset.id),
    active: document.querySelector('.tab.active')?.dataset.id,
  }))()`);
  const dispatched = await page.evaluate(`(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) return false;
    element.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }));
    return true;
  })()`);
  assert(dispatched, `${label}: target exists`);
  await waitFor(async () => (await shell.evaluate(`document.querySelectorAll('.tab').length`)) === before.count + 1, { label: `${label}: new tab`, timeout: 5000 });
  const after = await shell.evaluate(`(() => ({
    ids: [...document.querySelectorAll('.tab')].map((node) => node.dataset.id),
    active: document.querySelector('.tab.active')?.dataset.id,
  }))()`);
  assertEqual(after.active, before.active, `${label}: original tab remains active`);
  const id = after.ids.find((tabId) => !before.ids.includes(tabId));
  assert(id, `${label}: distinct tab created`);
  const tabSelector = `.tab[data-id=${JSON.stringify(id)}]`;
  await waitFor(async () => (await shell.evaluate(`document.querySelector(${JSON.stringify(tabSelector)})?.dataset.url`)) === expectedUrl, { label: `${label}: URL`, timeout: 5000 });
  await shell.evaluate(`window.browserAPI.command({ type: 'tab:close', id: ${JSON.stringify(id)} }); true`);
  await waitFor(async () => (await shell.evaluate(`document.querySelectorAll('.tab').length`)) === before.count, { label: `${label}: cleanup`, timeout: 5000 });
  assertEqual(await shell.evaluate(`document.querySelector('.tab.active')?.dataset.id`), before.active, `${label}: original tab active after cleanup`);
  ok(label);
}

async function shellTabTitles(shell) {
  return shell.evaluate(`[...document.querySelectorAll('.tab')].map((tab) => ({
    title: tab.querySelector('.tab-title')?.textContent || '',
    active: tab.classList.contains('active'),
    pinned: tab.classList.contains('pinned'),
  }))`);
}

async function activeTitle(shell) {
  return shell.evaluate(`document.querySelector('.tab.active .tab-title')?.textContent || ''`);
}

async function main() {
  if (!fs.existsSync(ELECTRON)) throw new Error(`Electron binary not found at ${ELECTRON}. Run "node node_modules/electron/install.js" in chrome-clone.`);
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
  fs.rmSync(DOWNLOAD_DIR, { recursive: true, force: true });
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });

  // Pre-seed settings so the download test writes into the workspace rather than the user's Downloads folder.
  fs.writeFileSync(path.join(PROFILE_DIR, 'profile.json'), JSON.stringify({
    version: 1,
    settings: { theme: 'dark', bookmarksBar: true, homepage: 'chrome://newtab/', searchEngine: 'google', startup: 'continue', restoreTabs: true, confirmToQuit: false, downloadDirectory: DOWNLOAD_DIR },
    bookmarks: [], history: [], downloads: [], extensions: [],
    shortcuts: [{ title: 'Web Store', url: 'https://chromewebstore.google.com/' }],
    session: { tabs: [], activeIndex: 0, closed: [] },
  }, null, 2));

  const { server: siteServer, port: sitePort, extensionEvents } = await startSite();
  const cdpPort = await freePort();
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.ELECTRON_ENABLE_LOGGING = '0';
  env.RATTLE_DISABLE_THREAT_FEED = '1';
  env.RATTLE_DISABLE_WIDEVINE = '1';
  env.RATTLE_CHROME_DATA_DIR = path.join(APP_DIR, 'test', '.smoke-no-chrome');
  env.RATTLE_TRANSLATE_ENDPOINT = `http://127.0.0.1:${sitePort}/translate`;
  env.RATTLE_UPDATE_FEED = `http://127.0.0.1:${sitePort}/update-feed.json`;
  env.RATTLE_SAVE_PAGE_PATH = path.join(DOWNLOAD_DIR, 'smoke-page.html');
  const phishUrl = `http://127.0.0.1:${sitePort}/phishing-smoke`;
  fs.writeFileSync(path.join(PROFILE_DIR, 'threat-list.json'), JSON.stringify({
    updatedAt: Date.now(),
    source: 'smoke-seed',
    urls: [phishUrl],
  }));

  const stdoutLog = path.join(OUTPUT_DIR, 'smoke-stdout.log');
  const stderrLog = path.join(OUTPUT_DIR, 'smoke-stderr.log');
  const outFd = fs.openSync(stdoutLog, 'w');
  const errFd = fs.openSync(stderrLog, 'w');
  const child = spawn(ELECTRON, [APP_DIR, `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${PROFILE_DIR}`, '--no-session-restore'], {
    env,
    stdio: ['ignore', outFd, errFd],
    windowsHide: false,
  });
  let childExited = false;
  child.on('exit', () => { childExited = true; });

  let shell = null;
  let extraConnections = [];
  const track = (cdp) => { extraConnections.push(cdp); return cdp; };

  try {
    // ------------------------------------------------------------------
    console.log('1. Launch and initial New Tab');
    const shellTarget = await findTarget(cdpPort, isShell, { label: 'shell window', timeout: 20000 });
    smokeWindowPid = child.pid;
    bringWindowToFront(child.pid);
    await delay(300);
    shell = track(await connectTarget(shellTarget, 'shell'));
    await waitFor(async () => (await shell.evaluate(`document.querySelectorAll('.tab').length`)) === 1, { label: 'first tab created' });
    const newTabTarget = await tabTarget(cdpPort, (target) => target.url === 'rattle://newtab/', 'new tab target');
    let tab = track(await connectTarget(newTabTarget, 'newtab'));
    await waitFor(async () => (await tab.evaluate(`document.querySelectorAll('.ntp-shortcut').length`)) >= 2, { label: 'New Tab page rendered' });
    await waitFor(async () => (await shell.evaluate(`document.querySelector('.tab.active .tab-title')?.textContent`)) === 'New Tab', { label: 'shell tab title' });

    const shellInfo = await shell.evaluate(`(() => {
      const rect = (selector) => { const r = document.querySelector(selector).getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
      return {
        title: document.title,
        theme: document.documentElement.dataset.theme,
        tab: rect('.tab.active'),
        titlebar: rect('#titlebar'),
        toolbar: rect('#toolbar'),
        bookmarksBar: rect('#bookmarksBar'),
        bookmarksHidden: document.querySelector('#bookmarksBar').hidden,
        tabstripBg: getComputedStyle(document.querySelector('#titlebar')).backgroundColor,
        toolbarBg: getComputedStyle(document.querySelector('#toolbar')).backgroundColor,
        tabs: [...document.querySelectorAll('.tab')].map((node) => node.querySelector('.tab-title')?.textContent),
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    })()`);
    assertEqual(shellInfo.title, 'New Tab - Rattle Chrome', 'shell document title');
    assertEqual(shellInfo.theme, 'dark', 'seeded dark theme takes effect');
    assertEqual(shellInfo.tab.w, 240, 'active tab width matches Chrome default');
    assertEqual(shellInfo.titlebar.h, 40, 'tab strip height');
    assertEqual(shellInfo.toolbar.h, 46, 'toolbar height');
    assertEqual(shellInfo.bookmarksBar.h, 34, 'bookmarks bar height');
    assertEqual(shellInfo.tabstripBg, 'rgb(31, 32, 32)', 'dark tab strip color');
    assertEqual(shellInfo.toolbarBg, 'rgb(60, 60, 60)', 'dark toolbar color');
    assertEqual(shellInfo.overflow, 0, 'shell has no horizontal overflow');
    ok('window + tab strip geometry', `tab ${shellInfo.tab.w}px, titlebar ${shellInfo.titlebar.h}px, toolbar ${shellInfo.toolbar.h}px`);
    const chromeLayout = await shell.evaluate(`({ ask: !!document.querySelector('#askGeminiBtn'), extensionsHidden: document.querySelector('#extensionsBtn').hidden, mediaHidden: document.querySelector('#mediaBtn').hidden, dividerHidden: document.querySelector('#toolbarDivider').hidden })`);
    assertEqual(chromeLayout.ask, false, 'no Ask Gemini pill in the title bar (Chrome 159)');
    assertEqual(chromeLayout.extensionsHidden, true, 'extensions button hidden when no extensions are installed');
    assertEqual(chromeLayout.mediaHidden, true, 'media button hidden when no media is playing');
    assertEqual(chromeLayout.dividerHidden, true, 'toolbar divider hidden when there are no toolbar extras');
    ok('toolbar matches Chrome default layout');

    const ntpInfo = await tab.evaluate(`(() => {
      const logo = document.querySelector('#ntpLogo');
      const search = document.querySelector('.ntp-search').getBoundingClientRect();
      const logoRect = logo.getBoundingClientRect();
      return {
        title: document.title,
        theme: document.documentElement.dataset.theme,
        shortcuts: [...document.querySelectorAll('.ntp-shortcut-label')].map((node) => node.textContent),
        logoLoaded: logo.complete && logo.naturalWidth > 0,
        logoSrc: logo.getAttribute('src'),
        logoW: Math.round(logoRect.width), logoH: Math.round(logoRect.height),
        searchW: Math.round(search.width), searchH: Math.round(search.height),
        placeholder: document.querySelector('#ntpSearchInput').placeholder,
        searchTop: Math.round(search.top),
        logoTop: Math.round(logoRect.top),
        bg: getComputedStyle(document.body).backgroundColor,
      };
    })()`);
    assertEqual(ntpInfo.title, 'New Tab', 'NTP title');
    assertEqual(ntpInfo.theme, 'dark', 'NTP dark theme');
    assertEqual(ntpInfo.logoLoaded, true, 'Google logo loaded');
    assert(ntpInfo.logoSrc.includes('googlelogo_light'), 'dark theme uses white Google logo');
    assertEqual(ntpInfo.logoW, 270, 'logo width');
    assertEqual(ntpInfo.logoH, 92, 'logo height');
    assertEqual(ntpInfo.searchW, 746, 'search field width');
    assertEqual(ntpInfo.searchH, 48, 'search field height');
    assertEqual(ntpInfo.placeholder, 'Search Google or type a URL', 'search placeholder');
    assertEqual(ntpInfo.bg, 'rgb(60, 60, 60)', 'dark NTP background');
    assertEqual(ntpInfo.shortcuts.length, 2, 'two initial shortcut tiles (Web Store + Add shortcut)');
    assertEqual(ntpInfo.shortcuts[0], 'Web Store', 'first shortcut');
    assertEqual(ntpInfo.shortcuts[1], 'Add shortcut', 'second shortcut');
    ok('New Tab page matches measured Chrome 159 geometry', `logo ${ntpInfo.logoW}x${ntpInfo.logoH} at y=${ntpInfo.logoTop + 86}, search ${ntpInfo.searchW}x${ntpInfo.searchH} at y=${ntpInfo.searchTop + 86}`);

    // Middle-click must open a shortcut in a background tab, not navigate the
    // current New Tab. Close the temporary tab so later tab-count checks stay
    // independent of this behavior check.
    const beforeMiddleClick = await shell.evaluate(`(() => ({
      ids: [...document.querySelectorAll('.tab')].map((node) => node.dataset.id),
      active: document.querySelector('.tab.active')?.dataset.id,
    }))()`);
    const webStoreUrl = await tab.evaluate(`document.querySelector('.ntp-shortcut')?.title || ''`);
    assert(webStoreUrl, 'Web Store shortcut URL is available');
    await tab.evaluate(`(() => {
      const tile = document.querySelector('.ntp-shortcut');
      tile.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }));
      return true;
    })()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelectorAll('.tab').length`)) === 2, { label: 'middle-click opened a background tab', timeout: 5000 });
    const afterMiddleClick = await shell.evaluate(`(() => ({
      ids: [...document.querySelectorAll('.tab')].map((node) => node.dataset.id),
      active: document.querySelector('.tab.active')?.dataset.id,
    }))()`);
    assertEqual(afterMiddleClick.active, beforeMiddleClick.active, 'middle-click keeps the New Tab active');
    const backgroundTabId = afterMiddleClick.ids.find((id) => !beforeMiddleClick.ids.includes(id));
    assert(backgroundTabId, 'middle-click created a distinct tab');
    await waitFor(async () => (await getTargets(cdpPort)).some((item) => item.url === webStoreUrl), { label: 'background shortcut loaded', timeout: 10000 });
    await shell.evaluate(`window.browserAPI.command({ type: 'tab:close', id: ${JSON.stringify(backgroundTabId)} }); true`);
    await waitFor(async () => (await shell.evaluate(`document.querySelectorAll('.tab').length`)) === 1, { label: 'temporary background tab closed' });
    assertEqual(await shell.evaluate(`document.querySelector('.tab.active')?.dataset.id`), beforeMiddleClick.active, 'original New Tab remains active after cleanup');
    ok('Middle-click opens a New Tab shortcut in a background tab');
    await verifyMiddleClickBackground(shell, tab, '#linkGmail', 'https://mail.google.com/', 'New Tab Gmail middle-click opens a background tab');
    await verifyMiddleClickBackground(shell, tab, '#linkImages', 'https://images.google.com/', 'New Tab Images middle-click opens a background tab');
    await tab.evaluate(`document.querySelector('#appsBtn').click(); true`);
    await verifyMiddleClickBackground(shell, tab, '.app-tile[data-url="https://maps.google.com/"]', 'https://maps.google.com/', 'New Tab app tile middle-click opens a background tab');

    // Add-shortcut dialog validation (page-level fix from the audit).
    await tab.evaluate(`(() => {
      const add = [...document.querySelectorAll('.ntp-shortcut')].find((node) => node.querySelector('.ntp-shortcut-label')?.textContent === 'Add shortcut');
      add.click();
      document.querySelector('#shortcutName').value = 'Bad shortcut';
      const input = document.querySelector('#shortcutUrl');
      input.value = 'javascript:alert(1)';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#shortcutForm').requestSubmit();
      return true;
    })()`);
    await waitFor(async () => (await tab.evaluate(`!document.querySelector('#shortcutError').hidden && document.querySelector('#shortcutDialog').open`)) === true, { label: 'shortcut validation error shown' });
    await tab.evaluate(`document.querySelector('#shortcutCancel').click()`);
    await waitFor(async () => (await tab.evaluate(`document.querySelector('#shortcutDialog').open`)) === false, { label: 'shortcut dialog closed by Cancel' });
    ok('Add shortcut dialog rejects javascript: URLs inline and stays open');
    const ntpImages = await tab.evaluate(`[...document.querySelectorAll('img')].map((img) => img.getAttribute('src') || '')`);
    assert(ntpImages.every((src) => !/google\.com\/s2\/favicons/i.test(src)), 'New Tab does not leak shortcut domains to Google favicon service');
    await screenshot(tab, 'smoke-newtab.png');

    // ------------------------------------------------------------------
    console.log('2. NTP search box navigation (internal open-url bridge -> real Chromium page)');
    const siteUrl = `http://127.0.0.1:${sitePort}/`;
    await tab.evaluate(`(() => {
      const input = document.querySelector('#ntpSearchInput');
      input.value = ${JSON.stringify(siteUrl)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#ntpSearchForm').requestSubmit();
      return true;
    })()`);
    let target = await tabTarget(cdpPort, (item) => item.url === siteUrl, 'local site loaded in tab');
    tab = track(await connectTarget(target, 'local site'));
    await waitFor(async () => (await tab.evaluate(`document.querySelector('#home-title')?.textContent || ''`)) === 'Welcome to the local smoke site', { label: 'local home page DOM' });
    await waitFor(async () => (await activeTitle(shell)) === 'Smoke Home', { label: 'tab title updates from page title' });
    const afterNtp = await shell.evaluate(`({ omni: document.querySelector('#omniboxInput').value, title: document.title })`);
    assertEqual(afterNtp.omni, siteUrl, 'omnibox shows committed URL');
    assertEqual(afterNtp.title, 'Smoke Home - Rattle Chrome', 'window title tracks page');
    ok('NTP search navigates WebContentsView to local site', afterNtp.omni);

    await shell.evaluate(`document.querySelector('#siteControlsBtn').click()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#siteInfoPanel').hidden`)) === false, { label: 'site info card open' });
    const siteInfo = await shell.evaluate(`(() => {
      const panel = document.querySelector('#siteInfoPanel');
      const rect = panel.getBoundingClientRect();
      return {
        origin: panel.querySelector('.site-info-origin')?.textContent,
        rows: [...panel.querySelectorAll('.site-info-row-label')].map((node) => node.textContent),
        warning: panel.querySelector('.site-info-warning-title')?.textContent,
        width: Math.round(rect.width), height: Math.round(rect.height),
      };
    })()`);
    assertEqual(siteInfo.origin, `127.0.0.1:${sitePort}`, 'site info origin');
    assertEqual(siteInfo.warning, 'Your connection to this site is not secure', 'insecure warning');
    assertEqual(siteInfo.width, 322, 'site info card width');
    assertEqual(siteInfo.height, 262, 'insecure site info card height');
    assert(siteInfo.rows.includes('Cookies and site data') && siteInfo.rows.includes('Site settings'), 'site info actions present');
    await shell.evaluate(`document.querySelector('#siteInfoPanel .site-info-close').click()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#siteInfoPanel').hidden`)) === true, { label: 'site info card closed' });
    ok('site-info card matches measured insecure geometry and closes');

    console.log('3. In-page link navigation + history recording');
    await tab.evaluate(`document.querySelector('#nextLink').click()`);
    target = await tabTarget(cdpPort, (item) => item.url === `${siteUrl}second`, 'second page loaded');
    tab = track(await connectTarget(target, 'second page'));
    await waitFor(async () => (await tab.evaluate(`document.querySelector('#second-title')?.textContent || ''`)) === 'The second local page', { label: 'second page DOM' });
    await waitFor(async () => (await activeTitle(shell)) === 'Smoke Second', { label: 'second page title in shell' });
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#backBtn').disabled`)) === false, { label: 'back button enabled' });
    assertEqual(await shell.evaluate(`document.querySelector('#forwardBtn').disabled`), true, 'forward button disabled');
    assertEqual(await shell.evaluate(`document.querySelector('#bookmarkStar').hidden`), false, 'bookmark star visible on http page');
    ok('link click navigates and updates tab title/nav buttons');

    // ------------------------------------------------------------------
    console.log('4. Ctrl+H keyboard shortcut opens chrome://history');
    await chord(tab, 'h', { ctrl: true });
    let historyTarget;
    try {
      historyTarget = await tabTarget(cdpPort, (item) => item.url.startsWith('rattle://history'), 'history target', { timeout: 5000 });
    } catch {
      throw new Error('Ctrl+H sent via CDP did not trigger the Electron before-input-event shortcut. See smoke test notes.');
    }
    let history = track(await connectTarget(historyTarget, 'history'));
    await waitFor(async () => (await history.evaluate(`document.querySelectorAll('.row-title').length`)) >= 2, { label: 'history rows rendered' });
    const historyTitles = await history.evaluate(`[...document.querySelectorAll('.row-title')].map((node) => node.textContent)`);
    assert(historyTitles.includes('Smoke Home'), 'history contains first page');
    assert(historyTitles.includes('Smoke Second'), 'history contains second page');
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#omniboxInput').value`)) === 'chrome://history/', { label: 'omnibox shows chrome://history/' });
    ok('Ctrl+H shortcut', historyTitles.join(', '));
    await screenshot(history, 'smoke-history.png');
    await verifyMiddleClickBackground(shell, history, `[data-history-url=${JSON.stringify(siteUrl)}]`, siteUrl, 'History middle-click opens a background tab');

    // ------------------------------------------------------------------
    console.log('5. Omnibox resolution of a bare host:port URL, then Back/Forward buttons');
    const typed = `127.0.0.1:${sitePort}/second`;
    await focusOmniboxViaShortcut(shell, history);
    ok('Ctrl+L moves keyboard focus from the page to the address bar');
    await chord(history, 'e', { ctrl: true });
    await waitFor(async () => (await shell.evaluate(`document.activeElement?.id === 'omniboxInput' && document.querySelector('#omniboxInput').value === '?'`)) === true, { label: 'Ctrl+E opens default-engine search' });
    ok('Ctrl+E opens the default-engine search prefix in the address bar');
    await typeInOmnibox(shell, typed);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#omniboxDropdown').hidden === false && (document.querySelector('.omni-row.selected .row-primary')?.textContent || '') === ${JSON.stringify(typed)}`)) === true, { label: 'omnibox dropdown open with fresh suggestions' });
    const firstRow = await shell.evaluate(`(() => { const row = document.querySelector('.omni-row.selected') || document.querySelector('.omni-row'); return { primary: row?.querySelector('.row-primary')?.textContent, secondary: row?.querySelector('.row-secondary')?.textContent }; })()`);
    assertEqual(firstRow.primary, typed, 'first suggestion is the typed URL');
    assertEqual(firstRow.secondary, 'Open URL', 'first suggestion hint');
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#contentSnapshot').hidden === false && document.querySelector('#contentSnapshot').src.startsWith('data:image/')`)) === true, { label: 'page snapshot shown behind omnibox dropdown', timeout: 6000 });
    ok('popup overlay: page is snapshotted and the native tab view hidden while the omnibox dropdown is open');
    await pressEnterInOmnibox(shell);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#contentSnapshot').hidden === true && document.querySelector('#omniboxDropdown').hidden === true`)) === true, { label: 'snapshot removed after dropdown closes', timeout: 6000 });
    target = await tabTarget(cdpPort, (item) => item.url === `${siteUrl}second`, 're-navigated second page');
    tab = track(await connectTarget(target, 'second page (omnibox)'));
    await waitFor(async () => (await activeTitle(shell)) === 'Smoke Second', { label: 'omnibox navigation title' });
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#omniboxInput').value`)) === `${siteUrl}second`, { label: 'omnibox displays resolved http URL' });
    ok('bare host:port resolves to http:// and loads', `${typed} -> ${siteUrl}second`);
    await shell.evaluate(`document.querySelector('#backBtn').click()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#omniboxInput').value`)) === 'chrome://history/', { label: 'back returns to history' });
    await shell.evaluate(`document.querySelector('#forwardBtn').click()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#omniboxInput').value`)) === `${siteUrl}second`, { label: 'forward returns to second page' });
    ok('toolbar Back and Forward buttons traverse tab history');

    // ------------------------------------------------------------------
    console.log('6. Bookmark star, bookmarks bar and chrome://bookmarks');
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#bookmarkStar').classList.contains('bookmarked')`)) === false, { label: 'star not yet active' });
    await shell.evaluate(`document.querySelector('#bookmarkStar').click()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#bookmarkStar').classList.contains('bookmarked')`)) === true, { label: 'bookmark star active' });
    await waitFor(async () => (await shell.evaluate(`[...document.querySelectorAll('.bookmark-chip')].some((node) => node.textContent.includes('Smoke Second'))`)) === true, { label: 'bookmark bar chip appears' });
    const bookmarkIcons = await shell.evaluate(`[...document.querySelectorAll('.bookmark-favicon')].map((node) => ({ globe: Boolean(node.querySelector('use[href="#i-globe"]')), img: Boolean(node.querySelector('img')), letter: Boolean(node.querySelector('.favicon-letter')) }))`);
    assert(bookmarkIcons.length > 0 && bookmarkIcons.every((icon) => !icon.globe && (icon.img || icon.letter)), 'bookmark bar icons use favicons or letter tiles, never the line globe');
    await focusOmniboxViaShortcut(shell, tab);
    await navigateViaOmnibox(shell, 'chrome://bookmarks/');
    let bookmarksTarget = await tabTarget(cdpPort, (item) => item.url.startsWith('rattle://bookmarks'), 'bookmarks target');
    const bookmarks = track(await connectTarget(bookmarksTarget, 'bookmarks'));
    await waitFor(async () => (await bookmarks.evaluate(`[...document.querySelectorAll('.row-title')].some((node) => node.textContent === 'Smoke Second')`)) === true, { label: 'bookmark listed' });
    ok('bookmark added and listed on chrome://bookmarks');
    await verifyMiddleClickBackground(shell, bookmarks, '.row-title', `${siteUrl}second`, 'Bookmark middle-click opens a background tab');
    // Add a distinct bookmark through the real manager action. The bookmarked
    // current page also has a history row, so a second URL makes this test
    // exercise mixed-source ranking rather than duplicate-URL precedence.
    const distinctBookmarkUrl = `http://127.0.0.1:${sitePort}/bookmark-only`;
    const bookmarked = await bookmarks.evaluate(`window.chromeClone.action('bookmarks.add', { title: 'Smoke Bookmark', url: ${JSON.stringify(distinctBookmarkUrl)}, folder: 'Bookmarks bar' })`);
    assert(bookmarked && !bookmarked.actionError, 'distinct bookmark action succeeds');
    const rankedSuggestions = await shell.evaluate(`window.browserAPI.suggest('Smoke')`);
    assert(Array.isArray(rankedSuggestions.local), 'suggestion API returns the combined local ranking');
    assert(rankedSuggestions.local.some((entry) => entry.source === 'history'), 'combined ranking includes history');
    assert(rankedSuggestions.local.some((entry) => entry.source === 'bookmark' && entry.url === distinctBookmarkUrl), 'combined ranking includes the distinct bookmark');
    assertEqual(new Set(rankedSuggestions.local.map((entry) => entry.url.toLowerCase())).size, rankedSuggestions.local.length, 'combined ranking deduplicates URLs');
    ok('omnibox ranks history and bookmarks together without duplicate URLs');
    // Remove the fixture so the existing manager deletion checks remain isolated.
    await bookmarks.evaluate(`window.chromeClone.action('bookmarks.remove', { id: ${JSON.stringify(bookmarked.bookmarks.find((item) => item.url === distinctBookmarkUrl)?.id)} })`);
    await screenshot(bookmarks, 'smoke-bookmarks.png');
    // Add-bookmark validation (page-level fix from the audit): invalid URLs must
    // show an inline error and leave the modal open.
    await bookmarks.evaluate(`(() => {
      document.querySelector('#bmAddBtn').click();
      document.querySelector('#bmName').value = 'Bad bookmark';
      const input = document.querySelector('#bmUrl');
      input.value = 'javascript:alert(1)';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#bmForm').requestSubmit();
      return true;
    })()`);
    await waitFor(async () => (await bookmarks.evaluate(`document.querySelector('#bmModal').hidden === false && document.querySelector('#bmError').hidden === false`)) === true, { label: 'bookmark modal shows validation error' });
    await bookmarks.evaluate(`document.querySelector('#bmCancel').click()`);
    await waitFor(async () => (await bookmarks.evaluate(`document.querySelector('#bmModal').hidden`)) === true, { label: 'bookmark modal closed' });
    ok('Add bookmark modal rejects javascript: URLs inline and stays open');
    await bookmarks.evaluate(`(() => { const row = [...document.querySelectorAll('.row')].find((node) => node.querySelector('.row-title')?.textContent === 'Smoke Second'); row.querySelector('.btn.icon.danger').click(); return true; })()`);
    await waitFor(async () => (await bookmarks.evaluate(`document.querySelectorAll('.row-title').length`)) === 0, { label: 'bookmark removed in page' });
    await waitFor(async () => (await shell.evaluate(`[...document.querySelectorAll('.bookmark-chip')].every((node) => !node.textContent.includes('Smoke Second'))`)) === true, { label: 'bookmark bar chip removed' });
    ok('deleting bookmark from manager updates the bookmarks bar');

    await navigateViaOmnibox(shell, 'chrome://reading-list/');
    const readingTarget = await tabTarget(cdpPort, (item) => item.url.startsWith('rattle://reading-list'), 'reading list target');
    const reading = track(await connectTarget(readingTarget, 'reading-list'));
    await reading.evaluate(`window.chromeClone.action('reading-list.add', { title: 'Smoke Reading', url: ${JSON.stringify(`${siteUrl}reading`)} })`);
    await waitFor(async () => (await reading.evaluate(`[...document.querySelectorAll('.row-title')].some((node) => node.textContent === 'Smoke Reading')`)) === true, { label: 'reading list item listed' });
    await reading.evaluate(`[...document.querySelectorAll('.row')].find((node) => node.querySelector('.row-title')?.textContent === 'Smoke Reading').querySelector('.row-actions .btn').click()`);
    await waitFor(async () => (await reading.evaluate(`[...document.querySelectorAll('.row.rl-read')].some((node) => node.querySelector('.row-title')?.textContent === 'Smoke Reading')`)) === true, { label: 'reading list item marked read' });
    await reading.evaluate(`[...document.querySelectorAll('.row')].find((node) => node.querySelector('.row-title')?.textContent === 'Smoke Reading').querySelector('.btn.icon.danger').click()`);
    await waitFor(async () => (await reading.evaluate(`[...document.querySelectorAll('.row-title')].some((node) => node.textContent === 'Smoke Reading')`)) === false, { label: 'reading list item removed' });
    ok('chrome://reading-list adds, marks read and removes items');

    // ------------------------------------------------------------------
    console.log('7. Download handling');
    const downloadUrl = `http://127.0.0.1:${sitePort}/download`;
    await focusOmniboxViaShortcut(shell, bookmarks);
    await navigateViaOmnibox(shell, downloadUrl);
    await waitFor(async () => fs.existsSync(path.join(DOWNLOAD_DIR, 'rattle-smoke.txt')) && fs.statSync(path.join(DOWNLOAD_DIR, 'rattle-smoke.txt')).size === 24576, { label: 'download file fully written', timeout: 15000 });
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#downloadsBtn').hidden`)) === false, { label: 'downloads button appears' });
    const saved = fs.readFileSync(path.join(DOWNLOAD_DIR, 'rattle-smoke.txt'), 'utf8');
    assert(saved.startsWith('rattle download payload'), 'downloaded payload matches');
    assertEqual(fs.statSync(path.join(DOWNLOAD_DIR, 'rattle-smoke.txt')).size, 24576, 'download file size matches Content-Length');
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#downloadsBtn').hidden`)) === false, { label: 'downloads button visible' });
    await shell.evaluate(`document.querySelector('#downloadsBtn').click()`);
    await waitFor(async () => (await shell.evaluate(`[...document.querySelectorAll('#downloadsBubble .download-status')].some((node) => node.textContent.endsWith(' • Done'))`)) === true, { label: 'downloads bubble shows Done' });
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#downloadsBubble').hidden`)) === false, { label: 'downloads bubble open' });
    const bubble = await shell.evaluate(`(() => ({ names: [...document.querySelectorAll('#downloadsBubble .download-name')].map((n) => n.textContent), status: [...document.querySelectorAll('#downloadsBubble .download-status')].map((n) => n.textContent) }))()`);
    assertEqual(bubble.names[0], 'rattle-smoke.txt', 'downloads bubble lists file');
    assertEqual(bubble.status[0], '24.0 KB • Done', 'download completed with size and status');
    await shell.evaluate(`(() => { const item = document.querySelector('#downloadsBubble .downloads-more'); if (!item || item.textContent.trim() !== 'Full download history') return false; item.click(); return true; })()`);
    const downloadsTarget = await tabTarget(cdpPort, (item) => item.url.startsWith('rattle://downloads'), 'downloads target');
    const downloads = track(await connectTarget(downloadsTarget, 'downloads'));
    await waitFor(async () => (await downloads.evaluate(`document.body.innerText.includes('rattle-smoke.txt')`)) === true, { label: 'downloads page lists file' });
    ok('attachment download saved and listed in bubble + chrome://downloads');
    await screenshot(downloads, 'smoke-downloads.png');

    // Save page as must serialize the current DOM, not download the original
    // HTTP response. The automation path avoids opening a native dialog.
    await typeInOmnibox(shell, siteUrl);
    await pressEnterInOmnibox(shell);
    await waitFor(async () => (await activeTitle(shell)) === 'Smoke Home', { label: 'save-page source active' });
    const saveTarget = await tabTarget(cdpPort, (item) => item.url === siteUrl, 'save-page target');
    const savePage = track(await connectTarget(saveTarget, 'save page'));
    await savePage.evaluate(`document.querySelector('#needle').textContent = 'rendered save marker'; true`);
    await shell.evaluate(`window.browserAPI.command({ type: 'window:save-page' }); true`);
    const savedPagePath = path.join(DOWNLOAD_DIR, 'smoke-page.html');
    await waitFor(async () => {
      try {
        const text = fs.readFileSync(savedPagePath, 'utf8');
        return text.includes('<title>Smoke Home</title>') && text.includes('rendered save marker');
      } catch {
        return false;
      }
    }, { label: 'rendered page fully saved', timeout: 15000 });
    const savedPage = fs.readFileSync(savedPagePath, 'utf8');
    assert(savedPage.includes('<title>Smoke Home</title>'), 'saved page retains its title');
    assert(savedPage.includes('rendered save marker'), 'saved page contains the modified DOM');
    assert(!savedPage.includes('alpha needle omega'), 'saved page does not contain the original response body');
    ok('Save page as writes rendered HTML instead of re-downloading the response');

    // ------------------------------------------------------------------
    console.log('8. Chrome menu -> Settings, theme switching, bookmarks bar toggle');
    await shell.evaluate(`document.querySelector('#menuBtn').click()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#menu').hidden`)) === false, { label: 'main menu open' });
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#contentSnapshot').hidden === false && document.querySelector('#contentSnapshot').src.startsWith('data:image/')`)) === true, { label: 'page snapshot shown behind menu', timeout: 6000 });
    ok('popup overlay: menu is painted above a snapshot while the native tab view is hidden');
    const menuLabels = await shell.evaluate(`[...document.querySelectorAll('#menu .menu-label')].map((node) => node.textContent)`);
    for (const expected of ['New tab', 'New window', 'New Incognito window', 'History', 'Downloads', 'Bookmarks and lists', 'Extensions', 'Print…', 'Cast, save, and share', 'More tools', 'Edit', 'Help', 'Settings', 'Exit']) {
      assert(menuLabels.includes(expected), `menu contains "${expected}"`);
    }
    ok('Chrome menu opens with expected entries', `${menuLabels.length} labels`);
    // More tools -> Create shortcut… opens a prefilled prompt, rejects non-web
    // URLs, and adds the shortcut to the New Tab page.
    await shell.evaluate(`(() => { const item = [...document.querySelectorAll('#menu .menu-item')].find((node) => node.querySelector('.menu-label')?.textContent === 'More tools'); item.click(); return true; })()`);
    await shell.evaluate(`(() => { const item = [...document.querySelectorAll('#menu .menu-item')].find((node) => node.querySelector('.menu-label')?.textContent === 'Create shortcut…'); item.click(); return true; })()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#createShortcutPrompt').hidden`)) === false, { label: 'create shortcut prompt open' });
    const shortcutPrefill = await shell.evaluate(`({ name: document.querySelector('#createShortcutName').value, url: document.querySelector('#createShortcutUrl').value })`);
    assertEqual(shortcutPrefill.name, 'Smoke Home', 'create shortcut name prefilled from active tab');
    assertEqual(shortcutPrefill.url, siteUrl, 'create shortcut URL prefilled from active tab');
    await shell.evaluate(`(() => { const name = document.querySelector('#createShortcutName'); const url = document.querySelector('#createShortcutUrl'); name.value = 'Smoke Shortcut'; url.value = 'javascript:alert(1)'; document.querySelector('#createShortcutConfirm').click(); return true; })()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#toast').textContent`)) === 'Enter a valid web address', { label: 'invalid shortcut URL rejected' });
    assertEqual(await shell.evaluate(`document.querySelector('#createShortcutPrompt').hidden`), false, 'prompt stays open after invalid URL');
    await shell.evaluate(`(() => { document.querySelector('#createShortcutUrl').value = ${JSON.stringify(siteUrl)}; document.querySelector('#createShortcutConfirm').click(); return true; })()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#createShortcutPrompt').hidden`)) === true, { label: 'create shortcut prompt closes after confirm' });
    ok('Create shortcut prompt prefills active tab, rejects non-web URL, and confirms valid URL');
    // Cast, save, and share -> Create QR Code for this page shows an SVG code and the page URL; Escape closes it.
    await shell.evaluate(`document.querySelector('#menuBtn').click()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#menu').hidden`)) === false, { label: 'main menu open for QR' });
    await shell.evaluate(`(() => { const item = [...document.querySelectorAll('#menu .menu-item')].find((node) => node.querySelector('.menu-label')?.textContent === 'Cast, save, and share'); item.click(); return true; })()`);
    await shell.evaluate(`(() => { const item = [...document.querySelectorAll('#menu .menu-item')].find((node) => node.querySelector('.menu-label')?.textContent === 'Create QR Code for this page'); item.click(); return true; })()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#qrCodePrompt').hidden`)) === false, { label: 'QR code prompt open' });
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#qrCodeImage svg') !== null`)) === true, { label: 'QR code SVG rendered' });
    assertEqual(await shell.evaluate(`document.querySelector('#qrCodeUrl').textContent`), siteUrl, 'QR code shows the active page URL');
    await shell.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#qrCodePrompt').hidden`)) === true, { label: 'QR code prompt closes on Escape' });
    ok('Create QR Code for this page renders an SVG with the page URL and closes on Escape');
    await shell.evaluate(`document.querySelector('#menuBtn').click()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#menu').hidden`)) === false, { label: 'main menu reopened' });
    await shell.evaluate(`(() => { const item = [...document.querySelectorAll('#menu .menu-item')].find((node) => node.querySelector('.menu-label')?.textContent === 'Settings'); item.click(); return true; })()`);
    const settingsTarget = await tabTarget(cdpPort, (item) => item.url.startsWith('rattle://settings'), 'settings target');
    const settings = track(await connectTarget(settingsTarget, 'settings'));
    await waitFor(async () => (await settings.evaluate(`document.querySelectorAll('.theme-card').length === 3 && document.querySelectorAll('.theme-card.selected').length === 1`)) === true, { label: 'settings bootstrapped with selected theme' });
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#menu').hidden`)) === true, { label: 'menu closed after navigation' });
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#contentSnapshot').hidden`)) === true, { label: 'snapshot removed after menu closes' });
    await settings.evaluate(`document.querySelector('.theme-card[data-theme-value="light"]').click()`);
    await waitFor(async () => (await shell.evaluate(`document.documentElement.dataset.theme`)) === 'light', { label: 'shell switches to light theme' });
    await waitFor(async () => (await settings.evaluate(`document.documentElement.dataset.theme`)) === 'light', { label: 'settings page switches to light theme' });
    const lightInfo = await shell.evaluate(`({ tabstrip: getComputedStyle(document.querySelector('#titlebar')).backgroundColor, toolbar: getComputedStyle(document.querySelector('#toolbar')).backgroundColor })`);
    assertEqual(lightInfo.tabstrip, 'rgb(211, 227, 253)', 'light tab strip color');
    assertEqual(lightInfo.toolbar, 'rgb(255, 255, 255)', 'light toolbar color');
    await screenshot(settings, 'smoke-settings-light.png');
    await waitFor(async () => (await settings.evaluate(`Boolean(document.querySelector('#syncPanel')) && (document.querySelector('#syncStatus')?.textContent || '').includes('Chrome profile') && (document.querySelector('#syncFolderPath')?.textContent || '').length > 0`)) === true, { label: 'sync panel rendered' });
    const syncUi = await settings.evaluate(`({
      status: document.querySelector('#syncStatus').textContent,
      profile: document.querySelector('#syncFolderPath').textContent,
      hasChooseButton: Boolean(document.querySelector('#syncChooseBtn')),
      toggleDisabled: document.querySelector('#syncToggle').disabled,
      nowDisabled: document.querySelector('#syncNowBtn').disabled,
    })`);
    assertEqual(syncUi.hasChooseButton, false, 'no shared/OneDrive sync folder button');
    assertEqual(syncUi.toggleDisabled, false, 'Chrome profile sync toggle available without sign-in');
    assertEqual(syncUi.nowDisabled, false, 'Chrome profile sync now available without sign-in');
    ok('Settings shows direct Chrome profile sync panel (no shared/OneDrive folder)', syncUi.profile);
    await settings.evaluate(`document.querySelector('#syncNowBtn').click()`);
    await delay(500);
    const syncAfterClick = await settings.evaluate(`({
      status: document.querySelector('#syncStatus').textContent,
      disabled: document.querySelector('#syncNowBtn').disabled,
      text: document.querySelector('#syncNowBtn').textContent,
      notice: document.querySelector('#syncNotice') ? document.querySelector('#syncNotice').textContent : '',
      noticeHidden: document.querySelector('#syncNotice') ? document.querySelector('#syncNotice').hidden : true,
    })`);
    assertEqual(syncAfterClick.disabled, false, 'Sync now re-enables after completing');
    assertEqual(syncAfterClick.text, 'Sync now', 'Sync now label restored after completing');
    assert(syncAfterClick.status.includes('Last checked'), `sync status refreshed after Sync now (${syncAfterClick.status})`);
    assertEqual(syncAfterClick.noticeHidden, false, 'Sync now shows a result notice');
    assert(syncAfterClick.notice.includes('Sync complete'), `Sync now notice reports completion (${syncAfterClick.notice})`);
    ok('Settings Sync now button completes and shows a result notice');
    await settings.evaluate(`document.querySelector('.theme-card[data-theme-value="dark"]').click()`);
    await waitFor(async () => (await shell.evaluate(`document.documentElement.dataset.theme`)) === 'dark', { label: 'shell switches back to dark theme' });
    await waitFor(async () => (await settings.evaluate(`document.documentElement.dataset.theme`)) === 'dark', { label: 'settings page switches back to dark theme' });
    const darkInfo = await shell.evaluate(`({ tabstrip: getComputedStyle(document.querySelector('#titlebar')).backgroundColor, toolbar: getComputedStyle(document.querySelector('#toolbar')).backgroundColor })`);
    assertEqual(darkInfo.tabstrip, 'rgb(31, 32, 32)', 'dark tab strip color');
    assertEqual(darkInfo.toolbar, 'rgb(60, 60, 60)', 'dark toolbar color');
    ok('settings theme cards switch the whole browser between Chrome light/dark palettes');
    const pageHeightWithBar = await settings.evaluate(`window.innerHeight`);
    await settings.evaluate(`document.querySelector('#bookmarksToggle').click()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#bookmarksBar').hidden`)) === true, { label: 'bookmarks bar hidden' });
    await waitFor(async () => (await settings.evaluate(`window.innerHeight`)) === pageHeightWithBar + 34, { label: 'tab view grows by 34px when the bookmarks bar hides' });
    await settings.evaluate(`document.querySelector('#bookmarksToggle').click()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#bookmarksBar').hidden`)) === false, { label: 'bookmarks bar shown again' });
    try {
      await waitFor(async () => (await settings.evaluate(`window.innerHeight`)) === pageHeightWithBar, { label: 'tab view shrinks back by 34px when the bookmarks bar returns' });
    } catch (error) {
      const debug = {
        innerHeight: await settings.evaluate(`window.innerHeight`),
        outerHeight: await settings.evaluate(`window.outerHeight`),
        scrollY: await settings.evaluate(`window.scrollY`),
        original: pageHeightWithBar,
        barHidden: await shell.evaluate(`document.querySelector('#bookmarksBar').hidden`),
        barHeight: await shell.evaluate(`document.querySelector('#bookmarksBar').getBoundingClientRect().height`),
        shellInnerHeight: await shell.evaluate(`window.innerHeight`),
      };
      throw new Error(`${error.message} debug=${JSON.stringify(debug)}`);
    }
    ok('settings bookmarks bar toggle updates the shell and relayouts the active tab view (±34px)');
    await waitFor(async () => {
      try {
        const profile = JSON.parse(fs.readFileSync(path.join(PROFILE_DIR, 'profile.json'), 'utf8'));
        return profile.settings.theme === 'dark' && profile.settings.bookmarksBar === true;
      } catch { return false; }
    }, { label: 'settings persisted to profile.json' });
    ok('settings persisted to profile.json');
    await screenshot(settings, 'smoke-settings-dark.png');
    await chord(settings, 'delete', { ctrl: true, shift: true });
    await waitFor(async () => (await shell.evaluate(`!document.getElementById('clearDataPrompt').hidden`)) === true, { label: 'Ctrl+Shift+Delete opens the clear browsing data dialog', timeout: 4000 });
    await shell.evaluate(`document.getElementById('clearDataCancel').click()`);
    await waitFor(async () => (await shell.evaluate(`document.getElementById('clearDataPrompt').hidden`)) === true, { label: 'clear browsing data dialog closes on cancel', timeout: 4000 });
    ok('Ctrl+Shift+Delete opens the clear browsing data dialog and Cancel closes it');

    const settingsDeepLink = 'chrome://settings/privacy?from=smoke#privacy';
    await navigateViaOmnibox(shell, settingsDeepLink);
    const settingsDeepLinkTarget = await tabTarget(cdpPort, (item) => item.url === 'rattle://settings/privacy?from=smoke#privacy', 'Settings path deep link');
    const settingsDeepLinkPage = track(await connectTarget(settingsDeepLinkTarget, 'settings deep link'));
    await waitFor(async () => (await settingsDeepLinkPage.evaluate(`document.querySelector('.settings-nav-item.active')?.dataset.target === 'privacy' && document.getElementById('privacy').getBoundingClientRect().top < 140`)) === true, { label: 'Settings path deep link targets Privacy', timeout: 8000 });
    assertEqual(await shell.evaluate(`document.querySelector('#omniboxInput').value`), settingsDeepLink, 'omnibox preserves the internal deep link');
    ok('internal Settings path, query and fragment survive omnibox navigation');

    await navigateViaOmnibox(shell, 'chrome://settings/#downloads');
    const settingsFragmentTarget = await tabTarget(cdpPort, (item) => item.url === 'rattle://settings/#downloads', 'Settings fragment deep link');
    const settingsFragmentPage = track(await connectTarget(settingsFragmentTarget, 'settings fragment deep link'));
    await waitFor(async () => (await settingsFragmentPage.evaluate(`document.querySelector('.settings-nav-item.active')?.dataset.target === 'downloads' && document.getElementById('downloads').getBoundingClientRect().top < 140`)) === true, { label: 'Settings fragment deep link targets Downloads', timeout: 8000 });
    ok('internal Settings fragment survives omnibox navigation');

    // ------------------------------------------------------------------
    console.log('9. Ctrl+T new tab, tab context menu, tab search');
    // Dispatch the chord to the shell window itself: Ctrl+T makes the shell the
    // focused webContents, so the key-up belongs there too (sending the key-up
    // to the old tab target would refocus that WebContentsView in CDP).
    await pressKey(shell, 't', 'KeyT', 2, 84);
    await waitFor(async () => (await shell.evaluate(`document.querySelectorAll('.tab').length`)) === 2, { label: 'Ctrl+T opens a second tab' });
    await waitFor(async () => (await activeTitle(shell)) === 'New Tab', { label: 'new tab active' });
    await waitFor(async () => (await shell.evaluate(`document.activeElement?.id === 'omniboxInput' && document.querySelector('#omnibox').classList.contains('focused')`)) === true, { label: 'new tab omnibox focused', timeout: 4000 });
    await delay(400);
    const afterCtrlT = await shell.evaluate(`({ active: document.activeElement?.id, placeholder: document.querySelector('#omniboxInput').placeholder, focused: document.querySelector('#omnibox').classList.contains('focused') })`);
    assertEqual(afterCtrlT.active, 'omniboxInput', 'new tab focuses omnibox');
    assert(afterCtrlT.placeholder.includes('AI Mode'), 'focused empty New Tab omnibox shows the Chrome 159 AI Mode placeholder');
    ok('Ctrl+T opens a focused New Tab', `placeholder="${afterCtrlT.placeholder}"`);
    await waitFor(async () => (await getTargets(cdpPort)).filter((item) => item.url === 'rattle://newtab/').length >= 1, { label: 'new NTP target' });
    await screenshot(shell, 'smoke-shell-light-or-dark.png');

    // Tab context menu on the first (Settings) tab.
    await shell.evaluate(`(() => { const node = document.querySelectorAll('.tab')[0]; const r = node.getBoundingClientRect(); node.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + 16, button: 2 })); return true; })()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#tabContextMenu').hidden`)) === false, { label: 'tab context menu open' });
    const contextLabels = await shell.evaluate(`[...document.querySelectorAll('#tabContextMenu .context-item')].map((node) => node.textContent.trim())`);
    assert(contextLabels.some((label) => label.startsWith('Duplicate')), 'tab context menu contains Duplicate');
    assert(contextLabels.some((label) => label.startsWith('Close')), 'tab context menu contains Close');
    await shell.evaluate(`(() => { const item = [...document.querySelectorAll('#tabContextMenu .context-item')].find((node) => node.textContent.trim().startsWith('Duplicate')); item.click(); return true; })()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelectorAll('.tab').length`)) === 3, { label: 'Duplicate creates a tab' });
    await waitFor(async () => (await activeTitle(shell)) === 'Settings', { label: 'duplicated tab active' });
    ok('tab context menu Duplicate creates and activates a copy');
    await shell.evaluate(`document.querySelector('.tab.active .tab-close').click()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelectorAll('.tab').length`)) === 2, { label: 'close button closes tab' });
    ok('tab close button closes the active tab');

    await shell.evaluate(`document.querySelector('#tabSearchBtn').click()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#tabSearchPanel').hidden`)) === false, { label: 'tab search panel open' });
    const searchItems = await shell.evaluate(`document.querySelectorAll('#tabSearchList .tab-search-row').length`);
    assertEqual(searchItems, 2, 'tab search lists both tabs');
    await shell.evaluate(`(() => { const input = document.querySelector('#tabSearchInput'); input.value = 'Settings'; input.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelectorAll('#tabSearchList .tab-search-row').length`)) === 1, { label: 'tab search filters' });
    await shell.evaluate(`document.querySelector('#tabSearchList .tab-search-row').click()`);
    await waitFor(async () => (await activeTitle(shell)) === 'Settings', { label: 'tab search activates chosen tab' });
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#tabSearchPanel').hidden`)) === true, { label: 'tab search closes after selection' });
    ok('tab search filters and switches tabs');

    // Moving a tab through the context menu must preserve its navigation stack.
    const tearoffHome = `${siteUrl}?tearoff=1`;
    const tearoffSecond = `${siteUrl}second?tearoff=1`;
    const shellIdsBeforeTearoff = new Set((await getTargets(cdpPort)).filter(isShell).map((item) => item.id));
    await shell.evaluate(`window.browserAPI.command({ type: 'tab:new', url: ${JSON.stringify(tearoffHome)} }); true`);
    const tearoffHomeTarget = await tabTarget(cdpPort, (item) => item.url === tearoffHome, 'tear-off home page');
    const tearoffHomeCdp = track(await connectTarget(tearoffHomeTarget, 'tear-off home'));
    await waitFor(async () => (await tearoffHomeCdp.evaluate(`document.querySelector('#home-title')?.textContent || ''`)).includes('local smoke site'), { label: 'tear-off home page ready' });
    await shell.evaluate(`window.browserAPI.command({ type: 'nav:go', input: ${JSON.stringify(tearoffSecond)} }); true`);
    const tearoffSecondTarget = await tabTarget(cdpPort, (item) => item.url === tearoffSecond, 'tear-off second page');
    const tearoffSecondCdp = track(await connectTarget(tearoffSecondTarget, 'tear-off second'));
    await waitFor(async () => (await tearoffSecondCdp.evaluate(`document.querySelector('#second-title')?.textContent || ''`)).includes('second local page'), { label: 'tear-off second page ready' });
    const tearoffTabId = await shell.evaluate(`[...document.querySelectorAll('.tab')].find((node) => node.dataset.url === ${JSON.stringify(tearoffSecond)})?.dataset.id || null`);
    assert(tearoffTabId, 'tear-off tab is present in the source shell');
    await shell.evaluate(`(() => {
      const node = [...document.querySelectorAll('.tab')].find((item) => item.dataset.id === ${JSON.stringify(tearoffTabId)});
      const rect = node.getBoundingClientRect();
      node.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 60, clientY: rect.top + 16, button: 2 }));
      return true;
    })()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#tabContextMenu').hidden`)) === false, { label: 'tear-off context menu open' });
    assertEqual(await shell.evaluate(`(() => {
      const item = [...document.querySelectorAll('#tabContextMenu .context-item')].find((node) => node.textContent.trim().startsWith('Move tab to new window'));
      if (!item) return false;
      item.click();
      return true;
    })()`), true, 'Move tab to new window context item clicked');
    const tearoffShellTarget = await findTarget(cdpPort, (item) => isShell(item) && !shellIdsBeforeTearoff.has(item.id), { label: 'torn-off window shell', timeout: 10000 });
    const tearoffShell = track(await connectTarget(tearoffShellTarget, 'torn-off shell'));
    const tearoffPageTarget = await findTarget(cdpPort, (item) => item.type === 'page' && !isShell(item) && !isFind(item)
      && item.url === tearoffSecond && item.id !== tearoffSecondTarget.id, { label: 'torn-off page target', timeout: 10000 });
    const tearoffPage = track(await connectTarget(tearoffPageTarget, 'torn-off page'));
    await waitFor(async () => (await tearoffShell.evaluate(`document.querySelectorAll('.tab').length === 1 && document.querySelector('#backBtn').disabled === false`)) === true, { label: 'torn-off tab restored Back history', timeout: 10000 });
    await tearoffShell.evaluate(`document.querySelector('#backBtn').click(); true`);
    await waitFor(async () => (await tearoffPage.evaluate(`location.href`)) === tearoffHome, { label: 'torn-off tab navigates Back to home', timeout: 10000 });
    await waitFor(async () => (await tearoffShell.evaluate(`document.querySelector('#forwardBtn').disabled`)) === false, { label: 'Forward remains available after tear-off Back', timeout: 5000 });
    await tearoffShell.evaluate(`window.browserAPI.command({ type: 'window:close' }); true`).catch(() => {});
    await waitFor(async () => (await getTargets(cdpPort)).filter(isShell).length === shellIdsBeforeTearoff.size, { label: 'torn-off window closed', timeout: 8000 });
    ok('Move tab to new window preserves navigation history');

    // ------------------------------------------------------------------
    console.log('10. Omnibox search query through the Rattle-dialect resolver');
    await shell.evaluate(`document.querySelector('#newTabBtn').click()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelectorAll('.tab').length`)) === 3, { label: 'third tab created' });
    await waitFor(async () => (await activeTitle(shell)) === 'New Tab', { label: 'third tab is New Tab' });
    await typeInOmnibox(shell, 'hello world');
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#omniboxDropdown').hidden`)) === false, { label: 'search suggestions open' });
    const suggestion = await shell.evaluate(`(() => { const row = document.querySelector('.omni-row.selected'); return { primary: row?.querySelector('.row-primary')?.textContent, secondary: row?.querySelector('.row-secondary')?.textContent }; })()`);
    assertEqual(suggestion.primary, 'hello world', 'search text row');
    assertEqual(suggestion.secondary, 'Google Search', 'search row hint');
    await pressEnterInOmnibox(shell);
    const googleTarget = await tabTarget(cdpPort, (item) => item.url.startsWith('https://www.google.com/search?q=hello%20world'), 'Google search request', { timeout: 12000 });
    ok('Enter on a search query starts the Google search URL', googleTarget.url);
    // Close the search tab with Ctrl+W through the page's before-input-event handler.
    const googleCdp = track(await connectTarget(googleTarget, 'google search'));
    await chord(googleCdp, 'w', { ctrl: true }).catch(() => {});
    await waitFor(async () => (await shell.evaluate(`document.querySelectorAll('.tab').length`)) === 2, { label: 'Ctrl+W closes search tab', timeout: 8000 });
    ok('Ctrl+W closes the active tab');

    // ------------------------------------------------------------------
    console.log('11. Find in page overlay');
    await shell.evaluate(`document.querySelector('#newTabBtn').click()`);
    await waitFor(async () => (await activeTitle(shell)) === 'New Tab', { label: 'new NTP for find test' });
    const ntp2 = await tabTarget(cdpPort, (item) => item.url === 'rattle://newtab/', 'fresh NTP target');
    const ntp2Cdp = track(await connectTarget(ntp2, 'ntp for find'));
    await waitFor(async () => (await ntp2Cdp.evaluate(`document.querySelectorAll('.ntp-shortcut').length`)) >= 2, { label: 'fresh NTP ready' });
    await waitFor(async () => (await ntp2Cdp.evaluate(`[...document.querySelectorAll('.ntp-shortcut-label')].some((node) => node.textContent === 'Smoke Shortcut')`)) === true, { label: 'created shortcut tile appears on NTP' });
    ok('Create shortcut adds a tile to the New Tab page');
    await ntp2Cdp.evaluate(`(() => { const input = document.querySelector('#ntpSearchInput'); input.value = ${JSON.stringify(siteUrl)}; input.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#ntpSearchForm').requestSubmit(); return true; })()`);
    const localHome = await tabTarget(cdpPort, (item) => item.url === siteUrl, 'local home for find');
    const localCdp = track(await connectTarget(localHome, 'local home for find'));
    await waitFor(async () => (await localCdp.evaluate(`document.querySelector('#home-title')?.textContent || ''`)).includes('local smoke site'), { label: 'local home ready for find' });
    await chord(localCdp, 'f', { ctrl: true });
    const findTargetInfo = await findTarget(cdpPort, isFind, { label: 'find overlay target', timeout: 8000 });
    const findCdp = track(await connectTarget(findTargetInfo, 'find overlay'));
    await waitFor(async () => (await findCdp.evaluate(`document.readyState === 'complete' && !!document.querySelector('#findInput')`)) === true, { label: 'find overlay DOM' });
    await findCdp.evaluate(`(() => { const input = document.querySelector('#findInput'); input.value = 'needle'; input.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await waitFor(async () => (await findCdp.evaluate(`document.querySelector('#findCount').textContent`)) === '1/2', { label: 'find reports 1/2 matches', timeout: 8000 });
    await findCdp.evaluate(`document.querySelector('#findNext').click()`);
    await waitFor(async () => (await findCdp.evaluate(`document.querySelector('#findCount').textContent`)) === '2/2', { label: 'find next moves to 2/2' });
    await findCdp.evaluate(`(() => { const input = document.querySelector('#findInput'); input.value = 'no-such-token-xyz'; input.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await waitFor(async () => (await findCdp.evaluate(`document.querySelector('#findCount').textContent`)) === '1/0', { label: 'find reports no results as 1/0' });
    assertEqual(await findCdp.evaluate(`document.querySelector('#findCount').classList.contains('no-results')`), true, 'no-results styling applied');
    ok('Ctrl+F opens find overlay, counts matches (1/2 -> 2/2) and shows 1/0 for no results');
    await findCdp.evaluate(`document.querySelector('#findClose').click()`);
    await delay(250);
    await chord(localCdp, 'f', { ctrl: true });
    await waitFor(async () => (await findCdp.evaluate(`document.querySelector('#findInput').value`)) === '', { label: 'find reopened with cleared query', timeout: 8000 });
    ok('closing and reopening find clears the previous query');
    await findCdp.evaluate(`document.querySelector('#findClose').click()`);

    // ------------------------------------------------------------------
    console.log('12. Incognito window');
    const shellTargetsBefore = (await getTargets(cdpPort)).filter(isShell);
    await shell.evaluate(`window.browserAPI.command({ type: 'window:incognito' }); true`);
    const incognitoShellTarget = await waitFor(async () => {
      const shells = (await getTargets(cdpPort)).filter(isShell);
      return shells.find((item) => item.id !== shellTarget.id) || null;
    }, { label: 'incognito window shell', timeout: 8000 });
    const incognitoShell = track(await connectTarget(incognitoShellTarget, 'incognito shell'));
    await waitFor(async () => (await incognitoShell.evaluate(`document.querySelectorAll('.tab').length`)) === 1, { label: 'incognito window has one tab' });
    const incognitoInfo = await incognitoShell.evaluate(`({ cls: document.body.className, incognito: document.body.classList.contains('incognito'), title: document.title, tabSearchTitle: document.querySelector('#tabSearchBtn').title, menuProfile: null })`);
    assertEqual(incognitoInfo.incognito, true, 'incognito body class');
    assert(incognitoInfo.tabSearchTitle.toLowerCase().includes('incognito'), 'tab strip shows incognito indicator');
    assertEqual(shellTargetsBefore.length, 1, 'exactly one normal window before opening incognito');
    await screenshot(incognitoShell, 'smoke-incognito-shell.png');
    ok('New Incognito window opens with private chrome', incognitoInfo.tabSearchTitle);
    // Incognito has no media-engagement history: audible autoplay stays blocked
    // until a real user gesture, like Chrome's policy for unfamiliar origins.
    const incognitoAutoplayUrl = `http://127.0.0.1:${sitePort}/autoplay?incognito=1`;
    await incognitoShell.evaluate(`window.browserAPI.command({ type: 'nav:go', input: ${JSON.stringify(incognitoAutoplayUrl)} }); true`);
    const incognitoAutoplayTarget = await tabTarget(cdpPort, (item) => item.url === incognitoAutoplayUrl, 'incognito autoplay page');
    const incognitoAutoplayTab = track(await connectTarget(incognitoAutoplayTarget, 'incognito autoplay'));
    await waitFor(async () => (await incognitoAutoplayTab.evaluate(`window.__autoplayState`)) === 'blocked:NotAllowedError', { label: 'incognito audible autoplay blocked', timeout: 10000 });
    assertEqual(await incognitoAutoplayTab.evaluate(`window.__tone.paused`), true, 'incognito media paused until click');
    await trustedClick(incognitoAutoplayTab, '#playTone');
    await waitFor(async () => (await incognitoAutoplayTab.evaluate(`window.__autoplayState`)) === 'played', { label: 'incognito gesture starts media', timeout: 10000 });
    ok('Unengaged incognito media waits for a user gesture');
    await incognitoShell.evaluate(`window.browserAPI.command({ type: 'window:close' }); true`).catch(() => {});
    await waitFor(async () => (await getTargets(cdpPort)).filter(isShell).length === 1, { label: 'incognito window closed', timeout: 8000 });
    ok('closing incognito window leaves the normal window open');

    // ------------------------------------------------------------------
    console.log('13. New capabilities: compression, favicon cache, translate, passwords, safety, AI, updates, permissions, downloads, extensions');
    // --- Tab compression: many tabs shrink smoothly before the strip scrolls.
    const baseTabCount = await shell.evaluate(`document.querySelectorAll('.tab').length`);
    const baseTabIds = await shell.evaluate(`[...document.querySelectorAll('.tab')].map((node) => node.dataset.id)`);
    for (let i = 0; i < 9; i += 1) {
      await shell.evaluate(`window.browserAPI.command({ type: 'tab:new', background: true }); true`);
    }
    await waitFor(async () => (await shell.evaluate(`document.querySelectorAll('.tab').length`)) === baseTabCount + 9, { label: 'background tabs created' });
    const compression = await shell.evaluate(`(() => {
      const active = document.querySelector('.tab.active');
      const strip = document.querySelector('#titlebar');
      return { width: active.getBoundingClientRect().width, count: document.querySelectorAll('.tab').length, overflow: strip.scrollWidth - strip.clientWidth };
    })()`);
    assert(compression.width < 240 && compression.width >= 46, `tab width compressed (${compression.width})`);
    assert(compression.overflow <= 1, `tab strip does not overflow yet (${compression.overflow})`);
    const addedTabIds = await shell.evaluate(`[...document.querySelectorAll('.tab')].map((node) => node.dataset.id).filter((id) => !${JSON.stringify(baseTabIds)}.includes(id))`);
    await shell.evaluate(`(() => { for (const id of ${JSON.stringify(addedTabIds)}) window.browserAPI.command({ type: 'tab:close', id }); return true; })()`);
    await waitFor(async () => (await shell.evaluate(`document.querySelectorAll('.tab').length`)) === baseTabCount, { label: 'background tabs closed' });
    ok('tab strip compresses many tabs before scrolling', `${compression.count} tabs at ${Math.round(compression.width)}px each`);

    // --- Favicon cache: real favicon from the local site renders on History.
    await shell.evaluate(`window.browserAPI.command({ type: 'tab:new', url: 'chrome://history/' }); true`);
    const favHistoryTarget = await tabTarget(cdpPort, (item) => item.url.startsWith('rattle://history'), 'history page for favicon check');
    const favHistory = track(await connectTarget(favHistoryTarget, 'history favicon'));
    await waitFor(async () => (await favHistory.evaluate(`[...document.querySelectorAll('.favicon-icon img')].some((img) => img.src.startsWith('data:image') && img.naturalWidth > 0)`)) === true, { label: 'cached favicon rendered on history', timeout: 10000 });
    ok('real site favicon cached and rendered on History');

    // --- Translate page via the local mock endpoint.
    await shell.evaluate(`window.browserAPI.command({ type: 'tab:new', url: ${JSON.stringify(`${siteUrl}translate-page`)} }); true`);
    const trTarget = await tabTarget(cdpPort, (item) => item.url === `${siteUrl}translate-page`, 'translate page target');
    const trTab = track(await connectTarget(trTarget, 'translate page'));
    await waitFor(async () => (await trTab.evaluate(`document.querySelector('#trTitle')?.textContent`)) === 'Hello world', { label: 'translate page ready' });
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#translateBtn').hidden === false`)) === true, { label: 'translate button visible' });
    await shell.evaluate(`document.querySelector('#translateBtn').click(); true`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#translateBubble').hidden === false`)) === true, { label: 'translate bubble open' });
    await shell.evaluate(`(() => { const select = document.querySelector('#translateLang'); select.value = 'es'; select.dispatchEvent(new Event('change', { bubbles: true })); document.querySelector('#translateGo').click(); return true; })()`);
    await waitFor(async () => (await trTab.evaluate(`document.querySelector('#trTitle')?.textContent`)).startsWith('Hola '), { label: 'page translated', timeout: 10000 });
    const translatedTitle = await trTab.evaluate(`document.querySelector('#trTitle').textContent`);
    assertEqual(translatedTitle, 'Hola Hello world', 'translated heading text');
    await shell.evaluate(`(() => { const btn = document.querySelector('#translateRestore'); if (btn && !btn.hidden) btn.click(); return true; })()`);
    await waitFor(async () => (await trTab.evaluate(`document.querySelector('#trTitle')?.textContent`)) === 'Hello world', { label: 'original page restored', timeout: 8000 });
    ok('Translate translates page text and restores the original', translatedTitle);

    // --- Password Manager page: add a password and verify encrypted storage.
    await shell.evaluate(`window.browserAPI.command({ type: 'tab:new', url: 'rattle://password-manager/' }); true`);
    const pwTarget = await tabTarget(cdpPort, (item) => item.url.includes('password'), 'password manager target');
    const pwTab = track(await connectTarget(pwTarget, 'password manager'));
    await waitFor(async () => (await pwTab.evaluate(`document.readyState === 'complete' && (document.querySelector('#pwSummary')?.textContent || '').includes('saved password')`)) === true, { label: 'password manager rendered' });
    await pwTab.evaluate(`(() => {
      document.querySelector('#pwAddBtn').click();
      document.querySelector('#pwSite').value = 'https://example.com';
      document.querySelector('#pwUsername').value = 'smoke@example.com';
      document.querySelector('#pwPassword').value = 's3cret-smoke-pw';
      document.querySelector('#pwForm').requestSubmit();
      return true;
    })()`);
    await waitFor(async () => (await pwTab.evaluate(`document.querySelector('#pwList')?.textContent || ''`)).includes('smoke@example.com'), { label: 'saved password listed', timeout: 8000 });
    ok('Password Manager page saves a login entry');

    // --- Safe Browsing warning and continue bypass for a seeded threat URL.
    await shell.evaluate(`window.browserAPI.command({ type: 'tab:new', url: ${JSON.stringify(phishUrl)} }); true`);
    const safetyTarget = await tabTarget(cdpPort, (item) => item.url.startsWith('rattle://safe-browsing'), 'safe browsing warning target');
    const safetyTab = track(await connectTarget(safetyTarget, 'safe browsing'));
    await waitFor(async () => (await safetyTab.evaluate(`document.querySelector('#sbTitle')?.textContent === 'Deceptive site ahead' && document.querySelector('#sbUrl')?.textContent === ${JSON.stringify(phishUrl)}`)) === true, { label: 'safe browsing warning rendered' });
    const safetyUrlShown = await safetyTab.evaluate(`document.querySelector('#sbUrl').textContent`);
    assertEqual(safetyUrlShown, phishUrl, 'warning shows blocked URL');
    await safetyTab.evaluate(`document.querySelector('#sbContinue').click(); true`);
    await waitFor(async () => (await safetyTab.evaluate(`location.href`)) === phishUrl, { label: 'continue bypass navigates to site', timeout: 10000 });
    await waitFor(async () => (await safetyTab.evaluate(`document.querySelector('#bypassTitle')?.textContent || ''`)) === 'Bypassed warning', { label: 'bypassed site loads' });
    ok('Safe Browsing blocks a listed URL before load and Continue bypass works');

    // --- AI Mode with a local OpenAI-compatible mock.
    await shell.evaluate(`window.browserAPI.command({ type: 'tab:new', url: 'rattle://ai-mode/' }); true`);
    const aiTarget = await tabTarget(cdpPort, (item) => item.url.includes('ai-mode'), 'ai mode target');
    const aiTab = track(await connectTarget(aiTarget, 'ai mode'));
    await waitFor(async () => (await aiTab.evaluate(`document.readyState === 'complete' && document.querySelector('#aiModel')?.value === 'gemini-2.5-flash'`)) === true, { label: 'AI Mode page rendered' });
    await aiTab.evaluate(`(() => {
      const provider = document.querySelector('#aiProvider');
      provider.value = 'openai';
      provider.dispatchEvent(new Event('change', { bubbles: true }));
      document.querySelector('#aiModel').value = 'mock-model';
      document.querySelector('#aiEndpoint').value = ${JSON.stringify(`http://127.0.0.1:${sitePort}/openai/chat/completions`)};
      document.querySelector('#aiApiKey').value = 'smoke-key-12345';
      document.querySelector('#aiSave').click();
      return true;
    })()`);
    await waitFor(async () => (await aiTab.evaluate(`document.querySelector('#aiSetup').hidden`)) === true, { label: 'AI settings saved', timeout: 8000 });
    await aiTab.evaluate(`(() => { document.querySelector('#aiInput').value = 'Hello AI'; document.querySelector('#aiForm').requestSubmit(); return true; })()`);
    await waitFor(async () => (await aiTab.evaluate(`document.querySelector('#aiMessages')?.textContent || ''`)).includes('Mock AI reply: Hello AI'), { label: 'AI reply rendered', timeout: 10000 });
    ok('AI Mode calls a configured OpenAI-compatible endpoint and renders the reply');

    // --- Update service check against a local JSON feed.
    await shell.evaluate(`window.browserAPI.command({ type: 'tab:new', url: 'chrome://version/' }); true`);
    const versionTarget = await tabTarget(cdpPort, (item) => item.url.includes('version'), 'version page target');
    const versionTab = track(await connectTarget(versionTarget, 'version page'));
    await waitFor(async () => (await versionTab.evaluate(`document.readyState === 'complete' && document.querySelectorAll('#versionRows .kv-row').length > 0`)) === true, { label: 'version page rendered' });
    await versionTab.evaluate(`document.querySelector('#checkUpdatesBtn').click(); true`);
    await waitFor(async () => (await versionTab.evaluate(`document.querySelector('#versionNote')?.textContent || ''`)).includes('9.9.9 is available'), { label: 'update check finds 9.9.9', timeout: 10000 });
    assertEqual(await versionTab.evaluate(`document.querySelector('#downloadUpdateBtn').hidden`), false, 'download update button shown');
    ok('Update service reports an available version from the configured feed');

    // --- Chrome default permissions: notification requests are quietly denied
    // (no big prompt); geolocation still shows the Chrome-style permission chip.
    await shell.evaluate(`window.browserAPI.command({ type: 'tab:new', url: ${JSON.stringify(`http://127.0.0.1:${sitePort}/api/perms`)} }); true`);
    const permsTarget = await tabTarget(cdpPort, (item) => item.url.endsWith('/api/perms'), 'permissions test page');
    const permsTab = track(await connectTarget(permsTarget, 'permissions page'));
    await waitFor(async () => (await permsTab.evaluate(`typeof window.askNotify === 'function'`)) === true, { label: 'permissions page ready' });
    await permsTab.evaluate(`window.askNotify(); true`);
    await waitFor(async () => (await permsTab.evaluate(`window.__permResult`)) === 'denied', { label: 'notification permission quietly denied', timeout: 8000 });
    assertEqual(await shell.evaluate(`document.querySelector('#permissionPrompt').hidden`), true, 'no notification permission prompt shown');
    await permsTab.evaluate(`window.askGeo(); true`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#permissionPrompt').hidden === false`)) === true, { label: 'geolocation permission chip shown', timeout: 8000 });
    const permissionTitle = await shell.evaluate(`document.querySelector('#permissionTitle').textContent`);
    assert(permissionTitle.includes('wants to know your location'), `permission chip title (${permissionTitle})`);
    await shell.evaluate(`document.querySelector('#permissionBlock').click(); true`);
    await waitFor(async () => (await permsTab.evaluate(`window.__geoResult`)) === 'denied', { label: 'geolocation permission blocked', timeout: 8000 });
    ok('notifications are quietly denied like Chrome and permission chip blocks geolocation', permissionTitle);

    // --- Screen-share picker: a real getDisplayMedia call must first show the
    // Chrome-style permission chip, then (after Allow) the picker modal. The
    // user must always pick what to share — never silently pick a screen.
    await shell.evaluate(`window.browserAPI.command({ type: 'tab:new', url: ${JSON.stringify(`http://127.0.0.1:${sitePort}/api/screenshare`)} }); true`);
    const shareTarget = await tabTarget(cdpPort, (item) => item.url.endsWith('/api/screenshare'), 'screen-share test page');
    const shareTab = track(await connectTarget(shareTarget, 'screen-share page'));
    await waitFor(async () => (await shareTab.evaluate(`!!document.querySelector('#askShareBtn')`)) === true, { label: 'screen-share page ready' });
    // getDisplayMedia only starts from a trusted user gesture; a synthetic
    // page-dispatched click is not trusted, so click the button via CDP.
    await trustedClick(shareTab, '#askShareBtn');
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#permissionPrompt').hidden === false`)) === true, { label: 'display-capture permission chip shown', timeout: 10000 });
    const chipTitle = await shell.evaluate(`document.querySelector('#permissionTitle').textContent`);
    assert(chipTitle.includes('share your screen'), `permission chip names the share action (${chipTitle})`);
    await shell.evaluate(`document.querySelector('#permissionAllow').click(); true`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#screenSharePicker').hidden === false`)) === true, { label: 'screen-share picker shown', timeout: 10000 });
    const pickerInfo = await shell.evaluate(`(() => {
      const picker = document.querySelector('#screenSharePicker');
      const detail = document.querySelector('#screenShareDetail')?.textContent || '';
      const tabs = [...document.querySelectorAll('#screenShareTabs .screen-share-source')].map((node) => node.textContent);
      return { title: document.querySelector('#screenShareTitle')?.textContent, detail, tabs, confirmDisabled: document.querySelector('#screenShareConfirm')?.disabled };
    })()`);
    assert(pickerInfo && /wants to share|Share your screen/i.test(pickerInfo.title + ' ' + pickerInfo.detail), 'picker shows the requesting origin context');
    assert(pickerInfo.tabs.length >= 1, 'picker lists at least the tab that made the request');
    assert(pickerInfo.confirmDisabled === true, 'Share button stays disabled until the user picks a source');
    await shell.evaluate(`document.querySelector('#screenShareCancel').click(); true`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#screenSharePicker').hidden`)) === true, { label: 'screen-share picker dismissed by Cancel', timeout: 5000 });
    // The cancelled request resolves the page's getDisplayMedia promise with a denial.
    await waitFor(async () => (await shareTab.evaluate(`String(window.__shareResult).startsWith('denied')`)) === true, { label: 'getDisplayMedia denied after cancel', timeout: 10000 });
    const shareResult = await shareTab.evaluate(`window.__shareResult`);
    assert(String(shareResult).startsWith('denied'), `getDisplayMedia resolves to a denial, not a silent capture (got ${shareResult})`);
    ok('screen-share permission chip then picker opens on getDisplayMedia and cancel denies the request', `result=${shareResult}`);
    // --- Grant path: the same page re-requests the share. The display-capture
    // permission is remembered as allowed, so the chip is skipped and the picker
    // opens directly. The user picks a tab source, confirms, and the share
    // starts — the page resolves granted and the picker shows the Stop state.
    await trustedClick(shareTab, '#askShareBtn');
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#screenSharePicker').hidden === false`)) === true, { label: 'grant-path picker shown', timeout: 10000 });
    const grantTabSource = await shell.evaluate(`[...document.querySelectorAll('#screenShareTabs .screen-share-source')].map((node) => node.dataset.id).pop() || null`);
    assert(grantTabSource, 'grant path: picker lists a tab source');
    await shell.evaluate(`document.querySelector('#screenShareTabs .screen-share-source').click(); true`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#screenShareConfirm').disabled === false`)) === true, { label: 'grant-path confirm enabled', timeout: 5000 });
    await shell.evaluate(`document.querySelector('#screenShareConfirm').click(); true`);
    await waitFor(async () => (await shareTab.evaluate(`window.__shareResult`)) === 'granted', { label: 'grant-path getDisplayMedia resolved granted', timeout: 10000 });
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#screenShareStop').hidden === false`)) === true, { label: 'grant-path sharing state shown', timeout: 5000 });
    const sharingTitle = await shell.evaluate(`document.querySelector('#screenShareTitle').textContent`);
    assert(String(sharingTitle).includes('Screen sharing'), `grant-path sharing state title (${sharingTitle})`);
    await shell.evaluate(`document.querySelector('#screenShareStop').click(); true`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#screenSharePicker').hidden`)) === true, { label: 'grant-path picker dismissed by Stop', timeout: 5000 });
    ok('screen-share grant path: tab source picked, share started, Stop dismisses the picker', 'granted');
    // Close the test tab so the suite's later tab-count assertions stay exact.
    await shell.evaluate(`(() => { const tab = [...document.querySelectorAll('.tab')].find((node) => (node.dataset.url || '').endsWith('/api/screenshare')); if (tab) window.browserAPI.command({ type: 'tab:close', id: tab.dataset.id }); return true; })()`);
    await waitFor(async () => (await shell.evaluate(`[...document.querySelectorAll('.tab')].some((node) => (node.dataset.url || '').endsWith('/api/screenshare'))`)) === false, { label: 'screen-share test tab closed', timeout: 8000 });

    // --- Dangerous download prompt: executable is quarantined until Keep.
    await shell.evaluate(`window.browserAPI.command({ type: 'tab:new', url: ${JSON.stringify(`${siteUrl}dangerous`)} }); true`);
    await waitFor(async () => (await shell.evaluate(`document.querySelector('#dangerPrompt').hidden === false`)) === true, { label: 'dangerous download prompt shown', timeout: 10000 });
    const dangerTitle = await shell.evaluate(`document.querySelector('#dangerDetail').textContent`);
    assert(dangerTitle.includes('smoke-danger.exe'), `danger prompt names file (${dangerTitle})`);
    assertEqual(fs.existsSync(path.join(DOWNLOAD_DIR, 'smoke-danger.exe')), false, 'dangerous file not placed in Downloads before decision');
    await shell.evaluate(`document.querySelector('#dangerKeep').click(); true`);
    await waitFor(async () => fs.existsSync(path.join(DOWNLOAD_DIR, 'smoke-danger.exe')), { label: 'kept dangerous download saved', timeout: 8000 });
    ok('dangerous executable download is quarantined and saved only after Keep', dangerTitle);

    // --- Extension store rejects an invalid ID with an inline error.
    await shell.evaluate(`window.browserAPI.command({ type: 'tab:new', url: 'rattle://extensions/' }); true`);
    const extTarget = await tabTarget(cdpPort, (item) => item.url.startsWith('rattle://extensions'), 'extensions page target');
    const extTab = track(await connectTarget(extTarget, 'extensions page'));
    await waitFor(async () => (await extTab.evaluate(`document.readyState === 'complete' && !!document.querySelector('#storeInput') && !!document.querySelector('#storeForm')`)) === true, { label: 'extensions page rendered' });
    await extTab.evaluate(`(() => { document.querySelector('#storeInput').value = 'not-a-valid-id'; document.querySelector('#storeForm').requestSubmit(); return true; })()`);
    await waitFor(async () => (await extTab.evaluate(`!document.querySelector('#storeStatus').hidden && document.querySelector('#storeStatus').classList.contains('error')`)) === true, { label: 'invalid store ID error shown', timeout: 8000 });
    ok('extension store form validates Chrome Web Store IDs inline');

    // --- Autoplay parity: an engaged site navigated in the same tab may
    // autoplay (YouTube behaviour), but a link/bookmark opened in a new tab
    // must wait for a user gesture like Chrome.
    const autoplayUrl = `http://127.0.0.1:${sitePort}/autoplay`;
    await shell.evaluate(`window.browserAPI.command({ type: 'nav:go', input: ${JSON.stringify(autoplayUrl)} }); true`);
    const autoplayTarget = await tabTarget(cdpPort, (item) => item.url === autoplayUrl, 'same-tab autoplay page');
    const autoplayTab = track(await connectTarget(autoplayTarget, 'autoplay engaged'));
    await waitFor(async () => (await autoplayTab.evaluate(`window.__autoplayState`)) === 'played', { label: 'engaged same-tab autoplay allowed', timeout: 10000 });
    ok('Chrome media-engaged same-tab navigation can start audible playback');

    const newTabAutoplayUrl = `${autoplayUrl}?newtab=1`;
    await shell.evaluate(`window.browserAPI.command({ type: 'tab:new', url: ${JSON.stringify(newTabAutoplayUrl)}, background: true }); true`);
    const newAutoplayTarget = await tabTarget(cdpPort, (item) => item.url === newTabAutoplayUrl, 'new-tab autoplay page');
    const newAutoplayTab = track(await connectTarget(newAutoplayTarget, 'autoplay new tab'));
    await waitFor(async () => (await newAutoplayTab.evaluate(`window.__autoplayState`)) === 'blocked:NotAllowedError', { label: 'new-tab audible autoplay rejected while background', timeout: 10000 });
    await delay(600);
    const deferredState = await newAutoplayTab.evaluate(`({ state: window.__autoplayState, paused: window.__tone.paused })`);
    assertEqual(deferredState.state, 'blocked:NotAllowedError', 'new-tab audible play request is rejected like Chrome, not started');
    assertEqual(deferredState.paused, true, 'new-tab video/audio stays paused while in background');
    ok('Opening a video in a background tab does not play audio/video');
    // Switching to the tab must NOT start playback automatically; the first
    // user gesture in the page releases the queued play request.
    await waitFor(async () => (await shell.evaluate(`[...document.querySelectorAll('.tab')].some((node) => (node.dataset.url || '').includes('newtab=1'))`)) === true, { label: 'new autoplay tab in tab strip', timeout: 8000 });
    await shell.evaluate(`(() => { const tab = [...document.querySelectorAll('.tab')].find((node) => (node.dataset.url || '').includes('newtab=1')); if (!tab) return false; tab.click(); return true; })()`);
    await waitFor(async () => (await shell.evaluate(`[...document.querySelectorAll('.tab')].some((node) => node.classList.contains('active') && (node.dataset.url || '').includes('newtab=1'))`)) === true, { label: 'new autoplay tab activated' });
    await delay(800);
    const activatedDeferredState = await newAutoplayTab.evaluate(`({ state: window.__autoplayState, paused: window.__tone.paused })`);
    assertEqual(activatedDeferredState.state, 'blocked:NotAllowedError', 'new-tab play request is not started by tab activation alone');
    assertEqual(activatedDeferredState.paused, true, 'new-tab media stays paused after switching to it until user interaction');
    ok('Activating a link-opened new tab does not autoplay media');
    // Untrusted synthetic events (as dispatched by page scripts or extension
    // executeJavaScript) must not unlock autoplay; only real browser input does.
    await newAutoplayTab.evaluate(`(() => { window.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); const button = document.querySelector('#playTone'); if (button) button.click(); return true; })()`);
    await delay(400);
    const syntheticState = await newAutoplayTab.evaluate(`({ state: window.__autoplayState, paused: window.__tone.paused })`);
    assertEqual(syntheticState.state, 'blocked:NotAllowedError', 'synthetic events do not start the blocked play request');
    assertEqual(syntheticState.paused, true, 'synthetic events do not start playback');
    ok('Synthetic page events do not unlock queued playback');
    await trustedClick(newAutoplayTab, '#playTone');
    await waitFor(async () => (await newAutoplayTab.evaluate(`window.__autoplayState`)) === 'played', { label: 'new-tab media plays after trusted user gesture', timeout: 10000 });
    ok('Trusted user gesture in an activated new tab starts queued playback');

    // A link opened in a foreground new tab must not start audible playback on
    // its own; the first user gesture releases the queued play request.
    const fgAutoplayUrl = `${autoplayUrl}?newtabfg=1`;
    await shell.evaluate(`window.browserAPI.command({ type: 'tab:new', url: ${JSON.stringify(fgAutoplayUrl)} }); true`);
    const fgAutoplayTarget = await tabTarget(cdpPort, (item) => item.url === fgAutoplayUrl, 'foreground new-tab autoplay page');
    const fgAutoplayTab = track(await connectTarget(fgAutoplayTarget, 'autoplay new foreground tab'));
    await waitFor(async () => (await fgAutoplayTab.evaluate(`window.__autoplayState`)) === 'blocked:NotAllowedError', { label: 'foreground new-tab audible autoplay is rejected until gesture', timeout: 10000 });
    await delay(600);
    const fgDeferredState = await fgAutoplayTab.evaluate(`({ state: window.__autoplayState, paused: window.__tone.paused })`);
    assertEqual(fgDeferredState.state, 'blocked:NotAllowedError', 'foreground new-tab play request is rejected, not started');
    assertEqual(fgDeferredState.paused, true, 'foreground new-tab media stays paused until user interaction');
    ok('Opening a video link in a foreground new tab does not autoplay');
    await trustedClick(fgAutoplayTab, '#playTone');
    await waitFor(async () => (await fgAutoplayTab.evaluate(`window.__autoplayState`)) === 'played', { label: 'foreground new-tab media plays after trusted user gesture', timeout: 10000 });
    ok('First user gesture in a foreground new tab starts queued playback');
    const fgTabId = await shell.evaluate(`(() => { const tab = [...document.querySelectorAll('.tab')].find((node) => (node.dataset.url || '').includes('newtabfg=1')); return tab ? tab.dataset.id : null; })()`);
    if (fgTabId) await shell.evaluate(`window.browserAPI.command({ type: 'tab:close', id: ${JSON.stringify(fgTabId)} }); true`);

    // A new window with an engaged site URL follows Chrome's profile-wide
    // media engagement (normal playback, no forced paused/play-overlay state).
    const newWindowAutoplayUrl = `${autoplayUrl}?newwindow=1`;
    const shellIdsBefore = new Set((await getTargets(cdpPort)).filter(isShell).map((item) => item.id));
    await shell.evaluate(`window.browserAPI.command({ type: 'window:new-url', url: ${JSON.stringify(newWindowAutoplayUrl)} }); true`);
    const newWindowTabTarget = await tabTarget(cdpPort, (item) => item.url === newWindowAutoplayUrl, 'new-window engaged autoplay page');
    const newWindowTab = track(await connectTarget(newWindowTabTarget, 'autoplay new window'));
    await waitFor(async () => (await newWindowTab.evaluate(`window.__autoplayState`)) === 'played', { label: 'new-window engaged autoplay allowed', timeout: 12000 });
    ok('New window navigation keeps Chrome media-engagement autoplay (no forced play overlay)');
    const newWindowShellTarget = await findTarget(cdpPort, (item) => isShell(item) && !shellIdsBefore.has(item.id), { label: 'new window shell' });
    const newWindowShell = track(await connectTarget(newWindowShellTarget, 'shell new window'));
    await newWindowShell.evaluate(`window.browserAPI.command({ type: 'window:close' }); true`).catch(() => {});
    await waitFor(async () => !(await getTargets(cdpPort)).some((item) => item.id === newWindowShellTarget.id || item.id === newWindowTabTarget.id), { label: 'new window closed' });

    // ------------------------------------------------------------------
    console.log('14. Clean up');
    await shell.evaluate(`window.browserAPI.command({ type: 'window:exit' }); true`).catch(() => {});
    await waitFor(async () => childExited, { label: 'app exit', timeout: 8000 });
    ok('window:exit quits the app and persists the session');
    const profile = JSON.parse(fs.readFileSync(path.join(PROFILE_DIR, 'profile.json'), 'utf8'));
    assert(Array.isArray(profile.session.tabs) && profile.session.tabs.length >= 2, 'session tabs persisted');
    assert(profile.history.some((entry) => entry.url === siteUrl), 'local site recorded in history');
    ok('profile.json contains session and history', `${profile.session.tabs.length} tabs, ${profile.history.length} history entries`);
    const localFavicon = Object.entries(profile.favicons || {}).find(([host, entry]) => host === '127.0.0.1' && entry && /^data:image\/png;base64,/i.test(entry.data || ''));
    assert(Boolean(localFavicon), 'favicon cache persisted a data: URL for the local site');
    const vaultPath = path.join(PROFILE_DIR, 'passwords.enc');
    assert(fs.existsSync(vaultPath), 'password vault file created');
    const vaultText = fs.readFileSync(vaultPath, 'utf8');
    const vaultEnvelope = JSON.parse(vaultText);
    assertEqual(vaultEnvelope.encrypted, true, 'password vault envelope is encrypted');
    assert(!vaultText.includes('s3cret-smoke-pw') && !vaultText.includes('smoke@example.com'), 'passwords.enc does not contain plaintext credentials');
    assertEqual(profile.ai.provider, 'openai', 'AI provider persisted');
    assertEqual(profile.ai.model, 'mock-model', 'AI model persisted');
    assert(String(profile.ai.endpoint || '').includes('/openai/chat/completions'), 'AI endpoint persisted');
    const aiKeyPath = path.join(PROFILE_DIR, 'ai-key.enc');
    assert(fs.existsSync(aiKeyPath), 'AI key file created');
    const aiKeyRaw = fs.readFileSync(aiKeyPath);
    assert(!aiKeyRaw.includes(Buffer.from('smoke-key-12345')), 'AI key file does not contain the plaintext key');
    ok('profile.json persists favicon cache and AI config; vault + AI key files contain no plaintext secrets');

    // ------------------------------------------------------------------
    console.log('15. Chrome default startup, Restore tabs prompt and declarativeNetRequest ad blocking');
    const restorableSaved = profile.session.tabs.filter((tab) => !/^rattle:\/\/(newtab|unknown)/i.test(tab.url || '')).length;
    // Seed a small MV3 ad-blocker-style extension into <userData>/extensions so the
    // second launch restores it through the real extension path. Its static ruleset
    // blocks /dnr-blocked.js; its service worker adds a dynamic rule for
    // /dnr-dynamic.js. Both should be enforced by the main-process DNR engine.
    const dnrExtDir = path.join(PROFILE_DIR, 'extensions', 'dnrsmoke');
    fs.mkdirSync(dnrExtDir, { recursive: true });
    fs.writeFileSync(path.join(dnrExtDir, 'manifest.json'), JSON.stringify({
      manifest_version: 3,
      name: 'Rattle DNR Smoke',
      version: '1.0',
      description: 'Declarative Net Request smoke fixture',
      permissions: ['declarativeNetRequest', 'tabs', 'cookies', 'downloads', 'scripting'],
      host_permissions: ['<all_urls>'],
      background: { service_worker: 'sw.js' },
      declarative_net_request: {
        rule_resources: [{ id: 'smoke_static', enabled: true, path: 'rules.json' }],
      },
    }, null, 2));
    fs.writeFileSync(path.join(dnrExtDir, 'rules.json'), JSON.stringify([
      { id: 1, priority: 1, action: { type: 'block' }, condition: { urlFilter: '/dnr-blocked.js', resourceTypes: ['script'] } },
    ], null, 2));
    fs.writeFileSync(path.join(dnrExtDir, 'sw.js'), `chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [2],
      addRules: [{ id: 2, priority: 1, action: { type: 'block' }, condition: { urlFilter: '/dnr-dynamic.js', resourceTypes: ['script'] } }],
    }).catch(() => {});
    chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
      Promise.all([chrome.tabs.query({}), chrome.tabs.get(tabId).catch(() => null)])
        .then(([tabs, removedTab]) => fetch('http://127.0.0.1:${sitePort}/extension-events', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tabId, removeInfo, remaining: tabs.map((tab) => tab.id), removedTab: removedTab || null }),
        }))
        .catch(() => {});
    });\n    const reportDownload = (payload) => fetch('http://127.0.0.1:${sitePort}/extension-events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).catch(() => {});
    const cookieUrl = 'http://127.0.0.1:${sitePort}/cookie-smoke';
    const cookieDetails = { url: cookieUrl, name: 'rattleSmokeCookie' };
    chrome.cookies.onChanged.addListener((change) => {
      if (change && change.cookie && change.cookie.name === 'rattleSmokeCookie') {
        reportDownload({ type: 'extension-cookie-changed', change });
      }
    });
    Promise.resolve()
      .then(() => chrome.cookies.set({ ...cookieDetails, value: 'cookie-ok', path: '/' }))
      .then(() => chrome.cookies.get(cookieDetails))
      .then((cookie) => {
        reportDownload({ type: 'extension-cookie-get', cookie });
        return new Promise((resolve) => chrome.cookies.get(cookieDetails, resolve));
      })
      .then((callbackCookie) => {
        reportDownload({ type: 'extension-cookie-callback', cookie: callbackCookie });
        return chrome.cookies.getAll(cookieDetails);
      })
      .then((cookies) => {
        reportDownload({ type: 'extension-cookie-all', cookies });
        return chrome.cookies.remove(cookieDetails);
      })
      .then(() => chrome.cookies.get(cookieDetails))
      .then((cookie) => reportDownload({ type: 'extension-cookie-removed', cookie }))
      .catch((error) => reportDownload({ type: 'extension-cookie-error', error: String(error) }));
    chrome.downloads.onChanged.addListener((delta) => {
      if (delta.danger && delta.danger.current === 'accepted') {
        reportDownload({ type: 'extension-danger-changed', delta });
      }
    });
    const waitForDownloadState = async (id, state) => {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const items = await chrome.downloads.search({ id });
        if (items[0] && items[0].state === state) return items;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error('Download ' + id + ' did not reach ' + state);
    };
    Promise.resolve()
      .then(() => chrome.downloads.download({
        url: 'http://127.0.0.1:${sitePort}/extension-download-redirect',
        filename: 'extension-smoke.txt',
        directory: ${JSON.stringify(DOWNLOAD_DIR)},
        conflictAction: 'uniquify',
        headers: { 'X-Rattle-Smoke': 'header-ok' },
      }))
      .then(async (id) => {
        await waitForDownloadState(id, 'complete');
        const items = await chrome.downloads.search({ id });
        reportDownload({ type: 'extension-download', id, items });
        const icon = await chrome.downloads.getFileIcon(id, { size: 'small' });
        reportDownload({ type: 'extension-file-icon', id, icon });
        const safeItem = items[0];
        const filenameMatches = await chrome.downloads.search({ filename: safeItem.filename });
        const urlMatches = await chrome.downloads.search({ url: safeItem.url });
        const termMatches = await chrome.downloads.search({ query: ['EXTENSION-SMOKE', '-extension-danger'] });
        const allMatches = await chrome.downloads.search({ limit: 0 });
        const sortedMatches = await chrome.downloads.search({ orderBy: ['-startTime'], limit: 1 });
        reportDownload({
          type: 'extension-download-query',
          id,
          filenameIds: filenameMatches.map((item) => item.id),
          urlIds: urlMatches.map((item) => item.id),
          termIds: termMatches.map((item) => item.id),
          allCount: allMatches.length,
          sortedIds: sortedMatches.map((item) => item.id),
        });
        const erased = await chrome.downloads.erase({ state: 'complete', orderBy: ['-startTime'], limit: 1 });
        const remainingAfterErase = await chrome.downloads.search({ filename: safeItem.filename, limit: 0 });
        reportDownload({
          type: 'extension-download-erased',
          id,
          erased,
          remaining: remainingAfterErase.map((item) => item.id),
        });
        const dangerId = await chrome.downloads.download({
          url: 'http://127.0.0.1:${sitePort}/dangerous',
          filename: 'extension-danger.exe',
          directory: ${JSON.stringify(DOWNLOAD_DIR)},
          conflictAction: 'uniquify',
        });
        await waitForDownloadState(dangerId, 'interrupted');
        await chrome.downloads.acceptDanger(dangerId);
        const accepted = await chrome.downloads.search({ id: dangerId });
        reportDownload({ type: 'extension-danger-accepted', id: dangerId, items: accepted });
      })
      .catch((error) => reportDownload({ type: 'extension-download-error', error: String(error) }));\n`);
    const noCookieExtDir = path.join(PROFILE_DIR, 'extensions', 'no-cookie-smoke');
    fs.mkdirSync(noCookieExtDir, { recursive: true });
    fs.writeFileSync(path.join(noCookieExtDir, 'manifest.json'), JSON.stringify({
      manifest_version: 3,
      name: 'Rattle No Cookie Smoke',
      version: '1.0',
      permissions: ['declarativeNetRequest'],
      background: { service_worker: 'sw.js' },
      declarative_net_request: {
        rule_resources: [{ id: 'no_cookie_static', enabled: true, path: 'rules.json' }],
      },
    }, null, 2));
    fs.writeFileSync(path.join(noCookieExtDir, 'rules.json'), '[]');
    fs.writeFileSync(path.join(noCookieExtDir, 'sw.js'), `
      const unauthorizedUpdates = [];
      chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
        if (unauthorizedUpdates.length < 20) {
          unauthorizedUpdates.push({
            tabId,
            changeKeys: Object.keys(changeInfo).sort(),
            tabKeys: Object.keys(tab).sort(),
            changeInfo,
            tab,
          });
        }
      });
      globalThis.__unauthorizedTabUpdates = () => unauthorizedUpdates.splice(0);
    `);
    const activeTabExtDir = path.join(PROFILE_DIR, 'extensions', 'active-tab-smoke');
    fs.mkdirSync(activeTabExtDir, { recursive: true });
    fs.writeFileSync(path.join(activeTabExtDir, 'manifest.json'), JSON.stringify({
      manifest_version: 3,
      name: 'Rattle Active Tab Smoke',
      version: '1.0',
      permissions: ['tabs', 'activeTab', 'scripting', 'cookies', 'webNavigation', 'debugger', 'notifications', 'sidePanel'],
      host_permissions: ['https://example.com/*'],
      background: { service_worker: 'sw.js' },
      action: { default_title: 'Active Tab Capture', default_icon: 'icon.png' },
    }, null, 2));
    fs.writeFileSync(path.join(activeTabExtDir, 'icon.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
    fs.writeFileSync(path.join(activeTabExtDir, 'sw.js'), '// ActiveTab capture permission probe fixture.\n');
    profile.extensions = [{
      id: 'rattleSmokeDnrExtension0000000000',
      name: 'Rattle DNR Smoke',
      version: '1.0',
      path: dnrExtDir,
      enabled: true,
      loadedAt: Date.now(),
    }, {
      id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      name: 'Rattle No Cookie Smoke',
      version: '1.0',
      path: noCookieExtDir,
      enabled: true,
      loadedAt: Date.now(),
    }, {
      id: 'cccccccccccccccccccccccccccccccc',
      name: 'Rattle Active Tab Smoke',
      version: '1.0',
      path: activeTabExtDir,
      enabled: true,
      loadedAt: Date.now(),
    }];
    // Give one saved tab a deterministic 2-entry back/forward stack so the
    // restore phase below can prove navigation history (not just tab URLs)
    // survives a restart, like Chrome's session restore.
    const historyProbeIndex = profile.session.tabs.findIndex((tab) => /^https?:\/\//i.test(tab.url || ''));
    assert(historyProbeIndex >= 0, 'a restorable http tab exists for the session-history restore check');
    // Unique query markers: the restored session holds several plain /second
    // tabs, so the seeded tab must be findable by an unambiguous URL.
    const historyBackUrl = `${siteUrl}?sessionhist=back`;
    const historyFrontUrl = `${siteUrl}second?sessionhist=front`;
    profile.session.tabs[historyProbeIndex] = {
      ...profile.session.tabs[historyProbeIndex],
      url: historyFrontUrl,
      title: 'Smoke Second',
      history: {
        entries: [
          { url: historyBackUrl, title: 'Local Smoke Site' },
          { url: historyFrontUrl, title: 'Smoke Second' },
        ],
        index: 1,
      },
    };
    fs.writeFileSync(path.join(PROFILE_DIR, 'profile.json'), JSON.stringify(profile, null, 2));
    const cdpPort2 = await freePort();
    const child2 = spawn(ELECTRON, [APP_DIR, `--remote-debugging-port=${cdpPort2}`, `--user-data-dir=${PROFILE_DIR}`], {
      env,
      stdio: ['ignore', outFd, errFd],
      windowsHide: false,
    });
    let child2Exited = false;
    child2.on('exit', () => { child2Exited = true; });
    try {
      const shellTarget2 = await findTarget(cdpPort2, isShell, { label: 'second shell window', timeout: 20000 });
      bringWindowToFront(child2.pid);
      await delay(300);
      const shell2 = track(await connectTarget(shellTarget2, 'shell restore'));
      await waitFor(async () => (await shell2.evaluate(`document.querySelectorAll('.tab').length`)) === 1, { label: 'single startup tab' });
      await waitFor(async () => (await shell2.evaluate(`document.querySelector('#restorePrompt') && document.querySelector('#restorePrompt').hidden === false`)) === true, { label: 'restore prompt visible', timeout: 12000 });
      const promptInfo = await shell2.evaluate(`(() => {
        const prompt = document.querySelector('#restorePrompt');
        const rect = prompt.getBoundingClientRect();
        return {
          title: document.querySelector('#restorePromptTitle').textContent,
          text: prompt.textContent,
          button: document.querySelector('#restoreTabsBtn').textContent,
          right: Math.round(rect.right),
          top: Math.round(rect.top),
          activeTitle: document.querySelector('.tab.active .tab-title')?.textContent || '',
        };
      })()`);
      assertEqual(promptInfo.title, 'Restore pages?', 'restore prompt title matches Chrome');
      assert(promptInfo.text.includes("Chrome didn't shut down correctly."), 'restore prompt body matches Chrome');
      assertEqual(promptInfo.button, 'Restore', 'restore button label matches Chrome');
      assertEqual(promptInfo.activeTitle, 'New Tab', 'default startup opens the New Tab page');
      assert(promptInfo.right <= 1280 && promptInfo.top > 80 && promptInfo.top < 180, 'restore prompt sits in the top-right corner');
      const migratedProfile = JSON.parse(fs.readFileSync(path.join(PROFILE_DIR, 'profile.json'), 'utf8'));
      assertEqual(migratedProfile.settings.startup, 'newtab', 'legacy Continue startup migrated to New Tab');
      assertEqual(migratedProfile.settings.restoreTabs, false, 'legacy auto-restore setting disabled');
      await shell2.evaluate(`document.querySelector('#restoreTabsBtn').click(); true`);
      await waitFor(async () => (await shell2.evaluate(`document.querySelectorAll('.tab').length`)) === restorableSaved, { label: 'previous session restored', timeout: 10000 });
      await waitFor(async () => (await shell2.evaluate(`document.querySelector('#restorePrompt').hidden`)) === true, { label: 'restore prompt hidden after restore' });
      ok('default startup opens New Tab and the top-right Restore prompt restores previous tabs', `${restorableSaved} tabs restored`);

      // The seeded tab must come back on its front entry with the full stack:
      // Back enabled, Back -> home, Forward -> /second. Assert on the active
      // tab node (not the omnibox): a synthetic CDP click leaves DOM focus in
      // the shell, which legitimately freezes the omnibox text (see tear-off
      // Back check above, which drives #backBtn the same way).
      const activeTabUrl = async () => shell2.evaluate(`document.querySelector('.tab.active')?.dataset.url || ''`);
      await shell2.evaluate(`(() => { document.querySelector('#omniboxInput')?.blur(); const node = [...document.querySelectorAll('.tab')].find((item) => item.dataset.url === ${JSON.stringify(historyFrontUrl)}); if (!node) return false; node.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); node.click(); return true; })()`);
      await waitFor(async () => (await activeTabUrl()) === historyFrontUrl, { label: 'restored history tab active on front entry', timeout: 10000 });
      await waitFor(async () => (await shell2.evaluate(`document.querySelector('#backBtn').disabled`)) === false, { label: 'Back enabled after session restore', timeout: 10000 });
      // The restored tab wakes lazily on activation; wait until its restored
      // page has actually committed before traversing, otherwise the Back
      // click can land while navigationHistory.restore() is still pending
      // and be superseded by the restore completing (button/state already
      // reflect the seeded core stack, so only the page load is pending).
      const historyFrontTarget = await tabTarget(cdpPort2, (item) => item.url === historyFrontUrl, 'restored history tab page');
      const historyFrontCdp = track(await connectTarget(historyFrontTarget, 'restored history page'));
      await waitFor(async () => (await historyFrontCdp.evaluate(`document.querySelector('#second-title')?.textContent || ''`)) === 'The second local page', { label: 'restored history tab finished loading', timeout: 10000 });
      await shell2.evaluate(`document.querySelector('#backBtn').click(); true`);
      try {
        await waitFor(async () => (await activeTabUrl()) === historyBackUrl, { label: 'Back traverses restored stack', timeout: 10000 });
      } catch (error) {
        const dump = await shell2.evaluate(`JSON.stringify({ active: document.querySelector('.tab.active')?.dataset.url || '', omni: document.querySelector('#omniboxInput')?.value || '', tabs: [...document.querySelectorAll('.tab')].map((n) => n.dataset.url) })`);
        console.log(`    diagnostic after Back: ${dump}`);
        throw error;
      }
      await waitFor(async () => (await shell2.evaluate(`document.querySelector('#forwardBtn').disabled`)) === false, { label: 'Forward enabled after restored Back', timeout: 10000 });
      await shell2.evaluate(`document.querySelector('#forwardBtn').click(); true`);
      await waitFor(async () => (await activeTabUrl()) === historyFrontUrl, { label: 'Forward traverses restored stack', timeout: 10000 });
      ok('restored tab keeps its back/forward history across restart');

      await waitFor(async () => extensionEvents.some((event) => event.type === 'extension-download' || event.type === 'extension-download-error'), { label: 'extension download API response', timeout: 15000 });
      const extensionDownloadEvent = extensionEvents.find((event) => event.type === 'extension-download' || event.type === 'extension-download-error');
      assertEqual(extensionDownloadEvent.type, 'extension-download', 'extension downloads API resolves');
      assert(Number.isInteger(extensionDownloadEvent.id), 'extension downloads API returns a numeric download ID');
      const extensionDownloadPath = path.join(DOWNLOAD_DIR, 'extension-smoke.txt');
      await waitFor(async () => {
        try { return fs.readFileSync(extensionDownloadPath, 'utf8').includes('extension download header-ok'); } catch { return false; }
      }, { label: 'extension download file and headers', timeout: 15000 });
      const extensionDownloadItem = (extensionDownloadEvent.items || []).find((item) => item.id === extensionDownloadEvent.id);
      assert(extensionDownloadItem && String(extensionDownloadItem.url).includes('/extension-download'), 'returned ID is searchable through chrome.downloads.search');
      ok('extension downloads API starts a real download and returns a searchable ID');
      assertEqual(extensionDownloadItem.mime, 'text/plain', 'DownloadItem exposes the response MIME type');
      assert(extensionDownloadItem.finalUrl !== extensionDownloadItem.url && String(extensionDownloadItem.finalUrl).includes('/extension-download'), 'DownloadItem preserves the original URL and redirect final URL');
      assertEqual(extensionDownloadItem.byExtensionId, 'rattleSmokeDnrExtension0000000000', 'DownloadItem identifies the initiating extension');
      assertEqual(extensionDownloadItem.byExtensionName, 'Rattle DNR Smoke', 'DownloadItem identifies the initiating extension name');
      assertEqual(extensionDownloadItem.canResume, false, 'completed DownloadItem cannot be resumed');
      ok('extension downloads API exposes Chrome DownloadItem metadata');

      await waitFor(async () => extensionEvents.some((event) => event.type === 'extension-file-icon'), { label: 'extension download file icon', timeout: 15000 });
      const extensionIconEvent = extensionEvents.find((event) => event.type === 'extension-file-icon');
      assert(typeof extensionIconEvent.icon === 'string' && extensionIconEvent.icon.startsWith('data:image/'), 'getFileIcon returns a native image data URL');
      ok('extension downloads API returns file icons');

      await waitFor(async () => extensionEvents.some((event) => event.type === 'extension-download-query'), { label: 'extension download query results', timeout: 15000 });
      const extensionQueryEvent = extensionEvents.find((event) => event.type === 'extension-download-query');
      assertEqual(JSON.stringify(extensionQueryEvent.filenameIds), JSON.stringify([extensionDownloadEvent.id]), 'filename query filters to the absolute path');
      assertEqual(JSON.stringify(extensionQueryEvent.urlIds), JSON.stringify([extensionDownloadEvent.id]), 'URL query filters to the original URL');
      assertEqual(JSON.stringify(extensionQueryEvent.termIds), JSON.stringify([extensionDownloadEvent.id]), 'term query applies positive and negative terms');
      assert(extensionQueryEvent.allCount >= 2, 'limit zero returns all matching downloads');
      assertEqual(JSON.stringify(extensionQueryEvent.sortedIds), JSON.stringify([extensionDownloadEvent.id]), 'descending startTime ordering and limit are applied');
      ok('extension downloads search supports path, URL, terms, ordering, and unlimited pagination');

      await waitFor(async () => extensionEvents.some((event) => event.type === 'extension-download-erased'), { label: 'extension download erase results', timeout: 15000 });
      const extensionEraseEvent = extensionEvents.find((event) => event.type === 'extension-download-erased');
      assertEqual(JSON.stringify(extensionEraseEvent.erased), JSON.stringify([extensionDownloadEvent.id]), 'erase applies query ordering and limit');
      assertEqual(JSON.stringify(extensionEraseEvent.remaining), JSON.stringify([]), 'erased download is removed from subsequent searches');
      assert(fs.existsSync(extensionDownloadPath), 'erase retains the downloaded file');
      ok('extension downloads erase uses the full ordered query without deleting files');

      await waitFor(async () => extensionEvents.some((event) => event.type === 'extension-danger-accepted' || event.type === 'extension-download-error'), { label: 'extension dangerous download decision', timeout: 15000 });
      const extensionDangerEvent = extensionEvents.find((event) => event.type === 'extension-danger-accepted' || event.type === 'extension-download-error');
      assertEqual(extensionDangerEvent.type, 'extension-danger-accepted', 'extension acceptDanger API resolves');
      const extensionDangerItem = (extensionDangerEvent.items || []).find((item) => item.id === extensionDangerEvent.id);
      assert(extensionDangerItem, 'accepted dangerous download remains searchable');
      assertEqual(extensionDangerItem.state, 'complete', 'acceptDanger completes the quarantined download');
      assertEqual(extensionDangerItem.danger, 'accepted', 'accepted dangerous download exposes the accepted DangerType');
      assert(fs.existsSync(path.join(DOWNLOAD_DIR, 'extension-danger.exe')), 'acceptDanger moves the executable into Downloads');
      ok('extension downloads API accepts quarantined dangerous downloads');

      await waitFor(async () => extensionEvents.some((event) => event.type === 'extension-danger-changed'), { label: 'accepted danger change event', timeout: 15000 });
      const extensionDangerChange = extensionEvents.find((event) => event.type === 'extension-danger-changed');
      assertEqual(extensionDangerChange.delta.id, extensionDangerEvent.id, 'accepted danger event identifies the download');
      assertEqual(extensionDangerChange.delta.danger.previous, 'file', 'accepted danger delta starts at the suspicious file state');
      assertEqual(extensionDangerChange.delta.danger.current, 'accepted', 'accepted danger delta uses the accepted DangerType');
      ok('extension download change events report accepted danger');

      await waitFor(async () => extensionEvents.some((event) => event.type === 'extension-cookie-removed' || event.type === 'extension-cookie-error'), { label: 'extension cookie API response', timeout: 15000 });
      const extensionCookieResult = extensionEvents.find((event) => event.type === 'extension-cookie-removed' || event.type === 'extension-cookie-error');
      assertEqual(extensionCookieResult.type, 'extension-cookie-removed', 'extension cookies API completes without an error');
      const extensionCookieGet = extensionEvents.find((event) => event.type === 'extension-cookie-get');
      const extensionCookieCallback = extensionEvents.find((event) => event.type === 'extension-cookie-callback');
      const extensionCookieAll = extensionEvents.find((event) => event.type === 'extension-cookie-all');
      assert(extensionCookieGet && extensionCookieGet.cookie && extensionCookieGet.cookie.value === 'cookie-ok', 'cookies.get returns the stored value');
      assert(extensionCookieCallback && extensionCookieCallback.cookie && extensionCookieCallback.cookie.value === 'cookie-ok', 'cookies.get supports callbacks');
      assert(extensionCookieAll && Array.isArray(extensionCookieAll.cookies) && extensionCookieAll.cookies.some((cookie) => cookie.name === 'rattleSmokeCookie' && cookie.value === 'cookie-ok'), 'cookies.getAll applies the URL and name filter');
      assertEqual(extensionCookieResult.cookie, null, 'cookies.remove removes the stored cookie');
      ok('extension cookies API reads, filters, writes, and removes real cookies');

      await waitFor(async () => extensionEvents.filter((event) => event.type === 'extension-cookie-changed').length >= 2, { label: 'extension cookie change events', timeout: 15000 });
      const extensionCookieChanges = extensionEvents.filter((event) => event.type === 'extension-cookie-changed');
      const cookieInserted = extensionCookieChanges.find((event) => !event.change.removed);
      const cookieRemoved = extensionCookieChanges.find((event) => event.change.removed);
      assert(cookieInserted && cookieInserted.change.cookie.value === 'cookie-ok', `cookie insertion event missing: ${JSON.stringify(extensionCookieChanges)}`);
      assert(cookieRemoved && cookieRemoved.change.cookie.name === 'rattleSmokeCookie', `cookie removal event missing: ${JSON.stringify(extensionCookieChanges)}`);
      for (const event of extensionCookieChanges) {
        assert(['explicit', 'overwrite', 'expired', 'evicted'].includes(event.change.cause), `cookie change uses a Chrome cause: ${event.change.cause}`);
      }
      ok('extension cookie change events report inserted and removed cookies');

      const noCookieRuntimeId = await waitFor(async () => {
        const current = JSON.parse(fs.readFileSync(path.join(PROFILE_DIR, 'profile.json'), 'utf8'));
        const ext = current.extensions.find((item) => item.name === 'Rattle No Cookie Smoke');
        return ext && ext.runtimeId ? ext.runtimeId : null;
      }, { label: 'unauthorized extension runtime ID' });
      const noCookieTarget = await findTarget(cdpPort2, (item) => item.type === 'service_worker' && item.url.includes(noCookieRuntimeId), { label: 'unauthorized extension worker', timeout: 15000 });
      const noCookieWorker = track(await connectTarget(noCookieTarget, 'unauthorized cookie extension'));
      const unauthorizedCookie = await noCookieWorker.evaluate(`(async () => {
        const result = { apiType: typeof chrome.cookies };
        try { result.value = await globalThis.__rattleExtBridge.invoke('cookies.getAll', [{}]); }
        catch (error) { result.error = String(error); }
        return result;
      })()`);
      assertEqual(unauthorizedCookie.apiType, 'undefined', 'extensions without cookies permission do not receive the API');
      assert(unauthorizedCookie.error && /cookies.*permission/i.test(unauthorizedCookie.error), `direct cookie bridge call is denied: ${JSON.stringify(unauthorizedCookie)}`);
      ok('extension cookie API requires the cookies permission; filtered event delivery is unit-tested');

      const unauthorizedDownloads = await noCookieWorker.evaluate(`(async () => {
        const result = { apiType: typeof chrome.downloads };
        try { result.value = await globalThis.__rattleExtBridge.invoke('downloads.search', [{}]); }
        catch (error) { result.error = String(error); }
        return result;
      })()`);
      assertEqual(unauthorizedDownloads.apiType, 'undefined', 'extensions without downloads permission do not receive the API');
      assert(unauthorizedDownloads.error && /downloads.*permission/i.test(unauthorizedDownloads.error), `direct downloads bridge call is denied: ${JSON.stringify(unauthorizedDownloads)}`);
      ok('extension downloads API requires the downloads permission; filtered event delivery is unit-tested');

      const unauthorizedScripting = await noCookieWorker.evaluate(`(async () => {
        const result = { apiType: typeof chrome.scripting };
        try {
          result.value = await globalThis.__rattleExtBridge.invoke('scripting.executeScript', { target: { tabId: 1 }, funcSource: '() => "unauthorized-script"' });
        } catch (error) { result.error = String(error); }
        return result;
      })()`);
      assertEqual(unauthorizedScripting.apiType, 'undefined', 'extensions without scripting permission do not receive the API');
      assert(unauthorizedScripting.error && /scripting.*permission/i.test(unauthorizedScripting.error), `direct scripting bridge call is denied: ${JSON.stringify(unauthorizedScripting)}`);
      ok('extension scripting API requires the scripting permission');

      const unauthorizedDebugger = await noCookieWorker.evaluate(`({ apiType: typeof chrome.debugger })`);
      assertEqual(unauthorizedDebugger.apiType, 'undefined', 'extensions without debugger permission do not receive the API');
      ok('extension debugger API requires the debugger permission');

      const unauthorizedNotifications = await noCookieWorker.evaluate(`({ apiType: typeof chrome.notifications })`);
      assertEqual(unauthorizedNotifications.apiType, 'undefined', 'extensions without notifications permission do not receive the API');
      ok('extension notifications API requires the notifications permission');

      const unauthorizedSidePanel = await noCookieWorker.evaluate(`({ apiType: typeof chrome.sidePanel })`);
      assertEqual(unauthorizedSidePanel.apiType, 'undefined', 'extensions without sidePanel permission do not receive the API');
      ok('extension sidePanel API requires the sidePanel permission');

      const unauthorizedWebNavigation = await noCookieWorker.evaluate(`({ apiType: typeof chrome.webNavigation })`);
      assertEqual(unauthorizedWebNavigation.apiType, 'undefined', 'extensions without webNavigation permission do not receive the API');
      ok('extension webNavigation API requires the webNavigation permission');

      const unauthorizedTabs = await noCookieWorker.evaluate(`(async () => {
        const tabs = await chrome.tabs.query({});
        if (!tabs.length) throw new Error('No tab available');
        const target = tabs[0];
        const unauthorizedQueries = [target];
        globalThis.__unauthorizedTabUpdates();
        await chrome.tabs.update(target.id, { url: 'about:blank' });
        await new Promise((resolve) => setTimeout(resolve, 500));
        const updates = globalThis.__unauthorizedTabUpdates();
        const filteredUrlCount = (await chrome.tabs.query({ url: 'https://example.com/*' })).length;
        return { tabs: unauthorizedQueries, updates, filteredUrlCount };
      })()`);
      const sensitiveTabKeys = ['title', 'url', 'pendingUrl', 'favIconUrl'];
      assert(!unauthorizedTabs.error && unauthorizedTabs.tabs.length === 1 && unauthorizedTabs.filteredUrlCount === 0, `tab query did not run correctly: ${JSON.stringify(unauthorizedTabs)}`);
      assert(sensitiveTabKeys.every((key) => !Object.prototype.hasOwnProperty.call(unauthorizedTabs.tabs[0], key)), `sensitive tab metadata was exposed: ${JSON.stringify(unauthorizedTabs.tabs[0])}`);
      assert(unauthorizedTabs.updates.some((event) => event.tabId === unauthorizedTabs.tabs[0].id), 'targeted navigation update event was not observed');
      assert(unauthorizedTabs.updates.every((event) => sensitiveTabKeys.every((key) => !Object.prototype.hasOwnProperty.call(event.changeInfo, key) && !Object.prototype.hasOwnProperty.call(event.tab, key))), `sensitive tab update metadata was exposed: ${JSON.stringify(unauthorizedTabs.updates)}`);
      ok('extension tab queries and update events omit sensitive metadata without tabs, host, or activeTab permission');

      const unauthorizedCapture = await noCookieWorker.evaluate(`(async () => {
        const tabs = await chrome.tabs.query({});
        const target = tabs.find((tab) => /^https?:/i.test(tab.url || '')) || tabs[0];
        if (target) await chrome.tabs.update(target.id, { active: true });
        await new Promise((resolve) => setTimeout(resolve, 500));
        try {
          await chrome.tabs.captureVisibleTab(undefined, { format: 'png' });
          return { error: null };
        } catch (error) {
          return { error: String(error) };
        }
      })()`);
      assert(unauthorizedCapture.error && /permission/i.test(unauthorizedCapture.error), `capture without host or activeTab permission was not denied: ${JSON.stringify(unauthorizedCapture)}`);
      ok('extension visible-tab capture requires host or activeTab permission');

      const captureRuntimeId = await waitFor(async () => {
        const current = JSON.parse(fs.readFileSync(path.join(PROFILE_DIR, 'profile.json'), 'utf8'));
        const ext = current.extensions.find((item) => item.name === 'Rattle DNR Smoke');
        return ext && ext.runtimeId ? ext.runtimeId : null;
      }, { label: 'capture extension runtime ID' });
      const captureTarget = await findTarget(cdpPort2, (item) => item.type === 'service_worker' && item.url.includes(captureRuntimeId), { label: 'capture extension worker', timeout: 15000 });
      const captureWorker = track(await connectTarget(captureTarget, 'capture extension'));
      const captureResult = await captureWorker.evaluate(`(async () => {
        const tabs = await chrome.tabs.query({});
        const target = tabs.find((tab) => /^https?:/i.test(tab.url || ''));
        if (!target) throw new Error('No web tab available for capture');
        await chrome.tabs.update(target.id, { active: true });
        await new Promise((resolve) => setTimeout(resolve, 500));
        const png = await chrome.tabs.captureVisibleTab(undefined, { format: 'png' });
        const jpeg = await new Promise((resolve, reject) => {
          chrome.tabs.captureVisibleTab(undefined, { format: 'jpeg', quality: 80 }, (value) => value ? resolve(value) : reject(new Error('missing JPEG capture')));
        });
        const activeTabs = await chrome.tabs.query({ active: true });
        const scriptingTarget = activeTabs.find((tab) => /^https?:/i.test(tab.url || '')) || target;
        const scripting = await chrome.scripting.executeScript({ target: { tabId: scriptingTarget.id }, func: () => 'host-script-ok' });
        return {
          targetUrl: target.url,
          png: { prefix: png.slice(0, 40), length: png.length },
          jpeg: { prefix: jpeg.slice(0, 40), length: jpeg.length },
          scripting,
        };
      })()`);
      assert(captureResult.png.prefix.startsWith('data:image/png;base64,'), `PNG capture missing: ${JSON.stringify(captureResult)}`);
      assert(captureResult.jpeg.prefix.startsWith('data:image/jpeg;base64,'), `JPEG capture missing: ${JSON.stringify(captureResult)}`);
      assert(captureResult.png.length > 100 && captureResult.jpeg.length > 100, 'captures contain real image data');
      assert(JSON.stringify(captureResult.scripting).includes('host-script-ok'), `host-permitted scripting did not execute: ${JSON.stringify(captureResult)}`);
      ok('extension host-permission tabs.captureVisibleTab returns real PNG and JPEG data URLs');

      const activeTabRuntimeId = await waitFor(async () => {
        const current = JSON.parse(fs.readFileSync(path.join(PROFILE_DIR, 'profile.json'), 'utf8'));
        const ext = current.extensions.find((item) => item.name === 'Rattle Active Tab Smoke');
        return ext && ext.runtimeId ? ext.runtimeId : null;
      }, { label: 'activeTab extension runtime ID' });
      const activeTabTarget = await findTarget(cdpPort2, (item) => item.type === 'service_worker' && item.url.includes(activeTabRuntimeId), { label: 'activeTab extension worker', timeout: 15000 });
      const activeTabWorker = track(await connectTarget(activeTabTarget, 'activeTab extension'));
      const permittedWebNavigation = await activeTabWorker.evaluate(`({ apiType: typeof chrome.webNavigation })`);
      assertEqual(permittedWebNavigation.apiType, 'object', 'extensions with webNavigation permission retain the API');
      ok('extension webNavigation API remains available with its permission');
      const filteredNavigation = await activeTabWorker.evaluate(`(() => {
        const seen = [];
        const listener = (details) => seen.push(details.url);
        chrome.webNavigation.onCommitted.addListener(listener, { url: [{ hostEquals: 'example.com' }] });
        chrome.webNavigation.onCommitted._emit({ url: 'https://example.com/allowed' });
        chrome.webNavigation.onCommitted._emit({ url: 'https://other.test/blocked' });
        chrome.webNavigation.onCommitted.removeListener(listener);
        return seen;
      })()`);
      assertEqual(JSON.stringify(filteredNavigation), JSON.stringify(['https://example.com/allowed']), 'webNavigation URL filters are enforced in the extension worker');
      ok('extension webNavigation URL filters are enforced');
      const frameProbe = await activeTabWorker.evaluate(`(async () => {
        const details = { tabId: 987654, frameId: 0, parentFrameId: -1, url: 'https://example.com/frame-probe', documentId: 'frame-probe' };
        chrome.webNavigation.onCommitted._emit(details);
        const frame = await chrome.webNavigation.getFrame({ tabId: 987654, frameId: 0 });
        const frames = await chrome.webNavigation.getAllFrames({ tabId: 987654 });
        return { frameUrl: frame && frame.url, count: frames.length, errorOccurred: frame && frame.errorOccurred };
      })()`);
      assertEqual(frameProbe.frameUrl, 'https://example.com/frame-probe', 'webNavigation getFrame returns the relayed frame');
      assertEqual(frameProbe.count, 1, 'webNavigation getAllFrames returns the relayed frame');
      assertEqual(frameProbe.errorOccurred, false, 'successful relayed frames are not marked as errors');
      ok('extension webNavigation frame queries track relayed frames');
      const permittedDebugger = await activeTabWorker.evaluate(`({ apiType: typeof chrome.debugger })`);
      assertEqual(permittedDebugger.apiType, 'object', 'extensions with debugger permission retain the API');
      ok('extension debugger API remains available with its permission');
      const permittedNotifications = await activeTabWorker.evaluate(`({ apiType: typeof chrome.notifications })`);
      assertEqual(permittedNotifications.apiType, 'object', 'extensions with notifications permission retain the API');
      ok('extension notifications API remains available with its permission');
      const permittedSidePanel = await activeTabWorker.evaluate(`({ apiType: typeof chrome.sidePanel })`);
      assertEqual(permittedSidePanel.apiType, 'object', 'extensions with sidePanel permission retain the API');
      ok('extension sidePanel API remains available with its permission');

      // The cookies API needs both its own permission and host access. Use the
      // active-tab fixture with only an example.com host grant; a local cookie
      // seeded by the all-urls extension must not leak through any cookie API.
      const cookieHostUrl = `http://127.0.0.1:${sitePort}/cookie-smoke`;
      const cookieHostPermittedUrl = 'https://example.com/cookie-smoke';
      const cookieHostSeed = await captureWorker.evaluate(`(async () => {
        const url = ${JSON.stringify(cookieHostUrl)};
        await chrome.cookies.set({ url, name: 'rattleCrossHostCookie', value: 'cross-host', path: '/' });
        return chrome.cookies.get({ url, name: 'rattleCrossHostCookie' });
      })()`);
      assert(cookieHostSeed && cookieHostSeed.value === 'cross-host', `could not seed cross-host cookie: ${JSON.stringify(cookieHostSeed)}`);
      const cookieHostResult = await activeTabWorker.evaluate(`(async () => {
        const call = (method, details) => globalThis.__rattleExtBridge.invoke(method, details);
        const attempt = async (method, details) => {
          try { return { value: await call(method, details) }; }
          catch (error) { return { error: String(error) }; }
        };
        const deniedUrl = ${JSON.stringify(cookieHostUrl)};
        const permittedUrl = ${JSON.stringify(cookieHostPermittedUrl)};
        const result = {
          apiType: typeof chrome.cookies,
          allBefore: await call('cookies.getAll', {}),
          allDeniedUrl: await call('cookies.getAll', { url: deniedUrl }),
          getDenied: await attempt('cookies.get', { url: deniedUrl, name: 'rattleCrossHostCookie' }),
          setDenied: await attempt('cookies.set', { url: deniedUrl, name: 'rattleDeniedWrite', value: 'bad', path: '/' }),
          removeDenied: await attempt('cookies.remove', { url: deniedUrl, name: 'rattleCrossHostCookie' }),
        };
        result.permittedSet = await attempt('cookies.set', { url: permittedUrl, name: 'rattleHostCookie', value: 'host-ok', path: '/', secure: true });
        result.permittedGet = await attempt('cookies.get', { url: permittedUrl, name: 'rattleHostCookie' });
        result.permittedAll = await attempt('cookies.getAll', { url: permittedUrl });
        result.permittedRemove = await attempt('cookies.remove', { url: permittedUrl, name: 'rattleHostCookie' });
        result.permittedAfter = await attempt('cookies.get', { url: permittedUrl, name: 'rattleHostCookie' });
        return result;
      })()`);
      assertEqual(cookieHostResult.apiType, 'object', 'cookies permission still exposes the API with a narrow host grant');
      assert(Array.isArray(cookieHostResult.allBefore) && Array.isArray(cookieHostResult.allDeniedUrl), `cookie getAll did not return arrays: ${JSON.stringify(cookieHostResult)}`);
      assert(!cookieHostResult.allBefore.some((cookie) => cookie && cookie.name === 'rattleCrossHostCookie'), `unfiltered getAll leaked a cross-host cookie: ${JSON.stringify(cookieHostResult.allBefore)}`);
      assertEqual(cookieHostResult.allDeniedUrl.length, 0, 'getAll with a cross-host URL returned a cookie without host access');
      for (const key of ['getDenied', 'setDenied', 'removeDenied']) {
        assert(cookieHostResult[key].error && /permission/i.test(cookieHostResult[key].error), `cross-host ${key} was not denied: ${JSON.stringify(cookieHostResult[key])}`);
      }
      assert(cookieHostResult.permittedSet.value && cookieHostResult.permittedSet.value.value === 'host-ok', `permitted cookie set failed: ${JSON.stringify(cookieHostResult.permittedSet)}`);
      assert(cookieHostResult.permittedGet.value && cookieHostResult.permittedGet.value.value === 'host-ok', `permitted cookie get failed: ${JSON.stringify(cookieHostResult.permittedGet)}`);
      assert(cookieHostResult.permittedAll.value.some((cookie) => cookie.name === 'rattleHostCookie'), `permitted getAll failed: ${JSON.stringify(cookieHostResult.permittedAll)}`);
      assert(!cookieHostResult.permittedRemove.error && cookieHostResult.permittedAfter.value === null, `permitted cookie remove failed: ${JSON.stringify(cookieHostResult)}`);
      const cookieHostState = await captureWorker.evaluate(`(async () => {
        const url = ${JSON.stringify(cookieHostUrl)};
        return {
          crossHost: await chrome.cookies.get({ url, name: 'rattleCrossHostCookie' }),
          deniedWrite: await chrome.cookies.get({ url, name: 'rattleDeniedWrite' }),
        };
      })()`);
      assert(cookieHostState.crossHost && cookieHostState.crossHost.value === 'cross-host', 'denied cookie remove mutated the cross-host cookie');
      assertEqual(cookieHostState.deniedWrite, null, 'denied cookie set created a cross-host cookie');
      ok('extension cookie API enforces host access for get, getAll, set, and remove');

      await activeTabWorker.evaluate(`(() => {
        globalThis.__cookieHostEvents = [];
        globalThis.__rattleExtBridge.on('cookies.onChanged', (change) => {
          if (change && change.cookie && ['rattleCrossHostEvent', 'rattleHostEvent'].includes(change.cookie.name)) {
            globalThis.__cookieHostEvents.push(change);
          }
        });
        return true;
      })()`);
      await captureWorker.evaluate(`(async () => {
        await chrome.cookies.set({ url: ${JSON.stringify(cookieHostUrl)}, name: 'rattleCrossHostEvent', value: 'cross-event', path: '/' });
        await chrome.cookies.set({ url: ${JSON.stringify(cookieHostPermittedUrl)}, name: 'rattleHostEvent', value: 'host-event', path: '/', secure: true });
        return true;
      })()`);
      await delay(1000);
      const cookieHostEvents = await activeTabWorker.evaluate(`globalThis.__cookieHostEvents.splice(0)`);
      assert(!cookieHostEvents.some((event) => event.cookie && event.cookie.name === 'rattleCrossHostEvent'), `cross-host cookie event leaked: ${JSON.stringify(cookieHostEvents)}`);
      assert(cookieHostEvents.some((event) => event.cookie && event.cookie.name === 'rattleHostEvent'), `permitted cookie event was filtered out: ${JSON.stringify(cookieHostEvents)}`);
      ok('extension cookie change events are filtered by cookie-domain host permission');

      await activeTabWorker.evaluate(`(async () => {
        const tabs = await chrome.tabs.query({});
        const target = tabs.find((tab) => /^https?:/i.test(tab.url || ''));
        if (!target) throw new Error('No web tab available for activeTab capture');
        await chrome.tabs.update(target.id, { active: true });
        await new Promise((resolve) => setTimeout(resolve, 500));
      })()`);
      const activeTabDenied = await activeTabWorker.evaluate(`(async () => {
        try {
          await chrome.tabs.captureVisibleTab(undefined, { format: 'png' });
          return { error: null };
        } catch (error) {
          return { error: String(error) };
        }
      })()`);
      assert(activeTabDenied.error && /permission/i.test(activeTabDenied.error), `activeTab declaration alone granted capture: ${JSON.stringify(activeTabDenied)}`);
      ok('activeTab declaration alone does not grant visible-tab capture');
      const activeTabScriptingDenied = await activeTabWorker.evaluate(`(async () => {
        const tabs = await chrome.tabs.query({});
        const target = tabs.find((tab) => /^https?:/i.test(tab.url || ''));
        if (!target) return { error: 'No tab available' };
        try {
          await globalThis.__rattleExtBridge.invoke('scripting.executeScript', { target: { tabId: target.id }, funcSource: '() => "unauthorized-script"' });
          return { error: null };
        } catch (error) { return { error: String(error) }; }
      })()`);
      assert(activeTabScriptingDenied.error && /permission/i.test(activeTabScriptingDenied.error), `scripting without host or activeTab grant was not denied: ${JSON.stringify(activeTabScriptingDenied)}`);
      ok('scripting permission without host or activeTab access does not inject');
      await waitFor(async () => (await shell2.evaluate(`Boolean(document.querySelector('.extension-action-btn[title="Active Tab Capture"]'))`)), { label: 'activeTab extension action button' });
      await trustedClick(shell2, '.extension-action-btn[title="Active Tab Capture"]');
      await delay(1000);
      const activeTabCapture = await activeTabWorker.evaluate(`(async () => {
        const png = await chrome.tabs.captureVisibleTab(undefined, { format: 'png' });
        const jpeg = await new Promise((resolve, reject) => {
          chrome.tabs.captureVisibleTab(undefined, { format: 'jpeg', quality: 80 }, (value) => value ? resolve(value) : reject(new Error('missing JPEG capture')));
        });
        const tabs = await chrome.tabs.query({ active: true });
        const target = tabs.find((tab) => /^https?:/i.test(tab.url || ''));
        const scripting = target ? await chrome.scripting.executeScript({ target: { tabId: target.id }, func: () => 'active-tab-script-ok' }) : [];
        return {
          png: { prefix: png.slice(0, 40), length: png.length },
          jpeg: { prefix: jpeg.slice(0, 40), length: jpeg.length },
          scripting,
        };
      })()`);
      assert(activeTabCapture.png.prefix.startsWith('data:image/png;base64,'), `activeTab PNG capture missing: ${JSON.stringify(activeTabCapture)}`);
      assert(activeTabCapture.jpeg.prefix.startsWith('data:image/jpeg;base64,'), `activeTab JPEG capture missing: ${JSON.stringify(activeTabCapture)}`);
      assert(activeTabCapture.png.length > 100 && activeTabCapture.jpeg.length > 100, 'activeTab captures contain real image data');
      assert(JSON.stringify(activeTabCapture.scripting).includes('active-tab-script-ok'), `activeTab-permitted scripting did not execute: ${JSON.stringify(activeTabCapture)}`);
      ok('extension activeTab action click grants real PNG and JPEG captures and scripting injection');

      // Declarative Net Request enforcement: the seeded extension's static and
      // dynamic block rules must stop the two blocked scripts while /dnr-ok.js loads.
      // Give the restored extension's service worker a moment to register its
      // state provider and for its dynamic rules to compile in the background.
      await delay(3000);
      const dnrUrl = `http://127.0.0.1:${sitePort}/dnr-page`;
      await shell2.evaluate(`window.browserAPI.command({ type: 'tab:new', url: ${JSON.stringify(dnrUrl)} }); true`);
      const dnrTarget = await tabTarget(cdpPort2, (target) => target.url === dnrUrl, 'dnr page target');
      const dnrTab = track(await connectTarget(dnrTarget, 'dnr page'));
      await waitFor(async () => (await dnrTab.evaluate(`document.readyState === 'complete' && window.__dnrOkLoaded === true`)) === true, { label: 'DNR page scripts settled' });
      const dnrResult = await dnrTab.evaluate(`({ blocked: window.__dnrBlockedLoaded === true, dynamic: window.__dnrDynamicLoaded === true, ok: window.__dnrOkLoaded === true })`);
      assertEqual(dnrResult.ok, true, 'DNR page control script loaded');
      assertEqual(dnrResult.blocked, false, 'static declarativeNetRequest block rule enforced');
      assertEqual(dnrResult.dynamic, false, 'dynamic declarativeNetRequest block rule enforced');
      ok('extension declarativeNetRequest static and dynamic rules block matching requests', JSON.stringify(dnrResult));
      const dnrEventStart = extensionEvents.length;
      await chord(dnrTab, 'w', { ctrl: true }).catch(() => {});
      await waitFor(async () => (await shell2.evaluate(`document.querySelectorAll('.tab').length`)) === restorableSaved, { label: 'DNR tab closed' });
      await waitFor(async () => extensionEvents.length > dnrEventStart, { label: 'normal tab close reaches extension', timeout: 8000 });

      // Bulk-closing tabs uses closeTabSilently(), which must emit the same
      // extension removal event and drop the closed tab's extension state.
      const restoredTabIds = await shell2.evaluate(`[...document.querySelectorAll('.tab')].map((node) => node.dataset.id)`);
      assert(restoredTabIds.length > 0, 'restored tabs provide a close-right anchor');
      const anchorId = restoredTabIds[restoredTabIds.length - 1];
      const bulkEventStart = extensionEvents.length;
      await shell2.evaluate(`window.browserAPI.command({ type: 'tab:new', url: ${JSON.stringify(`${siteUrl}?bulk=1`)} }); true`);
      await shell2.evaluate(`window.browserAPI.command({ type: 'tab:new', url: ${JSON.stringify(`${siteUrl}?bulk=2`)} }); true`);
      await waitFor(async () => (await shell2.evaluate(`document.querySelectorAll('.tab').length`)) === restorableSaved + 2, { label: 'bulk test tabs opened' });
      await shell2.evaluate(`window.browserAPI.command({ type: 'tab:close-right', id: ${JSON.stringify(anchorId)} }); true`);
      await waitFor(async () => (await shell2.evaluate(`document.querySelectorAll('.tab').length`)) === restorableSaved, { label: 'bulk test tabs closed' });
      await waitFor(async () => extensionEvents.length >= bulkEventStart + 2, { label: 'bulk closes reach extension', timeout: 8000 });
      const bulkEvents = extensionEvents.slice(bulkEventStart);
      assertEqual(bulkEvents.length, 2, 'each bulk-closed tab emits one removal event');
      for (const event of bulkEvents) {
        assertEqual(event.removeInfo && event.removeInfo.isWindowClosing, false, 'bulk close is not a window close');
        assert(!event.remaining.includes(event.tabId), 'removed tab is absent from subsequent tabs.query()');
        assertEqual(new Set(event.remaining).size, event.remaining.length, 'extension tab ids remain unique');
        assertEqual(event.removedTab, null, 'removed tab is absent from tabs.get()');
      }
      assert(bulkEvents.some((event) => event.remaining.length === restorableSaved), 'extension sees the restored tabs after bulk close');
      ok('bulk tab close emits extension removal events and clears closed-tab state');

      await shell2.evaluate(`window.browserAPI.command({ type: 'window:exit' }); true`).catch(() => {});
      await waitFor(async () => child2Exited, { label: 'second app exit', timeout: 8000 });
      const afterRestore = JSON.parse(fs.readFileSync(path.join(PROFILE_DIR, 'profile.json'), 'utf8'));
      assert(afterRestore.session.tabs.length === restorableSaved, 'restored session persisted after exit');
      ok('restored session persists after exit');
    } finally {
      if (!child2Exited) {
        try { child2.kill(); } catch { /* ignore */ }
        await delay(500);
        try { if (!child2Exited) child2.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }

    // ------------------------------------------------------------------
    console.log('16. Closed-tab persistence without session restore');
    profile.session = {
      tabs: [],
      activeIndex: 0,
      closed: [
        { url: `${siteUrl}?closed-a=1`, title: 'Closed A' },
        { url: `${siteUrl}?closed-b=1`, title: 'Closed B' },
      ],
    };
    fs.writeFileSync(path.join(PROFILE_DIR, 'profile.json'), JSON.stringify(profile, null, 2));
    const cdpPort3 = await freePort();
    const child3 = spawn(ELECTRON, [APP_DIR, `--remote-debugging-port=${cdpPort3}`, `--user-data-dir=${PROFILE_DIR}`, '--new-window'], {
      env,
      stdio: ['ignore', outFd, errFd],
      windowsHide: false,
    });
    let child3Exited = false;
    child3.on('exit', () => { child3Exited = true; });
    const readThirdProfile = () => JSON.parse(fs.readFileSync(path.join(PROFILE_DIR, 'profile.json'), 'utf8'));
    try {
      const shellTarget3 = await findTarget(cdpPort3, isShell, { label: 'new-window shell', timeout: 20000 });
      const shell3 = track(await connectTarget(shellTarget3, 'shell closed tabs'));
      await waitFor(async () => (await shell3.evaluate(`document.querySelectorAll('.tab').length`)) === 1, { label: 'new-window startup tab' });
      await waitFor(async () => readThirdProfile().session.closed.length === 2, { label: 'saved closed stack survives startup' });
      ok('new-window launch preserves the saved closed-tab stack');

      await shell3.evaluate(`window.browserAPI.command({ type: 'tab:reopen' }); true`);
      await waitFor(async () => (await shell3.evaluate(`document.querySelectorAll('.tab').length`)) === 2, { label: 'first closed tab reopened' });
      await waitFor(async () => {
        const closedTabs = readThirdProfile().session.closed;
        return closedTabs.length === 1 && closedTabs[0].url === `${siteUrl}?closed-b=1`;
      }, { label: 'remaining closed tab persisted' });
      ok('reopening without session restore persists the remaining closed-tab stack');

      await shell3.evaluate(`window.browserAPI.command({ type: 'tab:reopen' }); true`);
      await waitFor(async () => (await shell3.evaluate(`document.querySelectorAll('.tab').length`)) === 3, { label: 'second closed tab reopened' });
      await waitFor(async () => readThirdProfile().session.closed.length === 0, { label: 'empty closed stack persisted' });
      await shell3.evaluate(`window.browserAPI.command({ type: 'tab:reopen' }); true`);
      await delay(600);
      assertEqual(await shell3.evaluate(`document.querySelectorAll('.tab').length`), 3, 'an empty closed stack does not reopen consumed tabs');
      assertEqual(readThirdProfile().session.closed.length, 0, 'empty closed stack remains persisted');
      ok('consumed closed tabs are not reloaded from an empty stack');

      // Bulk-close menu availability must account for pinned tabs, not just
      // tab count and position. Pinning all tabs leaves nothing to close.
      const pinnedIds = await shell3.evaluate(`[...document.querySelectorAll('.tab')].map((node) => node.dataset.id)`);
      assertEqual(pinnedIds.length, 3, 'three tabs available for pinned bulk-close test');
      await shell3.evaluate(`(() => {
        for (const id of ${JSON.stringify(pinnedIds)}) window.browserAPI.command({ type: 'tab:pin', id, pinned: true });
        return true;
      })()`);
      await waitFor(async () => (await shell3.evaluate(`document.querySelectorAll('.tab.pinned').length`)) === 3, { label: 'all tabs pinned' });
      const bulkAnchorId = await shell3.evaluate(`document.querySelector('.tab').dataset.id`);
      const openBulkMenu = async () => {
        await shell3.evaluate(`(() => {
          const node = document.querySelector('.tab[data-id="${bulkAnchorId}"]');
          const rect = node.getBoundingClientRect();
          node.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 60, clientY: rect.top + 16, button: 2 }));
          return true;
        })()`);
        await waitFor(async () => (await shell3.evaluate(`document.querySelector('#tabContextMenu').hidden`)) === false, { label: 'bulk-close context menu open' });
      };
      await openBulkMenu();
      const bulkDisabled = await shell3.evaluate(`(() => {
        const item = (label) => [...document.querySelectorAll('#tabContextMenu .context-item')].find((node) => node.textContent.trim().startsWith(label));
        return {
          closeOthers: item('Close other tabs')?.classList.contains('disabled'),
          closeRight: item('Close tabs to right')?.classList.contains('disabled'),
        };
      })()`);
      assertEqual(bulkDisabled.closeOthers, true, 'Close other tabs is disabled when every other tab is pinned');
      assertEqual(bulkDisabled.closeRight, true, 'Close tabs to right is disabled when every tab to the right is pinned');
      ok('bulk-close menu items disable when only pinned tabs remain');
      await shell3.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`);
      await waitFor(async () => (await shell3.evaluate(`document.querySelector('#tabContextMenu').hidden`)) === true, { label: 'bulk-close menu closed' });

      const lastPinnedId = await shell3.evaluate(`[...document.querySelectorAll('.tab')].at(-1).dataset.id`);
      await shell3.evaluate(`window.browserAPI.command({ type: 'tab:pin', id: ${JSON.stringify(lastPinnedId)}, pinned: false }); true`);
      await waitFor(async () => (await shell3.evaluate(`document.querySelectorAll('.tab.pinned').length`)) === 2, { label: 'one tab unpinned' });
      await openBulkMenu();
      assertEqual(await shell3.evaluate(`(() => {
        const item = [...document.querySelectorAll('#tabContextMenu .context-item')].find((node) => node.textContent.trim().startsWith('Close tabs to right'));
        if (!item || item.classList.contains('disabled')) return false;
        item.click();
        return true;
      })()`), true, 'Close tabs to right is enabled for an unpinned tab to the right');
      await waitFor(async () => (await shell3.evaluate(`document.querySelectorAll('.tab').length === 2 && document.querySelectorAll('.tab.pinned').length === 2`)) === true, { label: 'close-right preserves pinned tabs' });

      await shell3.evaluate(`window.browserAPI.command({ type: 'tab:new', url: ${JSON.stringify(`${siteUrl}?close-other=1`)} }); true`);
      await waitFor(async () => (await shell3.evaluate(`document.querySelectorAll('.tab').length === 3 && document.querySelectorAll('.tab.pinned').length === 2`)) === true, { label: 'unpinned tab added for close-other' });
      await openBulkMenu();
      assertEqual(await shell3.evaluate(`(() => {
        const item = [...document.querySelectorAll('#tabContextMenu .context-item')].find((node) => node.textContent.trim().startsWith('Close other tabs'));
        if (!item || item.classList.contains('disabled')) return false;
        item.click();
        return true;
      })()`), true, 'Close other tabs is enabled for an unpinned tab');
      await waitFor(async () => (await shell3.evaluate(`document.querySelectorAll('.tab').length === 2 && document.querySelectorAll('.tab.pinned').length === 2`)) === true, { label: 'close-other preserves pinned tabs' });
      ok('bulk-close menu commands preserve pinned tabs');

      // Tab groups: create from an unpinned tab, add a second tab, remove a member,
      // collapse. Checks the DOM classes the renderer derives from state.
      await shell3.evaluate(`window.browserAPI.command({ type: 'tab:new', url: ${JSON.stringify(`${siteUrl}?group=1`)} }); true`);
      await waitFor(async () => (await shell3.evaluate(`document.querySelectorAll('.tab').length === 3 && document.querySelectorAll('.tab.pinned').length === 2`)) === true, { label: 'unpinned tab added for groups' });
      const groupSourceId = await shell3.evaluate(`[...document.querySelectorAll('.tab:not(.pinned)')].map((node) => node.dataset.id)[0]`);
      await shell3.evaluate(`window.browserAPI.command({ type: 'tab:group-new', id: ${JSON.stringify(groupSourceId)} }); true`);
      await waitFor(async () => (await shell3.evaluate(`document.querySelectorAll('.tab.grouped').length === 1 && document.querySelectorAll('.tab.group-first').length === 1`)) === true, { label: 'group created from tab' });
      const groupId = await shell3.evaluate(`document.querySelector('.tab.grouped').dataset.group`);
      ok('tab group created from a tab');

      await shell3.evaluate(`window.browserAPI.command({ type: 'tab:new', url: ${JSON.stringify(`${siteUrl}?group=2`)} }); true`);
      await waitFor(async () => (await shell3.evaluate(`document.querySelectorAll('.tab').length === 4 && document.querySelectorAll('.tab.pinned').length === 2`)) === true, { label: 'second unpinned tab added' });
      const secondId = await shell3.evaluate(`[...document.querySelectorAll('.tab:not(.pinned):not(.grouped)')].map((node) => node.dataset.id)[0]`);
      await shell3.evaluate(`window.browserAPI.command({ type: 'tab:group-add', id: ${JSON.stringify(secondId)}, groupId: ${JSON.stringify(Number(groupId))} }); true`);
      await waitFor(async () => (await shell3.evaluate(`document.querySelectorAll('.tab.grouped').length === 2 && document.querySelectorAll('.tab.group-first').length === 1`)) === true, { label: 'second tab joined group' });
      ok('tab joins an existing group');

      await shell3.evaluate(`window.browserAPI.command({ type: 'tab:group-remove', id: ${JSON.stringify(secondId)} }); true`);
      await waitFor(async () => (await shell3.evaluate(`document.querySelectorAll('.tab.grouped').length === 1`)) === true, { label: 'member removed from group' });
      ok('tab removed from group');

      await shell3.evaluate(`window.browserAPI.command({ type: 'tab:group-add', id: ${JSON.stringify(secondId)}, groupId: ${JSON.stringify(Number(groupId))} }); true`);
      await waitFor(async () => (await shell3.evaluate(`document.querySelectorAll('.tab.grouped').length === 2`)) === true, { label: 'second tab rejoined group for rename' });
      await shell3.evaluate(`(() => {
        const node = document.querySelector('.tab.grouped');
        const rect = node.getBoundingClientRect();
        node.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 60, clientY: rect.top + 16, button: 2 }));
        return true;
      })()`);
      await waitFor(async () => (await shell3.evaluate(`document.querySelector('#tabContextMenu').hidden`)) === false, { label: 'group context menu open' });
      await shell3.evaluate(`(() => {
        const item = [...document.querySelectorAll('#tabContextMenu .context-item')].find((node) => node.textContent.trim().startsWith('Edit group'));
        item.click();
        return true;
      })()`);
      await waitFor(async () => (await shell3.evaluate(`document.querySelector('#groupEditPrompt').hidden`)) === false, { label: 'group edit prompt open' });
      const swatchCount = await shell3.evaluate(`document.querySelectorAll('#groupEditColors .group-edit-swatch').length`);
      assertEqual(swatchCount, 9, 'group edit offers every tab group color');
      await shell3.evaluate(`(() => { document.querySelector('#groupEditName').value = 'Work'; document.querySelector('#groupEditColors .group-edit-swatch[data-color="red"]').click(); document.querySelector('#groupEditConfirm').click(); return true; })()`);
      await waitFor(async () => (await shell3.evaluate(`document.querySelector('#groupEditPrompt').hidden`)) === true, { label: 'group edit prompt closes after confirm' });
      await waitFor(async () => (await shell3.evaluate(`document.querySelector('.tab.grouped .tab-group-title').textContent === 'Work' && document.querySelector('.tab.grouped').style.getPropertyValue('--group-color') === '#d93025'`)) === true, { label: 'group renamed and recolored' });
      ok('tab group edit dialog renames and recolors');

      await shell3.evaluate(`(() => {
        const node = document.querySelector('.tab.grouped');
        const rect = node.getBoundingClientRect();
        node.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 60, clientY: rect.top + 16, button: 2 }));
        [...document.querySelectorAll('#tabContextMenu .context-item')].find((item) => item.textContent.trim().startsWith('Edit group')).click();
        return true;
      })()`);
      await waitFor(async () => (await shell3.evaluate(`document.querySelector('#groupEditPrompt').hidden`)) === false, { label: 'group edit prompt reopened' });
      await shell3.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`);
      await waitFor(async () => (await shell3.evaluate(`document.querySelector('#groupEditPrompt').hidden`)) === true, { label: 'group edit prompt closes on Escape' });
      ok('tab group edit dialog closes on Escape');


      await shell3.evaluate(`window.browserAPI.command({ type: 'window:exit' }); true`).catch(() => {});
      await waitFor(async () => child3Exited, { label: 'third app exit', timeout: 8000 });
    } finally {
      if (!child3Exited) {
        try { child3.kill(); } catch { /* ignore */ }
        await delay(500);
        try { if (!child3Exited) child3.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }

    assertEqual(pageErrors.length, 0, `no uncaught renderer exceptions (${pageErrors.join(' | ')})`);
    console.log(`\nSmoke test passed: ${passed} checks.`);
    if (consoleErrors.length) {
      console.log(`Console errors observed (${consoleErrors.length}), typically network errors for unavailable external hosts:`);
      for (const line of [...new Set(consoleErrors)].slice(0, 12)) console.log(`  - ${line}`);
    }
  } finally {
    for (const cdp of extraConnections) cdp.close();
    if (!childExited) {
      try { child.kill(); } catch { /* ignore */ }
      await delay(500);
      try { if (!childExited) child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    siteServer.close();
    try { fs.closeSync(outFd); fs.closeSync(errFd); } catch { /* ignore */ }
  }
}

main().catch((error) => {
  console.error(`\nSmoke test FAILED: ${error.stack || error.message}`);
  if (pageErrors.length) {
    console.error('Page errors:');
    for (const line of pageErrors) console.error(`  - ${line}`);
  }
  if (consoleErrors.length) {
    console.error('Console errors:');
    for (const line of [...new Set(consoleErrors)].slice(0, 10)) console.error(`  - ${line}`);
  }
  process.exitCode = 1;
});
