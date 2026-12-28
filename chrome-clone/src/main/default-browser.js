'use strict';

const { execFileSync } = require('node:child_process');

const WEB_FILE_EXTENSIONS = ['.html', '.htm', '.shtml', '.xht', '.xhtml'];
const WEB_FILE_PROG_ID = 'RattleChromeWebDocument';
const USER_CHOICE_ROOT = 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations';
const CLASS_ROOTS = ['HKCU\\Software\\Classes', 'HKLM\\Software\\Classes'];
const BROWSER_CLIENT_KEY = 'HKCU\\Software\\Clients\\StartMenuInternet\\Rattle Chrome';
const BROWSER_CAPABILITIES_KEY = `${BROWSER_CLIENT_KEY}\\Capabilities`;
const REGISTERED_APPLICATIONS_KEY = 'HKCU\\Software\\RegisteredApplications';

function quoteWindowsArgument(value) {
  return `"${value}"`;
}

function addRegistryValue(run, key, valueName, value) {
  const args = ['add', key];
  if (valueName === '(Default)') args.push('/ve');
  else args.push('/v', valueName);
  args.push('/t', 'REG_SZ', '/d', value, '/f');
  run('reg.exe', args);
}

function queryRegistryValue(key, valueName) {
  const args = ['query', key];
  if (valueName === '(Default)') args.push('/ve');
  else args.push('/v', valueName);
  return execFileSync('reg.exe', args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
}

function parseRegistryValue(output, valueName) {
  const escaped = String(valueName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^\\s*${escaped}\\s+REG_(?:SZ|EXPAND_SZ)\\s+(.*)$`, 'i');
  for (const line of String(output || '').split(/\r?\n/)) {
    const match = pattern.exec(line);
    if (match) return match[1].trim();
  }
  return null;
}

function readRegistryValue(key, valueName, query = queryRegistryValue) {
  try {
    return parseRegistryValue(query(key, valueName), valueName);
  } catch {
    return null;
  }
}

function readOpenCommand(progId, read) {
  if (!progId || /[\\/\0\r\n]/.test(progId)) return null;
  for (const root of CLASS_ROOTS) {
    const command = read(`${root}\\${progId}\\shell\\open\\command`, '(Default)');
    if (command) return command;
  }
  return null;
}

function windowsCommandTokens(command) {
  const tokens = [];
  let token = '';
  let quoted = false;
  for (const char of String(command || '')) {
    if (char === '"') {
      quoted = !quoted;
    } else if (!quoted && /\s/.test(char)) {
      if (token) { tokens.push(token); token = ''; }
    } else {
      token += char;
    }
  }
  if (token) tokens.push(token);
  return tokens;
}

function normalizeWindowsPath(value) {
  let normalized = String(value || '').trim().replace(/\//g, '\\').toLowerCase();
  if (normalized.startsWith('\\\\?\\')) normalized = normalized.slice(4);
  return normalized;
}

function commandTargetsApp(command, options = {}) {
  const tokens = windowsCommandTokens(command);
  if (!tokens.length) return false;
  const executablePath = options.executablePath || process.execPath;
  if (normalizeWindowsPath(tokens[0]) !== normalizeWindowsPath(executablePath)) return false;
  const defaultApp = options.defaultApp === undefined ? process.defaultApp : options.defaultApp;
  const appRoot = options.appRoot || '';
  if (defaultApp && appRoot) {
    const root = normalizeWindowsPath(appRoot);
    return tokens.slice(1).some((token) => normalizeWindowsPath(token) === root);
  }
  return true;
}

// Electron protocol registration is not proof of Windows 11's actual default
// browser. Follow each explicit UserChoice ProgID to its open command and
// verify that command belongs to this app. No UserChoice value is written.
function isWindowsDefaultBrowser(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'win32') return false;
  const read = options.read || ((key, valueName) => readRegistryValue(key, valueName, options.query));
  try {
    for (const protocol of ['http', 'https']) {
      const progId = read(`${USER_CHOICE_ROOT}\\${protocol}\\UserChoice`, 'ProgId');
      if (!progId) return false;
      const command = readOpenCommand(progId, read);
      if (!commandTargetsApp(command, options)) return false;
    }
    return true;
  } catch {
    return false;
  }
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

// Advertise the browser to Windows' Default apps page. This is deliberately
// separate from UserChoice: Windows still requires the user's confirmation.
function registerWindowsBrowserCapabilities(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'win32') return false;
  const executablePath = options.executablePath || process.execPath;
  const defaultApp = options.defaultApp === undefined ? process.defaultApp : options.defaultApp;
  const appRoot = options.appRoot || '';
  const run = options.run || ((file, args) => execFileSync(file, args, { stdio: 'ignore' }));
  const commandParts = [quoteWindowsArgument(executablePath)];
  if (defaultApp && appRoot) commandParts.push(quoteWindowsArgument(appRoot));
  const command = commandParts.join(' ');
  const icon = `${executablePath},0`;
  const writes = [
    [BROWSER_CAPABILITIES_KEY, 'ApplicationName', 'Rattle Chrome'],
    [BROWSER_CAPABILITIES_KEY, 'ApplicationDescription', 'Rattle Chrome web browser'],
    [BROWSER_CAPABILITIES_KEY, 'ApplicationIcon', icon],
    [BROWSER_CAPABILITIES_KEY, 'ApplicationCompany', 'Rattle'],
    [`${BROWSER_CAPABILITIES_KEY}\\Startmenu`, 'StartMenuInternet', 'Rattle Chrome'],
    [`${BROWSER_CLIENT_KEY}\\shell\\open\\command`, '(Default)', command],
    [`HKCU\\Software\\Classes\\${WEB_FILE_PROG_ID}`, '(Default)', 'Rattle Chrome HTML Document'],
    [`HKCU\\Software\\Classes\\${WEB_FILE_PROG_ID}\\DefaultIcon`, '(Default)', icon],
  ];
  for (const protocol of ['http', 'https']) {
    writes.push([`${BROWSER_CAPABILITIES_KEY}\\URLAssociations`, protocol, WEB_FILE_PROG_ID]);
  }
  for (const extension of WEB_FILE_EXTENSIONS) {
    writes.push([`${BROWSER_CAPABILITIES_KEY}\\FileAssociations`, extension, WEB_FILE_PROG_ID]);
  }
  for (const [key, valueName, value] of writes) addRegistryValue(run, key, valueName, value);
  // Add the enumeration entry last, after the capabilities it references exist.
  addRegistryValue(run, REGISTERED_APPLICATIONS_KEY, 'Rattle Chrome', 'Software\\Clients\\StartMenuInternet\\Rattle Chrome\\Capabilities');
  return true;
}

module.exports = {
  registerDefaultProtocols,
  registerWebFileAssociations,
  registerWindowsBrowserCapabilities,
  isWindowsDefaultBrowser,
  commandTargetsApp,
  parseRegistryValue,
  WEB_FILE_EXTENSIONS,
};
