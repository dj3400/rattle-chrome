'use strict';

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

module.exports = { registerDefaultProtocols };
