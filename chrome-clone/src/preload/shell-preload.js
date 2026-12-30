'use strict';

// Sandboxed preload: only Electron's renderer-safe modules are required here.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('browserAPI', {
  platform: process.platform,
  ready: () => ipcRenderer.send('shell:ready'),
  command: (message) => ipcRenderer.send('shell:command', message),
  suggest: (text) => ipcRenderer.invoke('shell:suggest', text),
  remoteSuggest: (text) => ipcRenderer.invoke('shell:remote-suggest', text),
  // While a shell popup (menu, omnibox dropdown, downloads bubble, tab search or
  // context menu) is visible, the main process hides the native tab view and
  // returns a snapshot of the page so the popup can be painted above it.
  setOverlay: (open) => ipcRenderer.invoke('shell:overlay', Boolean(open)),
  captureThumbnail: (tabId) => ipcRenderer.invoke('shell:thumbnail', tabId),
  permissionDecision: (id, allow) => ipcRenderer.invoke('shell:permission-decision', { id, allow: Boolean(allow) }),
  siteCertificate: (url) => ipcRenderer.invoke('shell:site-certificate', url),
  siteCookies: (tabId) => ipcRenderer.invoke('shell:site-cookies', tabId),
  siteCookieRemove: (payload) => ipcRenderer.invoke('shell:site-cookie-remove', payload),
  sitePermissions: (tabId) => ipcRenderer.invoke('shell:site-permissions', tabId),
  sitePermissionSet: (payload) => ipcRenderer.invoke('shell:site-permission-set', payload),
  displayMediaDecision: (id, choice) => ipcRenderer.invoke('shell:display-media-decision', { id, choice: choice || null }),
  stopScreenShare: () => ipcRenderer.invoke('shell:stop-screen-share'),
  dangerDecision: (id, keep) => ipcRenderer.invoke('shell:danger-decision', { id, keep: Boolean(keep) }),
  onState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('shell:state', listener);
    return () => ipcRenderer.removeListener('shell:state', listener);
  },
  onCommand: (callback) => {
    const listener = (_event, message) => callback(message);
    ipcRenderer.on('shell:command', listener);
    return () => ipcRenderer.removeListener('shell:command', listener);
  },
});
