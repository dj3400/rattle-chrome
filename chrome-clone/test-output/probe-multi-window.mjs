// Probe: open a second window, navigate in both, and verify the Rattle mirror
// reports no mismatches (tabs sum across windows; active comparison skipped).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { Cdp, getTargets, waitFor, delay } from '../test/cdp-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(__dirname, '..');
const ELECTRON = path.join(APP_DIR, 'node_modules', 'electron', 'dist', 'electron.exe');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

const PROFILE_DIR = path.join(APP_DIR, 'test', '.probe-multi-profile');
fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
fs.mkdirSync(PROFILE_DIR, { recursive: true });
const cdpPort = await freePort();
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
env.ELECTRON_ENABLE_LOGGING = '0';
env.RATTLE_DISABLE_THREAT_FEED = '1';
env.RATTLE_DISABLE_WIDEVINE = '1';
env.RATTLE_CHROME_DATA_DIR = path.join(APP_DIR, 'test', '.probe-multi-no-chrome');

const child = spawn(ELECTRON, [APP_DIR, `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${PROFILE_DIR}`, '--no-session-restore'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
const logs = [];
const collect = (buf) => { for (const line of buf.toString().split(/\r?\n/)) if (line.trim()) logs.push(line); };
child.stdout.on('data', collect);
child.stderr.on('data', collect);

const isShell = (t) => t.type === 'page' && /\/src\/renderer\/index\.html$/.test(t.url);
try {
  await waitFor(async () => (await getTargets(cdpPort)).filter(isShell).length >= 1, { timeout: 20000, label: 'shell target' });
  const shellTarget = (await getTargets(cdpPort)).find(isShell);
  const shell = await Cdp.connect(shellTarget.webSocketDebuggerUrl);
  await shell.send('Runtime.enable');
  console.log('shell connected');

  // Open a second window via the shell command.
  await shell.evaluate(`window.browserAPI.command({ type: 'window:new' }); true`);
  await delay(2500);

  // Two windows -> two shell targets.
  const shellTargets = (await getTargets(cdpPort)).filter(isShell);
  console.log('shell targets:', shellTargets.length);

  // Navigate the first window's active tab.
  await shell.evaluate(`window.browserAPI.command({ type: 'tab:new', url: 'https://example.com/' }); true`);
  await delay(2500);

  // Navigate the second window's active tab.
  const second = shellTargets[1];
  if (second) {
    const shell2 = await Cdp.connect(second.webSocketDebuggerUrl);
    await shell2.send('Runtime.enable');
    await shell2.evaluate(`window.browserAPI.command({ type: 'tab:new', url: 'https://example.com/' }); true`);
    await delay(2500);
    console.log('second window navigated');
  }

  // Wait for debounced mirror checks across both windows.
  await delay(2000);

  const coreLogs = logs.filter((line) => line.includes('[core]') || line.includes('[mirror-debug]'));
  console.log('core log lines:');
  for (const line of coreLogs.slice(0, 40)) console.log('  ' + line);
  const mismatches = coreLogs.filter((line) => line.includes('mirror mismatch'));
  console.log('mismatch count:', mismatches.length);
} finally {
  child.kill();
}
try { fs.rmSync(PROFILE_DIR, { recursive: true, force: true }); } catch {}
