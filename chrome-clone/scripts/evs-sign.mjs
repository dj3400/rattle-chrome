// Sign the packaged Rattle Chrome build with Castlabs EVS for production VMP.
//
// Castlabs' free EVS service issues the production Widevine VMP signature that
// streaming services such as Netflix require. The prebuilt ECS binaries are
// only signed for development, which is enough for EME/CDM tests but not for
// production licence servers. One-time setup (needs an e-mail confirmation):
//
//   python -m pip install --upgrade castlabs-evs
//   python -m castlabs_evs.account signup
//   npm.cmd run package
//   npm.cmd run sign
//
// See https://github.com/castlabs/electron-releases/wiki/EVS for details.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const packageDir = path.join(root, 'dist', 'Rattle Chrome-win32-x64');
const exe = path.join(packageDir, 'Rattle Chrome.exe');

if (!fs.existsSync(exe)) {
  console.error(`Packaged build not found at ${exe}. Run "npm.cmd run package" first.`);
  process.exit(1);
}

const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const probe = spawnSync(python, ['-m', 'castlabs_evs.vmp', '--help'], {
  encoding: 'utf8',
  windowsHide: true,
});
if (probe.error || probe.status !== 0) {
  console.error('The Castlabs EVS client is not installed for this Python.');
  console.error(`Run: ${python} -m pip install --upgrade castlabs-evs`);
  console.error('Then create a free EVS account:');
  console.error(`  ${python} -m castlabs_evs.account signup`);
  console.error('(or log in to an existing one with "castlabs_evs.account reauth").');
  if (probe.stderr) console.error(probe.stderr.trim());
  process.exit(1);
}

console.log(`Signing ${packageDir} with Castlabs EVS (production VMP)…`);
const result = spawnSync(
  python,
  ['-m', 'castlabs_evs.vmp', 'sign-pkg', packageDir],
  {
    stdio: 'inherit',
    cwd: root,
    windowsHide: false,
    // Use a broker-issued single presigned upload; multipart uses local AWS
    // SigV4 signing, which fails on machines whose clock is skewed.
    env: { ...process.env, EVS_MULTIPART_THRESHOLD: process.env.EVS_MULTIPART_THRESHOLD || '500' },
  },
);
if (result.error) {
  console.error('Could not run the EVS client:', result.error.message);
  process.exit(1);
}
process.exit(result.status === null ? 1 : result.status);
