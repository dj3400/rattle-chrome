'use strict';

const { execFileSync } = require('node:child_process');

const WEB_FILE_EXTENSIONS = ['.html', '.htm', '.shtml', '.xht', '.xhtml'];
const WEB_FILE_PROG_ID = 'RattleChromeWebDocument';

function quoteWindowsArgument(value) {
  return `"${value}"`;
}

// Electron's Windows protocol registration needs the application entry point
// when the app is running through `electron .`; packaged apps need no args.
function registerDefaultProtocols(app, options = {}) {
  const platform = options.platform || process.platform;
  const executablePath = options.executablePath || process.execPath;
  const defaultApp = options.defaultApp === undefined ? process.defaultApp : options.defaultApp;
  const appRoot = options.appRoot || '';
  for (const protocol of ['http', 'https']) {
    if (platform === 'win32') {
      const args = defaultApp && appRoot ? [appRoot] : [];
      app.setAsDefaultProtocolClient(protocol, executablePath, args);
    } else {
      app.setAsDefaultProtocolClient(protocol);
    }
  }
}

// Register ordinary per-user file classes, not Windows' protected UserChoice
// keys. Windows can still require the user to confirm the default app in Settings.
function registerWebFileAssociations(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'win32') return [];
  const executablePath = options.executablePath || process.execPath;
  const defaultApp = options.defaultApp === undefined ? process.defaultApp : options.defaultApp;
  const appRoot = options.appRoot || '';
  const run = options.run || ((file, args) => execFileSync(file, args, { stdio: 'ignore' }));
  const commandParts = [quoteWindowsArgument(executablePath)];
  if (defaultApp && appRoot) commandParts.push(quoteWindowsArgument(appRoot));
  commandParts.push(quoteWindowsArgument('%1'));
  const command = commandParts.join(' ');
  const handlerKey = `HKCU\\Software\\Classes\\${WEB_FILE_PROG_ID}`;
  // The command is shared by every extension, so write it only once.
  run('reg.exe', [
    'add', `${handlerKey}\\shell\\open\\command`,
    '/ve', '/t', 'REG_SZ', '/d', command, '/f',
  ]);
  for (const extension of WEB_FILE_EXTENSIONS) {
    run('reg.exe', [
      'add', `HKCU\\Software\\Classes\\${extension}`,
      '/ve', '/t', 'REG_SZ', '/d', WEB_FILE_PROG_ID, '/f',
    ]);
  }
  return [...WEB_FILE_EXTENSIONS];
}

module.exports = { registerDefaultProtocols, registerWebFileAssociations, WEB_FILE_EXTENSIONS };
