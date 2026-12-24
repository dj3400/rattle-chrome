'use strict';

// Preload injected into extension service workers (and, when loaded in a hidden
// bridge window, extension pages). It bridges the extension's DNR API surface to
// the main-process DNR engine without spawning extra renderer processes for
// MV3 extensions.

const { contextBridge, ipcRenderer } = require('electron');

let stateProvider = null;
let frameIdCounter = 0;

ipcRenderer.on('rattle-dnr-query', async (_event, payload) => {
  let result = null;
  try {
    if (typeof stateProvider === 'function') {
      result = await stateProvider(payload && payload.options ? payload.options : {});
    }
  } catch (error) {
    result = { error: error && error.message ? error.message : String(error) };
  }
  try {
    ipcRenderer.send('rattle-dnr-response', { id: payload && payload.id, result });
  } catch { /* worker is shutting down */ }
});

contextBridge.exposeInMainWorld('__rattleDnrBridge', {
  registerStateProvider(fn) {
    if (typeof fn !== 'function') return;
    stateProvider = fn;
    try { ipcRenderer.send('rattle-dnr-registered'); } catch { /* ignore */ }
  },
  notifyChanged(kind, detail) {
    try {
      ipcRenderer.send('rattle-dnr-changed', typeof kind === 'string' ? kind : '', detail || null);
    } catch { /* ignore */ }
  },
  // Used by the hidden bridge-window fallback (MV2 background pages / external
  // extensions without our service-worker shim).
  notifyDnrChanged(kind, detail) {
    try {
      frameIdCounter += 1;
      ipcRenderer.send('rattle:extension-dnr-changed', {
        kind: typeof kind === 'string' ? kind : '',
        detail: detail || null,
        bridgeFrame: frameIdCounter,
      });
    } catch { /* ignore */ }
  },
});
