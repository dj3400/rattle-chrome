// Installs the vendored Castlabs Electron for Content Security (ECS) runtime
// (which includes Widevine CDM support) into node_modules/electron/dist.
// Run automatically after `npm install` and safe to run manually.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const zipPath = path.join(root, 'vendor', 'ecs', 'electron-v45.5.0+wvcus-win32-x64.zip');
const electronDist = path.join(root, 'node_modules', 'electron', 'dist');

if (!fs.existsSync(zipPath)) {
  console.warn('[ecs] vendored runtime zip not found:', zipPath);
  process.exit(0);
}
if (!fs.existsSync(path.dirname(electronDist))) {
  console.warn('[ecs] node_modules/electron is not installed yet');
  process.exit(0);
}
try {
  fs.rmSync(electronDist, { recursive: true, force: true });
  fs.mkdirSync(electronDist, { recursive: true });
  let extracted = false;
  try {
    const mod = await import('@electron-internal/extract-zip');
    const extract = mod.extract || mod.default;
    await extract(zipPath, { dir: electronDist });
    extracted = true;
  } catch (error) {
    console.warn('[ecs] JS zip extractor unavailable, falling back to system tar:', error.message);
  }
  if (!extracted) {
    const systemTar = process.platform === 'win32'
      ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar';
    const result = spawnSync(systemTar, ['-xf', zipPath, '-C', electronDist], { stdio: 'inherit' });
    if (result.status !== 0) throw new Error(`tar exited with ${result.status}`);
  }
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(root, 'node_modules', 'electron', 'path.txt'), 'electron.exe');
  }
  console.log('[ecs] installed Castlabs Electron 45.5.0+wvcus runtime');
} catch (error) {
  console.warn('[ecs] could not install vendored runtime:', error.message);
}
